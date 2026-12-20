// The test runs a real Magpie CLI + Bun host with a disposable portable
// data directory. The browser test site listens only on loopback.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { access, chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { basename, delimiter, dirname, join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import { browserBinary } from "../src/browser.mjs"
import { COOKIE, makeSite, MODEL } from "./site.mjs"
import { FULL, managedSite } from "./managed-site.mjs"
import { checkUI } from "./ui.mjs"

const managed = process.argv.includes("--managed")
const sessionJSON = managed ? FULL : COOKIE
const root = dirname(dirname(fileURLToPath(import.meta.url)))
const suffix = process.platform === "win32" ? ".exe" : ""
const model = "gggateway/pg-" + MODEL
const reply = "你好，收到"

async function freeAddress() {
  const server = createServer().listen(0, "127.0.0.1")
  await once(server, "listening")
  const base = "http://127.0.0.1:" + server.address().port
  await new Promise(resolve => server.close(resolve))
  return base
}

async function fixturePlugin(home, site) {
  const folder = join(home, "test-plugin")
  await mkdir(folder)
  await writeFile(join(folder, "package.json"), JSON.stringify({
    name: "magpie-gg-test", type: "module", main: "./index.mjs",
  }))
  const source = file => JSON.stringify(pathToFileURL(join(root, "src", file + ".mjs")).href)
  if (managed) {
    await writeFile(join(folder, "index.mjs"), `
      import { createProvider } from ${source("provider")}
      import { createBackend } from ${source("backend")}
      import { localClient } from ${source("local")}
      const client = localClient(${JSON.stringify(site.params)})
      export const TestPlugin = async input => createProvider(input, {}, createBackend(null, async () => client))
    `)
    return folder
  }
  // Only this isolated test entry point selects a local site. An attempted
  // interactive login records a marker instead of opening a window.
  await writeFile(join(folder, "index.mjs"), `
    import { createProvider } from ${source("provider")}
    import { createStudio } from ${source("studio")}
    import { writeFile } from "node:fs/promises"
    export const TestPlugin = async input => createProvider(input, createStudio(
      { browserPath: ${JSON.stringify(browserBinary())} },
      { origin: ${JSON.stringify(site.origin)}, login: async () => {
        await writeFile(${JSON.stringify(join(home, "login-marker"))}, "opened")
      } }
    ))
  `)
  return folder
}

async function binary(name, specified) {
  if (specified) return resolve(specified)
  for (const folder of process.env.PATH.split(delimiter)) {
    const file = join(folder, name + suffix)
    try {
      await access(file)
      return file
    } catch {}
  }
  throw new Error("Set MAGPIE_BIN and MAGPIE_BUN to the CLI and Bun executable paths.")
}

