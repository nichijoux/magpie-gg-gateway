import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import test from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { browserBinary, startBrowser } from "../src/browser.mjs"
import { parseAccounts } from "../src/import.mjs"
import { createPool } from "../src/pool.mjs"
import { accountSession } from "../src/session.mjs"
import { createProfiles } from "../src/profiles.mjs"
import { makeSite, MODEL } from "./site.mjs"

const options = { timeout: 30000 }
try { browserBinary() } catch { options.skip = "Install chromium-headless-shell or a desktop Chromium browser" }
const cookies = value => parseAccounts(JSON.stringify({ SAPISID: value }))[0].cookies
const signal = () => AbortSignal.timeout(15000)

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), "gg-account-test-"))
  t.after(() => rm(path, { recursive: true, force: true, maxRetries: 4 }))
  return path
}

test("session persistence authenticates account ownership and rejects corruption, expiry and unrelated cookies", async t => {
  const path = await directory(t)
  const root = join(path, "profiles")
  for (const id of ["alpha", "beta"]) await mkdir(join(root, id), { recursive: true })
  const a = accountSession(root, "alpha")
  const b = accountSession(root, "beta")
  const rows = [
    { name: "SAPISID", value: "test-only-value", domain: ".google.com", secure: true, expires: Date.now() / 1000 + 600 },
    { name: "not_google", value: "other", domain: "other.invalid" },
    { name: "partitioned", value: "other", domain: ".google.com", partitionKey: {} },
  ]
  await Promise.all([a.save(rows, true), b.save(rows, true)])
  const file = join(root, "alpha", "session.bin")
  const blob = await readFile(file)
  assert.ok(!blob.includes("test-only-value") && !blob.includes("SAPISID"))
  assert.deepEqual((await a.load()).map(c => c.name), ["SAPISID"])
  assert.deepEqual((await b.load()).map(c => c.value), ["test-only-value"])
  if (process.platform !== "win32") {
    for (const f of [file, join(path, "session.key")]) assert.equal((await stat(f)).mode & 0o077, 0)
  }
  await writeFile(join(root, "beta", "session.bin"), blob)
  await assert.rejects(b.load(), { status: 401 })
  blob[blob.length - 1] ^= 1
  await writeFile(file, blob)
  await assert.rejects(a.load(), { status: 401 })
  await assert.rejects(a.save([{ ...rows[0], expires: 2 }], false), { status: 401 })
})

async function poolFixture(t, seconds) {
  const path = await directory(t)
  const browsers = []
  const pool = createPool({ browserIdleSeconds: seconds }, async opts => {
    const browser = await startBrowser(opts)
    browsers.push(browser)
    return browser
  })
  t.after(() => pool.close())
  const root = join(path, "accounts")
  await mkdir(join(root, "a"), { recursive: true })
  await mkdir(join(root, "b"), { recursive: true })
  return { pool, browsers, a: accountSession(root, "a"), b: accountSession(root, "b") }
}

const cookieValue = async tab => (await tab.cookies()).find(c => c.name === "SAPISID")?.value
test("concurrent accounts share one process, never a cookie jar, page or cancellation", options, async t => {
  const { pool, browsers, a, b } = await poolFixture(t, 60)
  const gate = Promise.withResolvers()
  const ctl = new AbortController()
  const first = pool.visit(a, cookies("one"), ctl.signal, async tab => {
    assert.equal(await cookieValue(tab), "one")
    gate.resolve()
    await delay(5000, null, { signal: ctl.signal })
  })
  const cancelled = assert.rejects(first, { name: "AbortError" })
  const second = pool.visit(b, cookies("two"), signal(), async tab => {
    await Promise.race([gate.promise, first])
    assert.equal(await cookieValue(tab), "two")
    await assert.rejects(pool.visit(a, null, signal(), cookieValue), { status: 503 })
    ctl.abort()
    await cancelled
    assert.equal(await cookieValue(tab), "two")
    await tab.evaluate(() => { window.sentinel = "previous request" })
  })
  await second
  await pool.visit(b, null, signal(), async tab => {
    assert.equal(await cookieValue(tab), "two")
    assert.equal(await tab.evaluate(() => Boolean(window.sentinel)), false)
  })
  assert.equal(browsers.length, 1)
  assert.equal(browsers[0].closed, false)
})

