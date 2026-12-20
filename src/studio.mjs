import { setTimeout as pause } from "node:timers/promises"
import { browserBinary, isShell, loginWindow, openBrowser } from "./browser.mjs"
import { createPool } from "./pool.mjs"
import { eligible, readDirectory, readTier } from "./catalog.mjs"
import { cancelled, deadline, expired, safeError, StudioError } from "./errors.mjs"
import { statusError, StudioFrames } from "./frames.mjs"
import { pageAction } from "./page.mjs"

export const STUDIO = "https://aistudio.google.com"
const RPC = ["https://alkalimakersuite-pa.clients6.google.com", "https://alkalimakersuite-pa.googleapis.com"]

function pageURL(origin, authUser, model) {
  const account = authUser ? "/u/" + authUser : ""
  const url = new URL(account + "/prompts/new_chat", origin)
  url.searchParams.set("temporary", "true")
  if (model) url.searchParams.set("model", model)
  return url.href
}

function methodOf(event, origin) {
  if (event.type === "Preflight") return
  let url
  try { url = new URL(event.response.url) } catch { return }
  if (url.origin !== origin && !RPC.includes(url.origin)) return
  return url.pathname.match(/[./]MakerSuiteService\/(ListModels|GetAiStudioBenefitTier|GenerateContent|StreamGenerateContent)$/)?.[1]
}

async function readBody(tab, requestId) {
  const packet = await tab.send("Network.getResponseBody", { requestId })
  return packet.base64Encoded ? Buffer.from(packet.body, "base64").toString("utf8") : packet.body
}

async function state(tab, origin, signal, model) {
  cancelled(signal)
  const snapshot = await tab.evaluate(pageAction, origin, "state", model ?? {}).catch(error => {
    cancelled(signal)
    if (error?.status === 503 || error?.status === 504) throw error
    return null // A navigation can replace the page's execution context.
  })
  if (snapshot?.status === "login") throw expired()
  if (snapshot?.status === "unavailable") throw new StudioError("此账号或地区无法使用 AI Studio。请先检查网页的可用性。", 403)
  return snapshot
}

async function discover(tab, origin, authUser, signal) {
  const requests = new Map()
  let directory, tier, failure, readySince, firstList
  const read = async (id, method) => {
    const text = await readBody(tab, id)
    if (method === "ListModels") {
      const entries = readDirectory(text)
      if (entries.length) {
        directory = entries
        firstList ??= Date.now()
      }
    } else tier = readTier(text)
  }
  const unsubscribe = tab.listen((action, event) => {
    if (action === "Network.responseReceived") {
      const method = methodOf(event, origin)
      if (method !== "ListModels" && method !== "GetAiStudioBenefitTier") return
      if (event.response.status === 200) requests.set(event.requestId, method)
      else if (method === "ListModels") failure = statusError(event.response.status)
    } else if (action === "Network.loadingFinished" && requests.has(event.requestId)) {
      const method = requests.get(event.requestId)
      requests.delete(event.requestId)
      read(event.requestId, method).catch(error => {
        if (method === "ListModels") failure = safeError(error)
      })
    }
  })
  try {
    await tab.navigate(pageURL(origin, authUser))
    let opened = false
    for (;;) {
      const screen = await state(tab, origin, signal)
      if (failure?.status === 401 || failure?.status === 403 || failure?.status === 429) throw failure
      if (screen?.status === "ready") {
        readySince ??= Date.now()
        if (screen.authUser != null && Number(screen.authUser) !== authUser) {
          throw new StudioError("AI Studio 打开的账号序号与导入文件不符。", 400)
        }
        if (directory && (tier || Date.now() - firstList > 1000) && (screen.email || Date.now() - readySince > 1000)) {
          const models = eligible(directory, tier)
          if (!models.length) throw new StudioError("该账号的目录中没有符合权限的对话模型。", 403)
          return { models, email: screen.email, plan: tier?.plan }
        }
        // The website sometimes serves the directory from its own cache.
        // Use only enabled picker entries with an explicit model ID.
        if (!directory && Date.now() - readySince > 2200) {
          if (!opened) {
            opened = true
            await tab.evaluate(pageAction, origin, "open")
          } else if (screen.options.length) {
            const items = screen.options.map(id => ({ id }))
            const models = eligible(items, tier)
            if (models.length) return { models, email: screen.email, plan: tier?.plan }
          } else if (Date.now() - readySince > 5500) {
            throw failure ?? new StudioError("未读到当前账号的模型。请先在专用窗口完成 AI Studio 初次使用设置，再刷新。")
          }
        }
      }
      await pause(180, undefined, { signal })
    }
  } finally {
    unsubscribe()
  }
}

