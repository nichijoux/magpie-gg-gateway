import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { chmod, lstat, mkdir, readFile, readlink, realpath, rename, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { join } from "node:path"
import { setTimeout as pause } from "node:timers/promises"
import { cancelled, StudioError } from "./errors.mjs"
import { installEngine } from "./install.mjs"
import { localClient, localRequest } from "./local.mjs"

const secret = () => randomBytes(32).toString("hex")
const address = port => "127.0.0.1:" + port

async function freePort() {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

async function running(state, binary) {
  if (!Number.isSafeInteger(state?.pid) || state.pid < 1 ||
      !Number.isInteger(state.port) || state.port < 1 || state.port > 65535 ||
      ![state.password, state.key].every(value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value))) return false
  try {
    return await readlink("/proc/" + state.pid + "/exe") === binary
  } catch { return false }
}

async function ready(state, binary) {
  if (!await running(state, binary)) return false
  try {
    const res = await localRequest(state.port, "/health", { signal: AbortSignal.timeout(1000) })
    return res.ok && (await res.json()).status === "ok"
  } catch { return false }
}

function environment(home, state, preview) {
  const env = {
    HOME: home, PATH: "/usr/bin:/bin", LANG: "C.UTF-8",
    LISTEN_ADDR: address(state.port), PREVIEW_LISTEN_ADDR: address(preview),
    ADMIN_AUTH_ENABLED: "true", ADMIN_USERNAME: "magpie", ADMIN_PASSWORD: state.password,
    PROXY_API_KEY: state.key, AISTUDIO_AUTH_STATES: join(home, "auth"),
    AUTO_START: "true", WARM_WORKER_LIMIT: "0", MAX_ACTIVE_WORKERS: "2",
    PER_ACCOUNT_CONCURRENCY: "1", UPSTREAM_CHANNELS: "playground",
    LOG_FILE: "false", REQUEST_BODY_LOG: "false", NONSTREAM_KEEPALIVE: "false",
  }
  for (const key of ["SSL_CERT_FILE", "SSL_CERT_DIR", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy"]) {
    if (process.env[key]) env[key] = process.env[key]
  }
  return env
}

// The Magpie daemon and CLI can load the plugin in separate Bun processes.
// flock -F keeps the lock for the lifetime of AIStudio2API itself.
async function acquire(home, binary) {
  const file = join(home, "service.json")
  async function existing() {
    const state = await readFile(file, "utf8").then(JSON.parse).catch(() => null)
    if (await ready(state, binary)) return state
  }

  const found = await existing()
  if (found) return found
  const state = { port: await freePort(), password: secret(), key: secret() }
  let preview
  do { preview = await freePort() } while (preview === state.port)
  const child = spawn("/usr/bin/flock", ["-n", "-F", join(home, "run.lock"), binary], {
    cwd: home, env: environment(home, state, preview), detached: true, stdio: "ignore",
  })
  state.pid = child.pid
  let failed = false
  child.once("error", () => { failed = true })
  child.unref()
  try {
    for (let i = 0; i < 80 && !failed; i++) {
      if (child.exitCode !== null || child.signalCode) {
        // Another host may have won the lock while we were installing.
        const other = await existing()
        if (other) return other
        if (child.exitCode !== 1) break
      } else if (await ready(state, binary)) {
        await localClient(state).admin("accounts", { signal: AbortSignal.timeout(3000) })
        const tmp = file + "." + secret()
        await writeFile(tmp, JSON.stringify(state), { flag: "wx", mode: 0o600 })
        await rename(tmp, file)
        return state
      }
      await pause(100)
    }
    throw new StudioError("AIStudio2API 启动失败。请确认容器有 flock、/config 允许执行程序，升级后可重启容器再试。", 503)
  } catch (error) {
    if (child.pid && child.exitCode === null) child.kill()
    throw error
  }
}

export function createService(directory, localArchive) {
  let binary, active, starting
  async function start(signal) {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    if (!(await lstat(directory)).isDirectory()) throw new StudioError("AIStudio2API 数据目录无效。")
    await chmod(directory, 0o700)
    const home = await realpath(directory)
    binary = await installEngine(home, signal, localArchive)
    cancelled(signal)
    const state = await acquire(home, binary)
    active = { state, client: localClient(state) }
    return active.client
  }
  return async function service(signal) {
    cancelled(signal)
    if (active && await running(active.state, binary)) return active.client
    starting ??= start(signal).finally(() => { starting = null })
    const client = await starting
    cancelled(signal)
    return client
  }
}