test("idle expiry never closes an active tab, then restores the account in a new process", options, async t => {
  const { pool, browsers, a } = await poolFixture(t, 1)
  assert.equal(await pool.visit(a, cookies("reload"), signal(), cookieValue), "reload")
  await pool.visit(a, null, signal(), async tab => {
    await delay(1200)
    assert.equal(await cookieValue(tab), "reload")
  })
  assert.equal(browsers.length, 1)
  await Promise.race([browsers[0].exited, delay(4200, null, { ref: false })])
  assert.equal(browsers[0].closed, true)
  assert.equal(await pool.visit(a, null, signal(), cookieValue), "reload")
  assert.equal(browsers.length, 2)
})

test("browser loss does not repeat an operation and a subsequent request can restart", options, async t => {
  const { pool, browsers, a } = await poolFixture(t, 60)
  await pool.visit(a, cookies("restart"), signal(), cookieValue)
  let submissions = 0
  await assert.rejects(pool.visit(a, null, signal(), async tab => {
    submissions++
    await browsers[0].close()
    await cookieValue(tab)
  }), { status: 503 })
  assert.equal(submissions, 1)
  assert.equal(await pool.visit(a, null, signal(), cookieValue), "restart")
  assert.equal(browsers.length, 2)
})

test("the provider keeps a warm browser through import, refresh and two generations, then restores after shutdown", options, async t => {
  const path = await directory(t)
  let launches = 0
  const site = await makeSite({}, { start: async opts => {
    launches++
    return startBrowser(opts)
  } })
  t.after(() => site.close())
  const profiles = createProfiles(path, site.studio)
  const accepted = await profiles.connect({ cookies: cookies("account") })
  assert.equal(accepted.type, "success", accepted.error)
  const auth = { ...accepted, type: "oauth" }
  await profiles.catalog(auth, { refresh: true })
  await profiles.generate(auth, MODEL, "first", () => {}, signal())
  await profiles.generate(auth, MODEL, "second", () => {}, signal())
  assert.equal(launches, 1)
  await site.studio.close()
  await profiles.catalog(auth, { local: true })
  assert.equal(launches, 1)
  await profiles.generate(auth, MODEL, "third", () => {}, signal())
  assert.equal(launches, 2)
  assert.deepEqual(site.calls, ["first", "second", "third"])
})

test("bulk import retains at most four idle partitions, restoring evicted accounts", options, async t => {
  const path = await directory(t)
  const accounts = join(path, "profiles")
  let created = 0, disposed = 0
  const pool = createPool({}, async opts => {
    const browser = await startBrowser(opts)
    return {
      ...browser,
      get closed() { return browser.closed },
      async context() { created++; return browser.context() },
      async dispose(id) { disposed++; return browser.dispose(id) },
    }
  })
  t.after(() => pool.close())
  for (let n = 0; n < 5; n++) {
    await mkdir(join(accounts, String(n)), { recursive: true })
    const account = accountSession(accounts, String(n))
    assert.equal(await pool.visit(account, cookies("slot-" + n), signal(), cookieValue), "slot-" + n)
  }
  assert.equal(created, 5)
  assert.equal(disposed, 1)
  assert.equal(await pool.visit(accountSession(accounts, "4"), null, signal(), cookieValue), "slot-4")
  assert.equal(created, 5)
  assert.equal(await pool.visit(accountSession(accounts, "0"), null, signal(), cookieValue), "slot-0")
  assert.equal(created, 6)
  assert.equal(disposed, 2)
})

test("zero idle timeout closes immediately, and a failed startup can be retried", options, async t => {
  const path = await directory(t)
  const root = join(path, "profiles")
  await mkdir(join(root, "a"), { recursive: true })
  const session = accountSession(root, "a")
  let attempts = 0, latest
  const pool = createPool({ browserIdleSeconds: 0 }, async opts => {
    if (++attempts === 1) throw new Error("test startup failure")
    latest = await startBrowser(opts)
    return latest
  })
  t.after(() => pool.close())
  await assert.rejects(pool.visit(session, cookies("retry"), signal(), cookieValue), /startup failure/)
  assert.equal(await pool.visit(session, cookies("retry"), signal(), cookieValue), "retry")
  assert.equal(latest.closed, true)
  assert.equal(await pool.visit(session, null, signal(), cookieValue), "retry")
  assert.equal(latest.closed, true)
  assert.equal(attempts, 3)
})
