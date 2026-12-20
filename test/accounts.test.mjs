import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GGGatewayPlugin } from "../index.mjs"
import { parseAccounts } from "../src/import.mjs"
import { profileRoot, PROFILE_ID } from "../src/profiles.mjs"
import { createProvider } from "../src/provider.mjs"
import { expired, StudioError } from "../src/errors.mjs"
import { COOKIE, MODEL } from "./site.mjs"

const now = 1700000000
const row = { name: "SAPISID", value: "fake-session" }
const single = data => parseAccounts(JSON.stringify(data), now)[0]
const authOf = success => ({ ...success, type: "oauth" })

test("Cookie JSON supports array, map, header wrapper, storageState and UTF-8 BOM", () => {
  for (const data of [[row], { cookies: [row] }, { storageState: { cookies: [row] } },
    { SAPISID: row.value }, { cookies: { SAPISID: row.value } }, { cookie: "Cookie: SAPISID=fake-session" },
    { cookies: "SAPISID=fake-session" }]) {
    const [entry] = parseAccounts("\uFEFF " + JSON.stringify(data, null, 2), now)
    assert.equal(entry.authUser, 0)
    assert.equal(entry.cookies.length, 1)
    assert.deepEqual(entry.cookies[0], {
      ...row, secure: true, httpOnly: false, domain: ".google.com", path: "/", expires: now + 604800,
    })
  }
})

test("import limits scope, keeps cookie flags, validates lifetimes and ignores unrelated fields", () => {
  const entry = single({ authUser: "2", cookies: [
    { ...row, expires: (now + 90) * 1000, sameSite: "no_restriction" },
    { name: "foo", value: "x", domain: "aistudio.google.com", httpOnly: true, sameSite: "Strict", path: "/a" },
    { ...row, domain: ".google.com.bad" },
    { ...row, domain: "foo.google.com" },
    { ...row, path: "/bad;injection" },
    { ...row, value: "discard\nthis" },
    { ...row, value: "expired", expirationDate: now - 1 },
    { name: "SID", value: "new", expirationDate: 0 },
    { name: "SID", value: "latest", expires: -1 },
    { name: "__Secure-1PAPISID", value: "ok", session: true, expires: 0 },
  ] })
  assert.equal(entry.authUser, 2)
  assert.deepEqual(entry.cookies.map(row => row.name), ["SAPISID", "foo", "SID", "__Secure-1PAPISID"])
  assert.equal(entry.cookies[0].sameSite, "None")
  assert.equal(entry.cookies[0].expires, now + 90)
  assert.equal(entry.cookies[1].url, "https://aistudio.google.com/")
  assert.equal(entry.cookies[1].domain, undefined)
  assert.equal(entry.cookies[1].path, "/a")
  assert.equal(entry.cookies[1].httpOnly, true)
  assert.equal(entry.cookies[2].value, "latest")
  assert.equal(entry.cookies[3].expires, now + 604800)
  const flat = single({ SAPISID: "only", authUser: "1", email: "a@b.invalid", password: "s", url: "https://evil.invalid", apiKey: "no" })
  assert.deepEqual(flat.cookies.map(row => row.name), ["SAPISID"])
})

test("malformed, expired and foreign sessions fail locally without echoing input", () => {
  for (const text of ["", "not-json fake-session", " ".repeat(4 * 1024 * 1024) + COOKIE]) {
    assert.throws(() => parseAccounts(text), e => e.status === 400 && !e.message.includes("fake-session"))
  }
  for (const data of [{}, null, [], { cookies: [{ ...row, expirationDate: now }] },
    { cookies: [{ ...row, domain: ".evil.invalid" }] }, { cookies: [row], authUser: -1 },
    { cookies: [row], authUser: [1] }, { cookies: [row], authUser: 100 },
    { access_token: "fake-session" }, { cookie: "Cookie: unknown=fake-session" }]) {
    const result = single(data)
    assert.ok(result.error)
    assert.ok(!result.error.includes("fake-session"))
    assert.ok(!result.cookies)
  }
  assert.throws(() => parseAccounts(JSON.stringify({ accounts: Array(101).fill({ cookies: [row] }) })), /100/)
})

