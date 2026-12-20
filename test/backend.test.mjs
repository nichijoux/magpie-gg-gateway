import test from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { GGGatewayPlugin } from "../index.mjs"
import { createBackend } from "../src/backend.mjs"
import { engineBuild, installEngine } from "../src/install.mjs"
import { localClient } from "../src/local.mjs"
import { profileRoot } from "../src/profiles.mjs"
import { createProvider } from "../src/provider.mjs"
import { STUDIO } from "../src/studio.mjs"
import { EMAIL, FULL, managedSite, OTHER } from "./managed-site.mjs"
import { COOKIE, MODEL } from "./site.mjs"

const model = "pg-" + MODEL
const messages = [{ role: "user", content: "你好" }]
const authOf = result => ({ ...result, type: "oauth" })

async function dir(t) {
  const directory = await mkdtemp(join(tmpdir(), "gg-managed-"))
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 4 }))
  return directory
}

async function fixture(t) {
  const directory = await dir(t)
  const site = await managedSite()
  t.after(() => site.close())
  const client = localClient(site.params)
  const provider = createProvider({ directory }, {}, createBackend(null, async () => client))
  async function login(source = FULL, options) {
    const result = await provider.auth.methods[0].authorize({ sessionJSON: source }, options)
    assert.equal(result.type, "success", result.error)
    return authOf(result)
  }
  async function chat(account, extra, signal) {
    const loader = await provider.auth.loader(async () => account)
    return loader.fetch(STUDIO + "/v1/chat/completions", {
      method: "POST", body: JSON.stringify({ model, messages, ...extra }), signal,
      headers: { "Authorization": "Bearer caller", "cookie": "bogus", "X-AIStudio-Account": "spoof@example.invalid" },
    })
  }
  return { ...provider, root: profileRoot(directory), site, login, chat }
}

test("managed mode validates complete scoped cookies without downloading or opening a browser", async t => {
  const directory = await dir(t)
  const { auth } = await GGGatewayPlugin({ directory }, { engine: "managed", browserPath: "/no/browser" })
  assert.equal(auth.methods.length, 1)
  const [paste] = auth.methods
  assert.equal(paste.prompts[0].type, "password")
  assert.match(paste.prompts[0].validate(COOKIE), /__Secure-1PSID/)
  assert.equal(paste.prompts[0].validate(FULL), undefined)
  for (const overrides of [{ domain: "accounts.google.com" }, { partitionKey: { site: "secret" } }, { path: "/non-root" }]) {
    const invalid = JSON.parse(FULL)
    Object.assign(invalid.cookies[1], overrides)
    assert.match(paste.prompts[0].validate(JSON.stringify(invalid)), /__Secure-1PSID/)
  }
  assert.equal((await paste.authorize({ sessionJSON: COOKIE })).type, "failed")
  assert.deepEqual(await readdir(directory), [])
  await assert.rejects(GGGatewayPlugin({}, { engine: "typo" }), /engine/)
})

test("installation pins both Linux builds and rejects an edited executable before launch", async t => {
  for (const [arch, label] of [["arm64", "arm64"], ["x64", "amd64"]]) {
    const build = engineBuild("linux", arch)
    assert.ok(build.url.endsWith("linux-" + label + ".tar.gz"))
    assert.match(build.archive, /^[a-f0-9]{64}$/)
    assert.match(build.executable, /^[a-f0-9]{64}$/)
  }
  assert.throws(() => engineBuild("linux", "arm"), /amd64/)
  if (process.platform !== "linux") return
  const home = await dir(t)
  await mkdir(join(home, "bin"))
  await writeFile(join(home, "bin", engineBuild().name), "edited")
  await assert.rejects(installEngine(home), /SHA-256/)
})