async function run(home, site) {
  const bin = join(home, "magpie" + suffix)
  await copyFile(await binary("magpie", process.env.MAGPIE_BIN), bin)
  await chmod(bin, 0o700)
  await mkdir(join(home, "data"))
  await writeFile(join(home, "data", "settings.json"), JSON.stringify({ lang: "zh" }))
  const base = await freeAddress()
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    windir: process.env.windir, SystemDrive: process.env.SystemDrive,
    ProgramFiles: process.env.ProgramFiles, ProgramData: process.env.ProgramData,
    ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT,
    HOME: home, USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
    XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"),
    TMP: home, TEMP: home, TMPDIR: home, NO_COLOR: "1", DO_NOT_TRACK: "1",
    MAGPIE_NO_INSTALL: "1", MAGPIE_NO_KEYCHAIN: "1", MAGPIE_NO_STATS: "1",
    MAGPIE_ADDR: new URL(base).host,
    MAGPIE_BUN: await binary("bun", process.env.MAGPIE_BUN),
  }
  await mkdir(env.APPDATA, { recursive: true })
  await mkdir(env.LOCALAPPDATA, { recursive: true })
  const options = { env, cwd: home, windowsHide: true }
  async function cli(args, stdin = "", cwd = home) {
    const proc = spawn(bin, args, { ...options, cwd, timeout: 50000 })
    let out = ""
    proc.stdout.on("data", chunk => { out += chunk })
    proc.stderr.on("data", chunk => { out += chunk })
    proc.stdin.end(stdin)
    const [status] = await once(proc, "close")
    assert.equal(status, 0, args.join(" ") + "\n" + out)
    assert.ok(!out.includes("fixture-only"), "the CLI leaked the session JSON")
    return out
  }
  await cli(["plugin", "add", "."], "", root)
  const production = await cli(["plugin", "list", "--json"])
  assert.match(production, /gggateway/)
  if (!managed) await checkUI({ home, bin, options, url: await freeAddress(), validateOnly: true })
  await cli(["plugin", "rm", root])
  console.log("OK  production plugin installation and discovery")

  await cli(["plugin", "add", await fixturePlugin(home, site)])
  if (!managed) await checkUI({ home, bin, options, url: await freeAddress() })
  await assert.rejects(access(join(home, "login-marker")))
  await cli(["plugin", "login", "gggateway", "1"], sessionJSON + "\n")
  await assert.rejects(access(join(home, "login-marker")))
  const accounts = await cli(["accounts", "gggateway", "--json"])
  assert.match(accounts, /fixture@example.invalid/)
  assert.match(await cli(["provider", "refresh", "gggateway"]), new RegExp(model))
  console.log("OK  one masked JSON prompt, no interactive login, account-specific models")
  const file = join(home, "session.json")
  await writeFile(file, sessionJSON)
  await cli(["accounts", "import", "gggateway", file, "--yes"])
  await assert.rejects(access(join(home, "login-marker")))
  const saved = await readFile(join(home, "data", "plugin-auth.json"), "utf8")
  assert.doesNotMatch(saved, /SAPISID|fixture-only|sessionJSON/)
  assert.equal(Object.values(JSON.parse(saved)).filter(account => account.studioVersion === (managed ? 2 : 1)).length, 1)
  console.log("OK  native file import, no interactive login")

  if (!managed) {
    await cli(["plugin", "login", "gggateway", "2"])
    assert.equal(await readFile(join(home, "login-marker"), "utf8"), "opened")
  }
  assert.ok((await cli(["provider", "refresh", "gggateway"])).includes(model))
  const checks = await cli(["provider", "test", "gggateway"])
  assert.match(checks, /✓\s+chat/)
  console.log("OK  Magpie chat probe")

  const proc = spawn(bin, ["serve"], { ...options, stdio: ["ignore", "pipe", "pipe"] })
  const closed = once(proc, "close")
  let log = ""
  proc.stdout.on("data", chunk => { log += chunk })
  proc.stderr.on("data", chunk => { log += chunk })
  try {
    for (let i = 0; i < 100; i++) {
      const response = await fetch(base + "/v1/models", { signal: AbortSignal.timeout(1000) }).catch(() => null)
      const list = response?.ok && (await response.json()).data
      if (list && list.some(row => row.id === model)) break
      if (i === 99 || proc.exitCode !== null) throw new Error("Magpie did not list " + model + "\n" + log)
      await delay(100)
    }
    const messages = [{ role: "user", content: "你好" }]
    const contents = [{ role: "user", parts: [{ text: "你好" }] }]
    for (const [path, body, expected] of [
      ["/v1/chat/completions", { model, messages }, /"total_tokens":15/],
      ["/v1/chat/completions", { model, messages, stream: true }, /data: \[DONE\]/],
      ["/v1/responses", { model, input: "你好", reasoning: { effort: "xhigh" } }, /"status":"completed"/],
      ["/v1/messages", { model, messages, max_tokens: 512 }, /"stop_reason":"end_turn"/],
      ["/v1beta/models/" + model + ":generateContent", { contents }, /"finishReason":"STOP"/],
      ["/v1beta/models/" + model + ":streamGenerateContent?alt=sse", { contents }, /data: /],
    ]) {
      const response = await fetch(base + path, {
        method: "POST", headers: { "content-type": "application/json", authorization: "Bearer magpie" },
        body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
      })
      const text = await response.text()
      assert.equal(response.status, 200, text)
      assert.ok(text.includes(reply) || (text.includes("你好") && text.includes("，收到")), text)
      assert.match(text, expected)
      console.log("OK ", path, body.stream ? "(stream)" : "")
    }
    await checkToolTurns(base, site)
  } finally {
    proc.kill()
    await closed
  }
}

async function checkToolTurns(base, site) {
  const messages = [{ role: "user", content: "TEST_ROUND" }]
  const tools = [{ type: "function", function: {
    name: "test_lookup", description: "Look up a test value", parameters: { type: "object", properties: {} },
  } }]
  const chat = async () => {
    const response = await fetch(base + "/v1/chat/completions", {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer magpie" },
      body: JSON.stringify({ model, messages, tools }), signal: AbortSignal.timeout(15000),
    })
    const data = await response.json()
    assert.equal(response.status, 200, JSON.stringify(data))
    return data.choices[0].message
  }
  site.settings.reply = JSON.stringify({ gg_tool_calls: [{ name: "test_lookup", arguments: {} }] })
  const assistant = await chat()
  const call = assistant.tool_calls[0]
  assert.equal(call.function.name, "test_lookup")
  messages.push(assistant, { role: "tool", tool_call_id: call.id, content: "synthetic-result" })
  site.settings.reply = "tool round-trip OK"
  assert.equal((await chat()).content, "tool round-trip OK")
  assert.ok(site.calls.at(-1).includes("synthetic-result"))
  assert.ok(site.calls.at(-1).includes(call.id))
  console.log("OK  declarative function call and result")
}

const home = await mkdtemp(join(tmpdir(), "gggateway-test-"))
const site = managed ? await managedSite() : await makeSite()
try {
  await run(home, site)
} finally {
  await site.close()
  if (dirname(home) === resolve(tmpdir()) && basename(home).startsWith("gggateway-test-")) {
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
  }
}