test("a batch maintains order and reports separate account failures", () => {
  const data = [{ cookies: [row] }, { cookies: [] }, { cookie: "__Secure-3PAPISID=fake==", authUserIndex: 1 }]
  for (const source of [data, { accounts: data }]) {
    const batch = parseAccounts(JSON.stringify(source))
    assert.equal(batch.length, 3)
    assert.equal(batch[0].cookies[0].value, "fake-session")
    assert.ok(batch[1].error)
    assert.equal(batch[2].authUser, 1)
    assert.equal(batch[2].cookies[0].value, "fake==")
  }
})

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "gg-account-"))
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }))
  const calls = []
  const state = { models: [{ id: MODEL, name: "Fixture" }], email: "one@example.invalid", plan: "Pro" }
  const studio = {
    async login() { calls.push("visible") },
    async inspect(dir, authUser, cookies) {
      calls.push({ authUser, count: cookies?.length })
      if (state.error) throw state.error
      return state
    },
  }
  const plugin = createProvider({ directory }, studio)
  return { ...plugin, calls, state, root: profileRoot(directory) }
}

test("the entry point offers a masked prompt and only offers interactive login on desktops", async () => {
  const { config, auth, provider } = await GGGatewayPlugin()
  const settings = {}
  await config(settings)
  assert.equal(settings.provider.gggateway.name, "Google AI Studio · GG")
  assert.equal(provider.id, auth.provider)
  assert.equal(auth.maxConcurrency, 1)
  const headless = process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
  assert.equal(auth.methods.length, headless ? 1 : 2)
  const [paste, web] = auth.methods
  assert.equal(paste.type, "api")
  assert.equal(paste.keyless, true)
  assert.equal(paste.prompts.length, 1)
  assert.equal(paste.prompts[0].type, "password")
  const full = JSON.stringify({ SAPISID: "fixture", "__Secure-1PSID": "fixture",
    "__Secure-1PAPISID": "fixture", "__Secure-3PAPISID": "fixture" })
  assert.equal(paste.prompts[0].validate(full), undefined)
  assert.match(paste.prompts[0].validate("[invalid"), /JSON/)
  const bundled = JSON.stringify([JSON.parse(COOKIE), JSON.parse(COOKIE)])
  assert.match(paste.prompts[0].validate(bundled), /批量/)
  assert.equal((await paste.authorize({ sessionJSON: bundled })).type, "failed")
  if (headless) assert.equal(web, undefined)
  else assert.equal(web.type, "oauth")
  assert.deepEqual(await provider.models({ models: {} }), {})
})

test("an explicit headless shell path never advertises interactive login", async () => {
  const plugin = await GGGatewayPlugin({}, { browserPath: "/usr/bin/chromium-headless-shell" })
  assert.deepEqual(plugin.auth.methods.map(method => method.type), ["api"])
  await assert.rejects(GGGatewayPlugin({}, { browserIdleSeconds: -1 }), /browserIdleSeconds/)
})

test("paste and import never open login, credentials stay out of Magpie and the catalog", async t => {
  const { auth, calls, root, provider } = await fixture(t)
  const result = await auth.methods[0].authorize({ sessionJSON: COOKIE })
  assert.equal(result.type, "success")
  assert.match(result.access, PROFILE_ID)
  assert.equal(result.accountId, "one@example.invalid")
  assert.equal(result.plan, "Pro")
  assert.equal(result.refresh, "")
  const catalog = await readFile(join(root, result.access, "catalog.json"), "utf8")
  assert.doesNotMatch(catalog + JSON.stringify(result), /fixture-only|SAPISID|sessionJSON/)
  const items = await auth.import(["bad", COOKIE, JSON.stringify({ ...JSON.parse(COOKIE), authUser: 3 })])
  assert.deepEqual(items.map(i => i.type), ["failed", "success", "success"])
  assert.notEqual(items[1].access, items[2].access)
  assert.deepEqual(calls, [{ authUser: 0, count: 1 }, { authUser: 0, count: 1 }, { authUser: 3, count: 1 }])
  const models = await provider.models({}, { auth: authOf(result), local: true })
  assert.deepEqual(Object.keys(models), ["pg-" + MODEL])
  assert.equal(calls.length, 3)
})