async function readyForPrompt(tab, origin, authUser, model, signal) {
  await tab.navigate(pageURL(origin, authUser, model.id))
  let began, opened = false, chosen = false
  for (;;) {
    const screen = await state(tab, origin, signal, model)
    if (screen?.status === "ready") {
      if (model.email && screen.email && model.email !== screen.email) throw expired()
      if (screen.authUser != null && Number(screen.authUser) !== authUser) {
        throw new StudioError("当前 AI Studio 账号发生变化，请重新登录。", 401)
      }
      began ??= Date.now()
      const elapsed = Date.now() - began
      if (model.email && !screen.email) {
        if (elapsed > 5500) throw new StudioError("无法确认当前 Google 账号，已停止发送。请重新登录。", 401)
        await pause(180, undefined, { signal })
        continue
      }
      if (screen.selected) return
      if (!screen.picker && screen.fromURL === model.id && elapsed >= 1200) return
      if (screen.picker && !opened && elapsed > 1100) {
        opened = await tab.evaluate(pageAction, origin, "open") === true
      } else if (opened && !chosen) {
        chosen = await tab.evaluate(pageAction, origin, "choose", model) === true
      }
      if (elapsed > 5500) {
        throw new StudioError("AI Studio 没有选中所请求的模型，已停止发送。请刷新账号的模型目录。", 403)
      }
    }
    await pause(180, undefined, { signal })
  }
}

async function submit(tab, origin, prompt, signal) {
  if (await tab.evaluate(pageAction, origin, "fill", { prompt }) !== true) {
    throw new StudioError("找不到可编辑的 AI Studio 提示框，请重新打开登录窗口检查。")
  }
  for (let attempt = 0; attempt < 35; attempt++) {
    await pause(140, undefined, { signal })
    const action = await tab.evaluate(pageAction, origin, "run")
    if (action === "clicked") return
    if (action?.status === "login") throw expired()
    if (action === "missing" && attempt > 5) {
      // The standard Playground shortcut, used only if no Run button exists.
      const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: process.platform === "darwin" ? 4 : 2 }
      await tab.send("Input.dispatchKeyEvent", { type: "keyDown", ...key })
      await tab.send("Input.dispatchKeyEvent", { type: "keyUp", ...key })
      return
    }
  }
  throw new StudioError("AI Studio 的运行按钮尚不可用，请确认账号已完成必要设置。", 403)
}

