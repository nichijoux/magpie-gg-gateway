import { randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { eligible } from "./catalog.mjs"
import { cancelled, deadline, expired, safeError, StudioError } from "./errors.mjs"
import { accountSession } from "./session.mjs"

export const PROFILE_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const TTL = 15 * 60 * 1000

export function profileRoot(directory) {
  const fallback = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie")
  return join(directory && isAbsolute(directory) ? directory : fallback, "gggateway", "profiles")
}

function directoryOf(root, id) {
  if (typeof id !== "string" || !PROFILE_ID.test(id)) throw expired()
  return join(root, id)
}

async function ensureRealDirectory(path) {
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new StudioError("专用浏览器目录无效。")
}

async function save(folder, data) {
  const file = join(folder, "catalog.json")
  const temporary = file + "." + randomUUID()
  await writeFile(temporary, JSON.stringify(data), { flag: "wx", mode: 0o600 })
  await rename(temporary, file)
}

function snapshot(result, authUser) {
  const models = eligible(result.models, null)
  if (!models.length) throw new StudioError("AI Studio 未返回此账号可用的对话模型。", 403)
  return { models, email: result.email, plan: result.plan, authUser, fetched: Date.now() }
}

export function createProfiles(directory, studio) {
  const root = profileRoot(directory)
  const busy = new Set()

  async function checked(auth) {
    if (auth?.type !== "oauth" || auth?.studioVersion !== 1) throw expired()
    const folder = directoryOf(root, auth.access)
    const browser = join(folder, "browser")
    try {
      await ensureRealDirectory(folder)
      await ensureRealDirectory(browser)
      const data = JSON.parse(await readFile(join(folder, "catalog.json"), "utf8"))
      if (!Array.isArray(data.models) || !Number.isInteger(data.authUser) || data.authUser < 0 || data.authUser > 99) throw expired()
      if (data.email && data.email !== auth.accountId) throw expired()
      const models = eligible(data.models, null)
      if (!models.length) throw expired()
      const session = data.isolated ? accountSession(root, auth.access) : undefined
      return { folder, browser, session, data: { ...data, models } }
    } catch {
      throw expired()
    }
  }

  async function exclusive(id, operation) {
    if (busy.has(id)) throw new StudioError("这个 AI Studio 账号正在使用中，请稍后重试。", 503)
    busy.add(id)
    try { return await operation() }
    finally { busy.delete(id) }
  }

  return {
    async connect({ cookies, authUser = 0, signal, previous } = {}) {
      const id = randomUUID()
      const folder = directoryOf(root, id)
      const browser = join(folder, "browser")
      let created = false
      try {
        cancelled(signal)
        await mkdir(root, { recursive: true, mode: 0o700 })
        await ensureRealDirectory(root)
        await mkdir(folder, { mode: 0o700 })
        created = true
        await mkdir(browser, { mode: 0o700 })
        if (!cookies) await studio.login(browser, deadline(signal, 9 * 60 * 1000))
        cancelled(signal)
        const session = cookies ? accountSession(root, id) : undefined
        const data = snapshot(await studio.inspect(browser, authUser, cookies, signal, session), authUser)
        if (session) data.isolated = true
        if (previous?.studioVersion === 1 && previous.accountId?.includes("@") &&
            data.email !== previous.accountId) {
          throw new StudioError("登录的 Google 账号与原账号不一致，请使用原账号重新登录或选择新增账号。", 400)
        }
        cancelled(signal)
        await save(folder, data)
        // Magpie stores a local, opaque profile reference, never a Google password
        // or the JSON import. Session storage is managed outside plugin-auth.
        return {
          type: "success", access: id, refresh: "", expires: 0,
          accountId: data.email || "AI Studio " + id.slice(0, 8),
          studioVersion: 1, plan: data.plan,
        }
      } catch (error) {
        await studio.forget?.(id)
        // Only the fresh, never-published folder from this invocation.
        if (created) await rm(folder, { recursive: true, force: true, maxRetries: 4 }).catch(() => {})
        cancelled(signal)
        return { type: "failed", error: safeError(error).message }
      }
    },

    async catalog(auth, { signal, refresh, local } = {}) {
      const { folder, browser, data, session } = await checked(auth)
      if (local || (!refresh && (busy.has(auth.access) || Date.now() - data.fetched < TTL))) return data
      return exclusive(auth.access, async () => {
        try {
          const next = snapshot(await studio.inspect(browser, data.authUser, null, deadline(signal, 16500), session, data.email), data.authUser)
          if (session) next.isolated = true
          if (data.email && next.email && data.email !== next.email) throw expired()
          next.email ??= data.email
          await save(folder, next)
          return next
        } catch (error) {
          cancelled(signal)
          throw safeError(error)
        }
      })
    },

    async generate(auth, id, prompt, emit, signal) {
      const { browser, data, session } = await checked(auth)
      const model = data.models.find(item => item.id === id)
      if (!model) throw new StudioError("该账号的模型列表没有此模型，请在 Magpie 中刷新。", 404)
      return exclusive(auth.access, () =>
        studio.generate(browser, data.authUser, { ...model, email: data.email }, prompt, emit, signal, session))
    },
  }
}
