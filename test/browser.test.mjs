import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { browserBinary, openBrowser } from "../src/browser.mjs"
import { createProfiles } from "../src/profiles.mjs"
import { parseAccounts } from "../src/import.mjs"
import { createStudio } from "../src/studio.mjs"
import { makeSite, COOKIE, MODEL, NAME, row } from "./site.mjs"

const options = { timeout: 30000 }
try { browserBinary() } catch { options.skip = "Chrome/Edge unavailable" }

async function fixture(t, settings, adapters) {
  const site = await makeSite(settings, adapters)
  const directory = await mkdtemp(join(tmpdir(), "gg-test-browser-"))
  t.after(async () => {
    await site.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 5 })
  })
  return { ...site, directory }
}

test("browser paths from JSON are not used as executables and invalid options fail early", async () => {
  assert.throws(() => browserBinary("chrome.exe"), { name: "StudioError" })
  const input = JSON.parse(COOKIE)
  input.browserPath = "injected"
  input.origin = "https://invalid.invalid"
  const [account] = parseAccounts(JSON.stringify(input))
  assert.deepEqual(Object.keys(account).sort(), ["authUser", "cookies"])
  await assert.rejects(createStudio({ browserPath: "" }).inspect("", 0), { name: "StudioError" })
})

test("dedicated Chromium persists a synthetic cookie across restarts without a network visit", options, async t => {
  const { directory } = await fixture(t)
  const settings = { binary: browserBinary(), directory, signal: AbortSignal.timeout(20000) }
  const tab = await openBrowser(settings)
  // Both launches use only this test's newly created temp profile.
  try {
    await tab.seed(parseAccounts(COOKIE)[0].cookies)
  } finally { await tab.close() }
  const next = await openBrowser(settings)
  try {
    const { cookies } = await next.send("Network.getCookies", { urls: ["https://aistudio.google.com/"] })
    assert.ok(cookies.some(c => c.name === "SAPISID" && c.value === "fixture-only" && c.secure))
  } finally { await next.close() }
})

test("real headless browser imports, discovers by account and streams once", options, async t => {
  const { directory, settings, studio, calls, pages } = await fixture(t)
  settings.delay = 750
  const profiles = createProfiles(directory, studio)
  const login = await profiles.connect({ ...parseAccounts(COOKIE)[0], authUser: 2 })
  assert.equal(login.type, "success", login.error)
  assert.equal(login.accountId, "fixture@example.invalid")
  const auth = { ...login, type: "oauth" }
  const info = await profiles.catalog(auth, { local: true })
  assert.equal(info.plan, "Free")
  assert.deepEqual(info.models.map(model => model.id), [MODEL])
  await assert.rejects(profiles.generate(auth, "gemini-invalid", "ignored", () => {}), { status: 404 })
  assert.equal(pages.length, 1)
  const prompt = "中文 🪶\n\"quote\" </script> \\" + "\nfinal"
  const first = Promise.withResolvers()
  const parts = []
  const result = profiles.generate(auth, MODEL, prompt, text => {
    parts.push({ text, time: Date.now() })
    first.resolve()
  })
  await Promise.race([first.promise, result])
  await assert.rejects(profiles.generate(auth, MODEL, "competing", () => {}), { status: 503 })
  assert.equal((await result).reason, "stop")
  assert.deepEqual(parts.map(item => item.text), ["你好", "，收到"])
  assert.ok(parts[1].time - parts[0].time >= 300, "the first delta arrived only at the end")
  assert.deepEqual(calls, [prompt])
  assert.equal(pages.length, 2)
  assert.equal(pages[1].pathname, "/u/2/prompts/new_chat")
  assert.equal(pages[1].searchParams.get("model"), MODEL)
  assert.equal(pages[1].searchParams.get("temporary"), "true")
})

test("reauthentication, permission errors and rate limits are distinguishable", options, async t => {
  const { directory, settings, studio, calls } = await fixture(t)
  settings.listError = 401
  await assert.rejects(studio.inspect(directory, 0), { status: 401, signIn: "expired" })
  settings.listError = null
  settings.models = [row("gemini-ultra", "Ultra", [4])]
  await assert.rejects(studio.inspect(directory, 0), { status: 403 })
  settings.error = 429
  await assert.rejects(studio.generate(directory, 0, { id: MODEL }, "one try", () => {}), { status: 429 })
  assert.deepEqual(calls, ["one try"])
})

test("mismatched identity and similarly named models stop before prompt submission", options, async t => {
  const { directory, settings, studio, calls } = await fixture(t)
  const model = { id: MODEL, name: NAME }
  await assert.rejects(studio.generate(directory, 0, { ...model, email: "other@example.invalid" }, "no", () => {}), { status: 401 })
  settings.mismatch = true
  await assert.rejects(studio.generate(directory, 0, model, "no", () => {}), { status: 403 })
  assert.deepEqual(calls, [])
})

test("picker and DOM fallbacks ignore disabled options, controls and hidden text", options, async t => {
  const { directory, settings, studio } = await fixture(t)
  settings.omitList = true
  settings.options = true
  const catalog = await studio.inspect(directory, 0)
  // The selected button has an explicit ID as well as the enabled option.
  assert.deepEqual(catalog.models.map(model => model.id), [MODEL, "gemini-enabled"])
  settings.dom = true
  const output = []
  const done = await studio.generate(directory, 0, { id: MODEL }, "dom", text => output.push(text))
  assert.equal(done.reason, "stop")
  assert.deepEqual(output, ["visible"])
})

test("abort closes the isolated tab and releases its profile for another call", options, async t => {
  const { directory, settings, studio } = await fixture(t)
  settings.delay = 1000
  const abort = new AbortController()
  const send = studio.generate(directory, 0, { id: MODEL }, "cancel", () => abort.abort(), abort.signal)
  await assert.rejects(send, { name: "AbortError" })
  assert.equal((await studio.inspect(directory, 0)).models[0].id, MODEL)
})

test("successive browser sessions survive long UTF-8 writes and old pipe collection", options, async t => {
  const { studio, directory, calls } = await fixture(t)
  const info = await studio.inspect(directory, 0)
  const prompt = "我的大段文字🪶".repeat(40000)
  const parts = []
  // On Windows the old Bun stream finalizers used to close the next
  // browser's pipes. Force that timing only in this isolated test.
  let sweep
  if (process.platform === "win32" && globalThis.Bun?.gc) {
    sweep = setInterval(() => Bun.gc(true), 50)
  }
  try {
    const done = await studio.generate(directory, 0, info.models[0], prompt, text => parts.push(text))
    assert.equal(done.reason, "stop")
    assert.equal(parts.join(""), "你好，收到")
    assert.equal(calls.length, 1)
    assert.ok(calls[0] === prompt, "large prompt changed while crossing the browser pipe")
  } finally {
    clearInterval(sweep)
  }
})