// Observe only the response the site makes for this submission. Do not
// intercept, modify, sign or replay its request. Older Chrome versions can
// return just the final response body instead of incremental data.
async function runPrompt(tab, origin, prompt, signal, emit) {
  const decoder = new TextDecoder()
  const frames = new StudioFrames(emit)
  let id, error, result, bytes = 0
  let work = Promise.resolve()
  const enqueue = fn => {
    work = work.then(() => { if (!error) return fn() }).catch(e => { error = safeError(e) })
  }
  function read(chunk) {
    if (!chunk) return
    const buffer = Buffer.from(chunk, "base64")
    bytes += buffer.length
    frames.write(decoder.decode(buffer, { stream: true }))
  }
  const off = tab.listen((action, event) => {
    if (!id && action === "Network.responseReceived") {
      const method = methodOf(event, origin)
      if (method !== "GenerateContent" && method !== "StreamGenerateContent") return
      id = event.requestId
      const status = event.response.status
      if (status < 200 || status > 299) {
        error = statusError(status)
        return
      }
      enqueue(async () => {
        const stream = await tab.send("Network.streamResourceContent", { requestId: id }).catch(() => null)
        if (stream) read(stream.bufferedData)
      })
    }
    if (!id || event.requestId !== id) return
    if (action === "Network.dataReceived" && event.data) enqueue(() => read(event.data))
    if (action === "Network.loadingFailed") error = new StudioError("AI Studio 连接已断开，不会自动重发。")
    if (action === "Network.loadingFinished") enqueue(async () => {
      if (bytes) frames.write(decoder.decode())
      else frames.write(await readBody(tab, id))
      result = frames.end()
    })
  })
  try {
    await submit(tab, origin, prompt, signal)
    const started = Date.now()
    let previous = "", stable = 0, noticed = false
    for (;;) {
      cancelled(signal)
      if (tab.closed) throw new StudioError("浏览器连接中断，未重复提交这次请求。", 503)
      if (error) throw error
      if (result) return result
      if (!id) {
        const reply = await tab.evaluate(pageAction, origin, "reply")
        if (reply?.status === "login") throw expired()
        if (reply?.text) noticed = true
        if (reply?.text && !reply.running && !id) {
          stable = reply.text === previous ? stable + 1 : 0
          previous = reply.text
          if (stable >= 3) {
            emit(previous)
            return { reason: "stop" }
          }
        } else stable = 0
        if (!noticed && Date.now() - started > 90000) {
          throw new StudioError("网页没有开始返回回答，请检查账号状态和模型。为避免重复调用，未重发请求。", 504)
        }
      }
      await pause(id ? 60 : 250, undefined, { signal })
    }
  } finally {
    off()
  }
}

export function createStudio({ browserPath = process.env.GGGATEWAY_BROWSER_PATH, browserIdleSeconds } = {}, adapters = {}) {
  const origin = adapters.origin ?? STUDIO
  const open = adapters.open ?? openBrowser
  const login = adapters.login ?? loginWindow
  const pool = createPool({ browserPath, browserIdleSeconds }, adapters.start)
  const canLogin = !!adapters.login || (process.platform !== "linux" || !!(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) &&
    !(typeof browserPath === "string" && isShell(browserPath))
  async function visit(directory, session, cookies, signal, operation) {
    if (session) return pool.visit(session, cookies, signal, operation)
    const tab = await open({ binary: browserBinary(browserPath), directory, signal })
    try {
      if (cookies) await tab.seed(cookies)
      return await operation(tab)
    } catch (error) {
      cancelled(signal)
      throw error
    } finally {
      await tab.close()
    }
  }
  return {
    canLogin, close: pool.close, forget: pool.forget,
    async login(directory, signal) {
      if (!canLogin) throw new StudioError("无桌面环境请在 Magpie 中粘贴会话 JSON 或导入文件。", 400)
      await login({ binary: browserBinary(browserPath, { desktop: !adapters.login }), directory, signal, url: pageURL(origin, 0) })
    },
    async inspect(directory, authUser, cookies, signal, session, email) {
      const limit = deadline(signal, 35000)
      return visit(directory, session, cookies, limit, async tab => {
        const result = await discover(tab, origin, authUser, limit)
        if (email && result.email && email !== result.email) throw expired()
        return result
      })
    },
    async generate(directory, authUser, model, prompt, emit, signal, session) {
      const limit = deadline(signal, 600000)
      return visit(directory, session, null, limit, async tab => {
        const ready = deadline(limit, 35000)
        try {
          await readyForPrompt(tab, origin, authUser, model, ready)
        } catch (error) {
          cancelled(ready)
          throw error
        }
        return runPrompt(tab, origin, prompt, limit, emit)
      })
    },
  }
}
