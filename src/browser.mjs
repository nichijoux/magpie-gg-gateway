import { spawn } from "node:child_process"
import { accessSync, constants, statSync } from "node:fs"
import { basename, delimiter, isAbsolute, join } from "node:path"
import { PassThrough, Writable } from "node:stream"
import { Worker } from "node:worker_threads"
import { fileURLToPath } from "node:url"
import { setTimeout as pause } from "node:timers/promises"
import { cancelled, StudioError } from "./errors.mjs"

const helper = fileURLToPath(new URL("./browser-pipe.mjs", import.meta.url))

export function isShell(path) {
  return /headless[-_]shell(?:\.exe)?$/i.test(basename(path))
}

function executable(file) {
  if (!isAbsolute(file)) return false
  try {
    accessSync(file, constants.X_OK)
    return statSync(file).isFile()
  } catch { return false }
}

export function browserBinary(configured = process.env.GGGATEWAY_BROWSER_PATH, { desktop = false } = {}) {
  if (configured !== undefined) {
    if (typeof configured !== "string" || !executable(configured)) {
      throw new StudioError("browserPath 必须是运行 Magpie 的环境内可执行的 Chromium、Chrome 或 Edge 绝对路径。")
    }
    if (desktop && isShell(configured)) throw new StudioError("无头版无法打开登录窗口或恢复旧的浏览器资料，请粘贴账号 JSON。", 400)
    return configured
  }
  const env = process.env
  let paths
  if (process.platform === "win32") {
    const roots = [env.ProgramFiles, env.PROGRAMFILES, env["ProgramFiles(x86)"], env.LOCALAPPDATA,
      "C:\\Program Files", "C:\\Program Files (x86)"].filter(Boolean)
    paths = ["Google/Chrome/Application/chrome.exe", "Microsoft/Edge/Application/msedge.exe"]
      .flatMap(file => roots.map(root => join(root, file)))
  } else if (process.platform === "darwin") {
    paths = ["Google Chrome", "Microsoft Edge", "Chromium"].flatMap(name =>
      ["/Applications", join(env.HOME ?? "", "Applications")].map(dir => join(dir, name + ".app", "Contents/MacOS", name)))
  } else {
    const folders = [...new Set([...(env.PATH ?? "").split(delimiter).filter(isAbsolute), "/usr/bin", "/usr/local/bin"])]
    const names = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"]
    if (!desktop) names.unshift("chromium-headless-shell", "chrome-headless-shell", "headless_shell")
    paths = names.flatMap(name => folders.map(dir => join(dir, name)))
    if (!desktop) paths.push("/usr/lib/chromium/chromium-headless-shell")
  }
  const path = paths.find(executable)
  if (!path && process.platform === "linux") {
    throw new StudioError(desktop
      ? "未找到完整浏览器。旧账号请在无头版中通过粘贴 JSON 重新添加。"
      : "未找到浏览器。请在 Magpie 容器内安装 chromium-headless-shell，或指定 GGGATEWAY_BROWSER_PATH。")
  }
  if (!path) throw new StudioError("未找到 Chrome 或 Edge。请安装浏览器，或在插件选项里指定 browserPath。")
  return path
}

// Windows Bun can disconnect a new pair of child pipes while garbage
// collecting an earlier one. Give each pair its own short-lived worker.
function isolatedPipe(binary, directory, args) {
  const worker = new Worker(helper, { workerData: { binary, directory, args } })
  const reader = new PassThrough()
  const writer = new Writable({
    write(packet, _encoding, done) {
      try { worker.postMessage(packet); done() }
      catch (error) { done(error) }
    },
  })
  const exited = new Promise(resolve => {
    worker.on("message", packet => {
      if (packet === null) {
        reader.end()
        worker.terminate()
      } else if (!reader.destroyed) reader.write(Buffer.from(packet))
    })
    worker.once("error", () => resolve(-1))
    worker.once("exit", resolve)
  })
  return { exited, reader, writer, kill: () => worker.postMessage(null) }
}

function launch(binary, directory, visible, url) {
  const args = [
    "--user-data-dir=" + directory, "--no-first-run", "--no-default-browser-check",
    "--disable-background-mode", "--disable-sync",
  ]
  if (visible) args.push("--new-window", url)
  else {
    if (!isShell(binary)) args.push("--headless=new")
    args.push("--remote-debugging-pipe", "--window-size=1440,1000", "about:blank")
  }
  if (!visible && process.platform === "win32" && process.versions.bun) return isolatedPipe(binary, directory, args)
  const child = spawn(binary, args, {
    cwd: directory, windowsHide: !visible, shell: false,
    stdio: visible ? "ignore" : ["ignore", "ignore", "pipe", "pipe", "pipe"],
  })
  // Recognise fixed diagnostics only. Browser stderr can contain URLs and
  // other private data and must never reach Magpie's logs.
  let failure
  child.stderr?.on("data", chunk => {
    const text = chunk.toString()
    if (/No usable sandbox|Running as root|Failed to move to new namespace|zygote_host_impl_linux|sandbox.*not configured/i.test(text)) {
      failure = new StudioError("Chromium 沙箱启动失败。请使用非 root 用户，并按插件 Docker 说明检查用户命名空间和 seccomp 设置。", 503)
    } else if (/error while loading shared libraries/i.test(text)) {
      failure = new StudioError("无头浏览器缺少共享库，请在容器内使用包管理器安装完整依赖。", 503)
    }
  })
  const exited = new Promise(resolve => {
    child.once("error", () => resolve(-1))
    child.once("exit", code => resolve(code ?? -1))
  })
  return { exited, writer: child.stdio[3], reader: child.stdio[4], kill: () => child.kill(), failure: () => failure }
}