test("web login, local cache and explicit refresh use the saved identity", async t => {
  const { auth, provider, state, calls } = await fixture(t)
  const step = await auth.methods[1].authorize()
  assert.deepEqual([step.opened, step.url, step.method], [true, "", "auto"])
  const saved = authOf(await step.callback())
  assert.equal(calls[0], "visible")
  state.models = [{ id: "gemini-new", name: "New" }]
  const old = await provider.models({}, { auth: saved })
  assert.ok(old["pg-" + MODEL])
  const fresh = await provider.models({}, { auth: saved, refresh: true })
  assert.deepEqual(Object.keys(fresh), ["pg-gemini-new"])
  assert.equal(calls.length, 3)
  state.email = "two@example.invalid"
  await assert.rejects(provider.models({}, { auth: saved, refresh: true }), { status: 401 })
  const result = await auth.methods[0].authorize({ sessionJSON: COOKIE }, { account: saved })
  assert.equal(result.type, "failed")
  assert.match(result.error, /不一致/)
})

test("reject unverified accounts, path traversal and invalid sessions, remove failed new profiles", async t => {
  const { auth, provider, root, state } = await fixture(t)
  for (const error of [expired(), new StudioError("测试失败", 403), new Error("fixture-only")]) {
    state.error = error
    const [result] = await auth.import([COOKIE])
    assert.equal(result.type, "failed")
    assert.doesNotMatch(result.error, /fixture-only/)
  }
  state.error = null
  state.models = []
  assert.equal((await auth.import([COOKIE]))[0].type, "failed")
  assert.deepEqual(await readdir(root), [])
  await assert.rejects(provider.models({}, { auth: { type: "oauth", studioVersion: 1, access: "../other" } }), { status: 401 })
  await assert.rejects(auth.import([COOKIE], { signal: AbortSignal.abort() }), { name: "AbortError" })
})

test("two account profiles keep distinct directories, models, and request routing", async t => {
  const directory = await mkdtemp(join(tmpdir(), "gg-account-"))
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }))
  const visits = []
  const { auth, provider } = createProvider({ directory }, {
    async inspect(_dir, index) {
      return { email: "account" + index + "@example.invalid", models: [{ id: "gemini-slot-" + index }] }
    },
    async generate(folder, index, model, prompt, emit) {
      visits.push({ folder, index, id: model.id, prompt })
      emit("reply for " + model.email)
      return { reason: "stop" }
    },
  })
  const accounts = (await auth.import([JSON.stringify({ accounts: [
    { ...JSON.parse(COOKIE), authUser: 0 }, { ...JSON.parse(COOKIE), authUser: 1 },
  ] })])).map(authOf)
  let current
  const loader = await auth.loader(async () => current)
  function send(index) {
    return loader.fetch(loader.baseURL + "/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "pg-gemini-slot-" + index, messages: [{ role: "user", content: "hello" }] }),
    })
  }
  for (const [index, record] of accounts.entries()) {
    current = record
    assert.deepEqual(Object.keys(await provider.models({}, { auth: current, local: true })), ["pg-gemini-slot-" + index])
    assert.equal((await send(1 - index)).status, 404)
    const reply = await (await send(index)).json()
    assert.equal(reply.choices[0].message.content, "reply for account" + index + "@example.invalid")
  }
  assert.deepEqual(visits.map(x => x.index), [0, 1])
  assert.notEqual(visits[0].folder, visits[1].folder)
  assert.equal(visits[0].folder, join(profileRoot(directory), accounts[0].access, "browser"))
})