test("JSON and file sign-in use verified identity, clean tasks, filter models and isolate multi-account routing", async t => {
  const { login, auth, provider, site, root, chat } = await fixture(t)
  site.settings.slowLaunch = true
  const first = await login(JSON.stringify({ ...JSON.parse(FULL), email: "spoof@example.invalid", cdp: "not-allowed", proxy: "untrusted" }))
  assert.equal(first.studioVersion, 2)
  assert.equal(first.plan, "Pro")
  assert.equal(first.accountId, EMAIL)
  assert.deepEqual(await readdir(join(root, first.access)), ["catalog.json"])
  const cache = await readFile(join(root, first.access, "catalog.json"), "utf8")
  assert.doesNotMatch(cache + JSON.stringify(first), /fixture-only|SAPISID|sessionJSON/)
  const [failed, next] = await auth.import([COOKIE, JSON.stringify({ ...JSON.parse(FULL), authUser: 1 })])
  assert.equal(failed.type, "failed")
  assert.equal(next.type, "success", next.error)
  const second = authOf(next)
  assert.equal(second.accountId, "second@example.invalid")
  assert.equal(site.tasks.size, 0)
  assert.equal(site.settings.starts, 1)
  const requests = site.requests.filter(r => r.path.endsWith("import/cookies"))
  assert.equal(requests.length, 2)
  assert.deepEqual(Object.keys(requests[0].body.items[0]).sort(), ["auth_user", "cookies"])
  assert.equal(requests[1].body.items[0].auth_user, 1)
  const local = await provider.models({}, { auth: first, local: true })
  assert.deepEqual(Object.keys(local), [model])
  assert.equal(local[model].limit.output, 65536)
  assert.equal(local[model].limit.input, 1048576)
  site.settings.session = ""
  assert.deepEqual(Object.keys(await provider.models({}, { auth: second, refresh: true })), ["pg-" + OTHER])
  assert.equal(site.settings.logins, 2)
  assert.equal((await chat(second)).status, 404)
  assert.equal((await chat({ ...first, accountId: second.accountId })).status, 401)
  assert.equal(site.calls.length, 0)
  const response = await chat(first, { temperature: 0.3 })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).model, model)
  const last = site.requests.at(-1)
  assert.equal(last.headers["x-aistudio-account"], EMAIL)
  assert.equal(last.headers.cookie, undefined)
  assert.equal(last.headers.authorization, "Bearer " + site.params.key)
  assert.equal(last.body.model, MODEL)
  assert.equal(last.body.temperature, 0.3)
  assert.deepEqual(last.body.messages, messages)
  site.accounts.get(EMAIL).callable_models = []
  await assert.rejects(provider.models({}, { auth: first, refresh: true }), /未返回/)
})

test("managed native tool and UTF-8 stream responses retain the public model, usage and terminal event", async t => {
  const { login, chat, site } = await fixture(t)
  const account = await login()
  const tools = [{ type: "function", function: { name: "test_lookup", parameters: { type: "object" } } }]
  const res = await chat(account, { messages: [{ role: "user", content: "TEST_ROUND" }], tools })
  assert.equal((await res.json()).choices[0].message.tool_calls[0].function.name, "test_lookup")
  assert.deepEqual(site.requests.at(-1).body.tools, tools)
  const stream = await chat(account, { stream: true, stream_options: { include_usage: true } })
  assert.match(stream.headers.get("content-type"), /^text\/event-stream/)
  const data = await stream.text()
  assert.ok(data.includes("你好，收到"))
  assert.ok(data.includes('"' + model + '"'))
  assert.match(data, /"total_tokens":15/)
  assert.ok(data.endsWith("data: [DONE]\n\n"))
  assert.equal(site.calls.length, 2)
})

test("no credential echoes, no chat replay, and only an expired Google login requests reauthentication", async t => {
  const { login, chat, site, auth } = await fixture(t)
  const account = await login()
  site.settings.failImport = true
  const again = await auth.methods[0].authorize({ sessionJSON: FULL }, { account })
  assert.equal(again.type, "failed")
  assert.doesNotMatch(again.error, /fixture-only/)
  assert.equal(site.requests.filter(r => r.path.endsWith("import/cookies")).at(-1).body.items[0].email, EMAIL)
  assert.equal(site.tasks.size, 0)
  for (const [code, expected] of [[429, 429], [401, 503], [403, 403]]) {
    site.settings.failure = code
    const res = await chat(account)
    assert.equal(res.status, expected)
    assert.equal(res.headers.get("X-Magpie-Sign-In"), null)
    assert.doesNotMatch(await res.text(), /fixture-only/)
  }
  site.accounts.get(EMAIL).state = "auth_required"
  const res = await chat(account)
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("X-Magpie-Sign-In"), "expired")
  assert.equal(site.calls.length, 4)
  const old = { ...account, studioVersion: 1 }
  const migration = await chat(old)
  assert.equal(migration.status, 401)
  assert.match(await migration.text(), /重新粘贴/)
})

test("cancelling a managed import clears the task and a cancelled stream closes its upstream request", async t => {
  const { login, site, chat, auth } = await fixture(t)
  const controller = new AbortController()
  const pending = auth.methods[0].authorize({ sessionJSON: FULL }, { signal: controller.signal })
  for (let i = 0; i < 50 && !site.tasks.size; i++) await delay(5)
  assert.equal(site.tasks.size, 1)
  await delay(20)
  controller.abort()
  await assert.rejects(pending, { name: "AbortError" })
  assert.equal(site.tasks.size, 0)
  const account = await login()
  site.settings.hold = true
  const closed = new Promise(resolve => { site.settings.closed = resolve })
  const res = await chat(account, { stream: true })
  const reader = res.body.getReader()
  const first = await reader.read()
  assert.match(new TextDecoder().decode(first.value), /你好/)
  await reader.cancel()
  await Promise.race([closed, delay(2000, null, { ref: false }).then(() => assert.fail("upstream was not closed"))])
})