// The interactive browser has no DevTools connection. The user signs in on
// Google's own page and closes this window before the plugin opens the profile.
export async function loginWindow({ binary, directory, url, signal }) {
  cancelled(signal)
  const { exited, kill: abort } = launch(binary, directory, true, url)
  signal.addEventListener("abort", abort, { once: true })
  try {
    const code = await exited
    cancelled(signal)
    if (code !== 0) throw new StudioError("登录窗口未能正常退出。请检查浏览器安装和桌面环境。")
  } finally {
    signal.removeEventListener("abort", abort)
  }
}

const closedError = () => new StudioError("专用浏览器已退出或账号正在使用。请稍后重试。", 503)

// Chrome's private pipe carries NUL-delimited CDP messages over fds 3 and 4.
// There is no TCP debugger and no connection to a pre-existing browser.
class Pipe {
  #seq = 0
  #pending = new Map()
  #events = new Set()
  #writer
  #reader
  #writing = Promise.resolve()
  #closed = false

  get closed() { return this.#closed }

  constructor({ exited, writer, reader: input }) {
    this.#writer = writer
    this.#reader = input
    const stop = () => this.stop()
    exited.then(stop)
    this.#writer.on("error", stop)
    input.on("error", stop)
    input.once("end", stop)
    input.setEncoding("utf8")
    let pending = ""
    input.on("data", chunk => {
      const messages = (pending + chunk).split("\0")
      pending = messages.pop()
      if (pending.length > 64 * 1024 * 1024) return stop()
      for (const text of messages) {
        if (!text) continue
        let message
        try { message = JSON.parse(text) } catch { return stop() }
        const call = this.#pending.get(message.id)
        if (call) {
          this.#pending.delete(message.id)
          clearTimeout(call.timer)
          if (message.error) call.reject(new StudioError("浏览器操作失败，请更新 Chromium、Chrome 或 Edge 后重试。"))
          else call.resolve(message.result)
        } else if (message.method) {
          for (const handle of this.#events) handle(message)
        }
      }
    })
  }

  stop() {
    if (this.#closed) return
    this.#closed = true
    this.#events.clear()
    this.#reader.destroy()
    this.#writer.destroy()
    for (const call of this.#pending.values()) {
      clearTimeout(call.timer)
      call.reject(closedError())
    }
    this.#pending.clear()
  }

  listen(fn) {
    this.#events.add(fn)
    return () => this.#events.delete(fn)
  }

  // CDP frames may contain a large JSON export or prompt. Keep writes in
  // order and do not enqueue an entire conversation on a Windows pipe.
  async #write(packet) {
    const size = process.platform === "win32" ? 4096 : 65536
    for (let offset = 0; offset < packet.length && !this.#closed; offset += size) {
      await new Promise((resolve, reject) => {
        this.#writer.write(packet.subarray(offset, offset + size), error => error ? reject(error) : resolve())
      })
    }
  }

  send(method, params = {}, sessionId, timeout = 15000) {
    if (this.#closed) return Promise.reject(closedError())
    const id = ++this.#seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        reject(new StudioError("浏览器未及时响应（" + method + "），请关闭占用专用账号的窗口后重试。", 504))
      }, timeout)
      this.#pending.set(id, { resolve, reject, timer })
      try {
        const packet = Buffer.from(JSON.stringify({ id, method, params, sessionId }) + "\0")
        this.#writing = this.#writing.then(() => this.#write(packet)).catch(() => this.stop())
      } catch {
        this.stop()
      }
    })
  }
}

