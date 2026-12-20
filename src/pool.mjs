import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { browserBinary, startBrowser } from "./browser.mjs"
import { cancelled, StudioError } from "./errors.mjs"

// One pool per plugin host. Each account has a separate storage partition.
// Only the process and recent partitions stay warm, never a conversation tab.
export function createPool({ browserPath, browserIdleSeconds = 120 } = {}, start = startBrowser) {
  if (!Number.isInteger(browserIdleSeconds) || browserIdleSeconds < 0 || browserIdleSeconds > 3600) {
    throw new StudioError("browserIdleSeconds 必须是 0 到 3600 的整数。", 400)
  }
  let current
  const idle = browserIdleSeconds * 1000

  async function launch(slot) {
    const binary = browserBinary(browserPath)
    const directory = await mkdtemp(join(tmpdir(), "gggateway-browser-"))
    const cleanup = () => rm(directory, { recursive: true, force: true, maxRetries: 4 }).catch(() => {})
    try {
      const browser = await start({ binary, directory })
      slot.browser = browser
      slot.cleanup = browser.exited.then(() => {
        slot.exited = true
        retire(slot)
        return cleanup()
      })
      return browser
    } catch (error) {
      await cleanup()
      retire(slot)
      throw error
    }
  }

  function retire(slot) {
    if (current === slot) current = undefined
    clearTimeout(slot.timer)
    slot.contexts.clear()
  }

  async function close(slot = current) {
    if (!slot) return
    retire(slot)
    const browser = await slot.ready.catch(() => null)
    if (browser) {
      await browser.close()
      // Browser.close is bounded even on a stuck child. Never wait forever
      // for that child's exit notification or remove its live directory.
      if (slot.exited) await slot.cleanup
    }
  }

  async function drop(slot, key) {
    const context = slot.contexts.get(key)
    if (!context) return
    slot.contexts.delete(key)
    // Detached contexts are also disposed by Chromium on pipe disconnect.
    await slot.browser.dispose(context).catch(() => { slot.dirty = true })
  }

  async function release(slot, key, failed) {
    if (failed) await drop(slot, key)
    slot.busy.delete(key)
    if (slot !== current) return
    const unused = [...slot.contexts.keys()].filter(k => !slot.busy.has(k))
    // Bound the memory cost of bulk imports, even on a continuously busy host.
    for (const id of unused.slice(0, -4)) {
      if (!slot.busy.has(id)) await drop(slot, id)
    }
    if (slot.busy.size || slot !== current) return
    clearTimeout(slot.timer)
    if (!idle || slot.dirty || !slot.contexts.size) await close(slot)
    else {
      slot.timer = setTimeout(() => { void close(slot) }, idle)
      slot.timer.unref?.()
    }
  }

  async function visit(session, cookies, signal, operation) {
    cancelled(signal)
    if (current?.browser?.closed) await close(current)
    if (!current) {
      current = { contexts: new Map(), busy: new Set() }
      current.ready = launch(current)
    }
    const slot = current
    const key = session.id
    if (slot.busy.has(key)) throw new StudioError("这个账号正在使用中，请稍后重试。", 503)
    clearTimeout(slot.timer)
    slot.busy.add(key)
    let tab, success = false
    try {
      const browser = await slot.ready
      cancelled(signal)
      if (cookies) await drop(slot, key)
      const existing = slot.contexts.get(key)
      const seed = existing ? null : cookies ?? await session.load()
      const context = existing ?? await browser.context()
      slot.contexts.delete(key)
      slot.contexts.set(key, context)
      cancelled(signal)
      tab = await browser.tab(context, signal)
      if (seed) await tab.seed(seed)
      cancelled(signal)
      const result = await operation(tab)
      cancelled(signal)
      await session.save(await tab.cookies(), !!cookies)
      success = true
      return result
    } catch (error) {
      cancelled(signal)
      throw error
    } finally {
      if (tab) await tab.close().catch(() => { success = false })
      await release(slot, key, !success)
    }
  }

  return {
    visit, close: () => close(),
    async forget(key) {
      const slot = current
      if (!slot || slot.busy.has(key)) return
      await drop(slot, key)
      if (!slot.contexts.size && !slot.busy.size) await close(slot)
    },
  }
}
