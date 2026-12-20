import { setTimeout as pause } from "node:timers/promises"
import { eligible } from "./catalog.mjs"
import { cancelled, deadline, expired, StudioError } from "./errors.mjs"
import { validEmail } from "./local.mjs"
import { createService } from "./service.mjs"

const REQUIRED = ["__Secure-1PSID", "SAPISID", "__Secure-1PAPISID", "__Secure-3PAPISID"]
const NON_CHAT = /(?:^|-)(?:image|tts|audio|live|embedding|robotics|video|music|build|search|computer-use)(?:-|$)/

export function validateCookies(cookies = []) {
  const names = new Set(cookies.filter(c => c.path === "/" &&
    (c.domain === ".google.com" || c.domain === ".aistudio.google.com" || c.url === "https://aistudio.google.com/"))
    .map(c => c.name))
  const missing = REQUIRED.filter(name => !names.has(name))
  if (missing.length) return "缺少 " + missing.join("、") + "。请从已登录的 AI Studio 页面重新导出完整 Cookie JSON，包含 HttpOnly 字段。"
}

function importError(item) {
  if (item?.code === "signed_out") return expired()
  if (item?.code === "account_restricted") return new StudioError("账号暂时无法使用 AI Studio，请在 Google 页面确认账号状态。", 403)
  return new StudioError("导入失败，请确认容器能访问 AI Studio、Cookie 完整有效且 authUser 对应正确的账号。", 400)
}

async function importAccount(client, cookies, authUser, previous, signal) {
  const item = {
    auth_user: authUser,
    cookies: JSON.stringify(cookies.map(({ url, ...row }) => url ? { ...row, domain: new URL(url).hostname } : row)),
  }
  // On re-login the backend verifies this address before it updates a session.
  if (validEmail(previous)) item.email = previous
  const { task } = await client.admin("accounts/import/cookies", { body: { items: [item] }, signal })
  const id = task?.id
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(id)) throw importError()
  try {
    let current = task
    while (current?.state === "running" || current?.state === "pending") {
      await pause(200, undefined, { signal })
      const { tasks } = await client.admin("accounts/tasks", { signal })
      current = tasks?.find(t => t.id === id)
    }
    const result = current?.items?.[0]
    if (current?.state !== "done" || result?.state !== "done" || !validEmail(result.label)) throw importError(result)
    return result.label
  } finally {
    // Also cancel a pending import if Magpie cancelled the login.
    await client.admin("accounts/tasks/" + id, { method: "DELETE", signal: AbortSignal.timeout(1500) }).catch(() => {})
  }
}

async function accountFor(client, email, signal) {
  const { accounts } = await client.admin("accounts", { signal })
  const account = accounts?.find(a => a.label === email)
  if (!account || account.state === "auth_required") throw expired()
  if (account.verification_required || account.state === "restricted") {
    throw new StudioError("此账号受限或需要验证，请先在 Google 完成验证后重新导入。", 403)
  }
  if (!account.enabled) throw new StudioError("该 AI Studio 账号已停用。", 403)
  return account
}

async function ensureStarted(client, signal) {
  let status = await client.admin("status", { signal })
  if (status.running) return
  if (status.state === "STOPPED") status = await client.admin("control/start", { body: {}, signal })
  while (!status.running && status.state === "LAUNCHING") {
    await pause(200, undefined, { signal })
    status = await client.admin("status", { signal })
  }
  if (!status.running) throw new StudioError("AIStudio2API 的模型服务尚未就绪，请稍后刷新。", 503)
}

async function checkResponse(response, client, email, signal) {
  if (response.ok) return
  await response.body?.cancel()
  const status = response.status
  if (status === 429) throw new StudioError("此账号调用过于频繁或额度不足，请稍后再试。", 429)
  if (status === 404) throw new StudioError("模型不可用，请在 Magpie 中刷新模型。", 404)
  if ([401, 403, 503].includes(status)) await accountFor(client, email, signal)
  if (status === 401) throw new StudioError("AIStudio2API 本地接口鉴权失败，请重启 Magpie 容器。", 503)
  if (status === 403) throw new StudioError("该账号暂时无法使用此模型，请检查权限或验证状态。", 403)
  throw new StudioError("AI Studio 请求失败（HTTP " + status + "），请检查网络、模型和账号状态。", status >= 400 ? status : 502)
}

async function readCatalog(client, email, signal) {
  let account = await accountFor(client, email, signal)
  while (account.transition === "syncing" || account.transition === "saving") {
    await pause(250, undefined, { signal })
    account = await accountFor(client, email, signal)
  }
  if (account.catalog_error && !account.models?.length) throw new StudioError("AI Studio 同步模型失败，请检查网络并重新导入。", 503)
  await ensureStarted(client, signal)
  // A cold start can populate the per-account list during service launch.
  if (!account.callable_models?.length) account = await accountFor(client, email, signal)
  const res = await client.api("models", email, { signal })
  await checkResponse(res, client, email, signal)
  const { data } = await res.json()
  // /v1/models can be a union of accounts. Never grant access from it alone.
  const allowed = new Set(account.callable_models ?? [])
  const models = eligible(data.filter(m => allowed.has(m.id) && !NON_CHAT.test(m.id) &&
    (!m.supported_generation_methods?.length || m.supported_generation_methods.includes("generateContent")))
    .map(m => ({ id: m.id, name: m.name, input: m.input_token_limit, output: m.output_token_limit })), null)
  return { email, models, plan: account.benefit_tier || undefined }
}

export function createBackend(directory, service = createService(directory)) {
  return {
    validate: validateCookies,
    async connect(cookies, authUser, previous, signal) {
      const error = validateCookies(cookies)
      if (error) throw new StudioError(error, 400)
      const cap = deadline(signal, 55000)
      const client = await service(cap)
      const email = await importAccount(client, cookies, authUser, previous, cap)
      return readCatalog(client, email, cap)
    },
    async catalog(email, signal) {
      const client = await service(signal)
      return readCatalog(client, email, signal)
    },
    async forward(email, body, signal) {
      const cap = deadline(signal, 600000)
      const client = await service(cap)
      await ensureStarted(client, cap)
      cancelled(cap)
      const res = await client.api("chat/completions", email, { signal: cap, body })
      await checkResponse(res, client, email, cap)
      return res
    },
  }
}