// A process owns the pipe. A tab owns only its CDP session and listeners.
export async function startBrowser({ binary, directory }) {
  if (process.platform === "linux" && process.getuid?.() === 0) {
    throw new StudioError("请以非 root 用户运行 Magpie，官方容器默认用户为 nonroot。", 503)
  }
  const processHandle = launch(binary, directory, false)
  const { exited, kill } = processHandle
  const pipe = new Pipe(processHandle)
  let closing
  const close = () => closing ??= (async () => {
    await pipe.send("Browser.close", {}, undefined, 1250).catch(() => {})
    const timedOut = await Promise.race([exited.then(() => false), pause(2200, true, { ref: false })])
    pipe.stop()
    if (timedOut) {
      kill()
      await Promise.race([exited, pause(1000, undefined, { ref: false })])
    }
  })()
  try {
    await pipe.send("Browser.getVersion", {}, undefined, 10000)
  } catch (error) {
    await close()
    throw processHandle.failure?.() ?? error
  }
  return {
    close, exited,
    get closed() { return pipe.closed || !!closing },
    async context() {
      const { browserContextId } = await pipe.send("Target.createBrowserContext", { disposeOnDetach: true })
      if (!browserContextId) throw new StudioError("无法创建隔离的浏览器上下文。", 503)
      return browserContextId
    },
    dispose(browserContextId) {
      return pipe.send("Target.disposeBrowserContext", { browserContextId }, undefined, 2500)
    },
    tab(browserContextId, signal) {
      return openTab(pipe, browserContextId, signal)
    },
  }
}

async function openTab(pipe, browserContextId, signal) {
  cancelled(signal)
  const { targetId } = await pipe.send("Target.createTarget", { url: "about:blank", browserContextId })
  const listeners = new Set()
  let detached = false
  let closing
  const close = () => closing ??= (async () => {
    signal.removeEventListener("abort", abort)
    for (const off of listeners) off()
    listeners.clear()
    await pipe.send("Target.closeTarget", { targetId }, undefined, 2500)
  })()
  const abort = () => { close().catch(() => {}) }
  signal.addEventListener("abort", abort, { once: true })
  try {
    cancelled(signal)
    const { sessionId } = await pipe.send("Target.attachToTarget", { targetId, flatten: true })
    const send = (method, params) => {
      cancelled(signal)
      if (closing || detached) throw closedError()
      return pipe.send(method, params, sessionId)
    }
    const listen = fn => {
      const off = pipe.listen(event => {
        if (event.sessionId === sessionId) fn(event.method, event.params)
      })
      listeners.add(off)
      return () => { off(); listeners.delete(off) }
    }
    const functions = new Map()
    listeners.add(pipe.listen(event => {
      if (event.method === "Target.detachedFromTarget" && event.params.sessionId === sessionId) detached = true
    }))
    listen((method, params) => {
      if (method === "Inspector.detached" || method === "Inspector.targetCrashed") detached = true
      if (method === "Page.frameNavigated" && !params.frame.parentId) functions.clear()
    })
    await send("Page.enable")
    await send("Network.enable", { maxTotalBufferSize: 48 * 1024 * 1024, maxResourceBufferSize: 32 * 1024 * 1024, maxPostDataSize: 0 })
    return {
      close, send, listen,
      get closed() { return pipe.closed || !!closing || detached },
      async seed(cookies) {
        try { await pipe.send("Storage.setCookies", { cookies, browserContextId }) }
        catch { throw new StudioError("浏览器拒绝了 Cookie，请重新导出有效的 Google 会话 JSON。", 400) }
      },
      async cookies() {
        if (!browserContextId) throw new StudioError("仅支持读取本次导入的独立会话。")
        return (await pipe.send("Storage.getCookies", { browserContextId })).cookies
      },
      async navigate(url) {
        const result = await send("Page.navigate", { url })
        if (result.errorText) throw new StudioError("无法打开 Google AI Studio，请检查浏览器的网络和代理设置。", 503)
      },
      async evaluate(fn, ...args) {
        if (!functions.has(fn)) {
          functions.set(fn, send("Runtime.evaluate", { expression: "(" + fn.toString() + ")" }))
        }
        const handle = functions.get(fn)
        try {
          const objectId = (await handle).result.objectId
          if (!objectId) throw new StudioError("加载 AI Studio 页面操作失败。")
          const { result, exceptionDetails } = await send("Runtime.callFunctionOn", {
            objectId, functionDeclaration: "function(...args) { return this(...args) }",
            arguments: args.map(value => ({ value })), returnByValue: true,
          })
          if (exceptionDetails) throw new StudioError("无法读取 AI Studio 页面，请检查页面是否已加载。")
          return result.value
        } catch (error) {
          if (functions.get(fn) === handle) functions.delete(fn)
          throw error
        }
      },
    }
  } catch (error) {
    await close().catch(() => {})
    cancelled(signal)
    throw error
  }
}

// Visible login and profiles created before 0.3 retain their own on-disk
// Chromium profile. They never share the JSON import browser's default jar.
export async function openBrowser({ binary, directory, signal }) {
  cancelled(signal)
  const browser = await startBrowser({ binary, directory })
  const close = () => {
    signal.removeEventListener("abort", close)
    return browser.close()
  }
  signal.addEventListener("abort", close, { once: true })
  try {
    const tab = await browser.tab(undefined, signal)
    return Object.assign(tab, { close })
  } catch (error) {
    await close()
    cancelled(signal)
    throw error
  }
}
