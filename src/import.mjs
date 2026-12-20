import { StudioError } from "./errors.mjs"

const LOGIN = /^(?:SAPISID|__Secure-[13]PAPISID)$/
const META = /^(?:account(?:id)?|authuser(?:index)?|user|email|profile|name|password|token|access_token|refresh_token|expires|expiry|url|origin|domain|path|browserPath|apiKey|key|proxy|note|label|version)$/i
const NAME = /^[!#$%&'*+\-.^_`|~a-zA-Z\d]+$/
const SITES = new Set(["google.com", "accounts.google.com", "aistudio.google.com", "alkalimakersuite-pa.clients6.google.com"])
const invalid = message => new StudioError(message, 400)
const object = x => !!x && typeof x === "object" && !Array.isArray(x)
const isRow = x => object(x) && typeof x.name === "string" && "value" in x

function rows(source) {
  if (Array.isArray(source)) return source
  if (object(source)) return Object.entries(source).filter(([name]) => !META.test(name)).map(([name, value]) => ({ name, value }))
  if (typeof source === "string") {
    return source.replace(/^Cookie:\s*/i, "").split(";").map(pair => {
      const i = pair.indexOf("=")
      return i > 0 ? { name: pair.slice(0, i).trim(), value: pair.slice(i + 1).trim() } : null
    })
  }
  throw invalid("未找到 Cookie 列表。请选择浏览器导出的账号 JSON。")
}

// Only import the selected account's Google cookies.
// Ignore exported origins, local storage, navigation URLs and executable options.
function cookieRow(row, now) {
  if (!isRow(row) || typeof row.value !== "string" || row.partitionKey || row.partitionKeyOpaque) return
  const name = row.name.trim()
  const value = row.value
  if (!NAME.test(name) || !value || /[^!-~]|;/.test(value) || name.length + value.length > 4096) return
  const domain = row.domain ?? ".google.com"
  if (typeof domain !== "string") return
  const host = domain.trim().toLowerCase().replace(/^\./, "")
  if (!SITES.has(host)) return
  const path = row.path ?? "/"
  if (typeof path !== "string" || !path.startsWith("/") || /[^!-~]|[;?#]/.test(path)) return
  const session = row.session === true || row.expirationDate === 0 || row.expirationDate === "0"
  const raw = session ? null : row.expirationDate ?? row.expires ?? row.expiry
  // Session-only exports need a storage lifetime across CLI invocations.
  // This is a local retention limit, not an extension of Google's session.
  let expires = now + 7 * 86400
  if (raw != null && raw !== -1 && raw !== "-1") {
    const n = Number(raw)
    if (!Number.isFinite(n)) return
    expires = n > 1e12 ? n / 1000 : n
    if (expires <= now || expires > 253402300799) return
  }
  const hostOnly = row.hostOnly === true || name.startsWith("__Host-") ||
    (row.hostOnly !== false && !domain.trim().startsWith("."))
  const entry = {
    name, value, path, expires,
    secure: true, httpOnly: typeof row.httpOnly === "boolean" ? row.httpOnly : /^(?:SID|HSID|SSID|__Secure-[13]PSID)$/.test(name),
    ...(hostOnly ? { url: "https://" + host + "/" } : { domain: "." + host }),
  }
  const sameSite = typeof row.sameSite === "string" && row.sameSite.toLowerCase()
  if (sameSite === "strict") entry.sameSite = "Strict"
  if (sameSite === "lax") entry.sameSite = "Lax"
  if (sameSite === "none" || sameSite === "no_restriction") entry.sameSite = "None"
  return entry
}

function parseAccount(data, now) {
  const payload = Array.isArray(data) ? data : data?.storageState?.cookies ?? data?.cookies ?? data?.cookie ?? data
  const unique = new Map()
  for (const row of rows(payload)) {
    const cookie = cookieRow(row, now)
    if (cookie) unique.set([cookie.name, cookie.domain ?? cookie.url, cookie.path].join("\n"), cookie)
  }
  const cookies = [...unique.values()]
  if (!hasLogin(cookies)) {
    throw invalid("没有有效的 Google 登录 Cookie。请导入自己的 AI Studio 会话 JSON，检查域名和过期时间。")
  }
  if (cookies.length > 512) throw invalid("单个账号的 Google Cookie 数量超出限制。")
  const index = data?.authUser ?? data?.authuser ?? data?.authUserIndex ?? 0
  if (!["string", "number"].includes(typeof index) || !/^\d{1,2}$/.test(String(index))) throw invalid("authUser 必须是 0 到 99 的账号序号。")
  return { cookies, authUser: Number(index) }
}

export const hasLogin = cookies => cookies.some(cookie => LOGIN.test(cookie.name))

// Limit persisted data to the same Google hosts and fields accepted on
// import. Never turn a partitioned cookie into an unpartitioned one.
export function sessionCookies(rows) {
  const now = Math.floor(Date.now() / 1000)
  const cookies = rows.filter(row => row.domain && !row.partitionKey && !row.partitionKeyOpaque)
    .map(row => cookieRow(row, now)).filter(Boolean)
  return hasLogin(cookies) ? cookies : []
}

// One file may represent either a single browser session or several accounts.
// Per-account errors allow the rest of a batch to proceed.
export function parseAccounts(text, now = Math.floor(Date.now() / 1000)) {
  if (typeof text !== "string" || !text.trim()) throw invalid("请先粘贴 Google AI Studio 账号 JSON 或选择文件。")
  if (Buffer.byteLength(text) > 4 * 1024 * 1024) {
    throw invalid("请选择小于 4 MiB 的 JSON 文件。")
  }
  let root
  try {
    root = JSON.parse(text.trim().replace(/^\uFEFF/, ""))
  } catch {
    throw invalid("无法解析 JSON，请检查文件格式。")
  }
  const bundled = Array.isArray(root) && root.length && root.every(x =>
    object(x) && ("cookies" in x || "cookie" in x || "storageState" in x))
  const entries = bundled ? root : (object(root) && Array.isArray(root.accounts) ? root.accounts : [root])
  if (!entries.length || entries.length > 100) throw invalid("一次可导入 1 到 100 个账号。")
  return entries.map(data => {
    try {
      if (!object(data) && !Array.isArray(data)) throw invalid("账号必须是 Cookie 数组或 JSON 对象。")
      return parseAccount(data, now)
    } catch (error) {
      return { error: error instanceof StudioError ? error.message : "账号 JSON 格式无效。" }
    }
  })
}
