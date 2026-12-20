// Exercise the native Magpie user interface in a fresh local test profile.
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import assert from "node:assert/strict"
import { openBrowser, browserBinary } from "../src/browser.mjs"
import { COOKIE } from "./site.mjs"

export async function checkUI({ home, bin, options, url, validateOnly = false }) {
  const key = randomUUID()
  const command = ["web", "--no-open", "--gateway", "--addr", new URL(url).host]
  const app = spawn(bin, command, {
    ...options, env: { ...options.env, MAGPIE_WEB_KEY: key }, stdio: "ignore",
  })
  const closed = once(app, "close")
  let tab
  try {
    const directory = join(home, validateOnly ? "ui-production" : "ui-fixture")
    await mkdir(directory)
    tab = await openBrowser({ binary: browserBinary(), directory, signal: AbortSignal.timeout(65000) })
    for (let n = 0; n < 100; n++) {
      if (await fetch(url + "/", { signal: AbortSignal.timeout(500) }).catch(() => null)) break
      if (n === 99 || app.exitCode != null) throw new Error("Magpie web failed to start")
      await delay(120)
    }
    await tab.navigate(url + "/?k=" + key + "&view=providers")
    const wait = async (fn, ...args) => {
      for (let i = 0; i < 100; i++) {
        const value = await tab.evaluate(fn, ...args)
        if (value) return value
        await delay(120)
      }
      throw new Error("Missing Magpie UI: " + String(fn) + "  " + args[0] + " / " +
        await tab.evaluate(() => document.body.innerText.slice(0, 1500)))
    }
    const click = selector => wait(s => {
      const element = [...document.querySelectorAll(s)].find(el => el.getClientRects().length && !el.disabled)
      if (element) { element.click(); return true }
    }, selector)
    await wait(() => !!document.querySelector('[data-pick*="AI Studio"]') || !!document.querySelector("#addProvider")?.offsetWidth)
    if (!await tab.evaluate(() => !!document.querySelector('[data-pick*="AI Studio"]'))) await click("#addProvider")
    await click('[data-pick*="AI Studio"]')
    // The portable Magpie host receives no DISPLAY or WAYLAND_DISPLAY. Its
    // synthetic test provider injects a simulated interactive method.
    if (!validateOnly || process.platform !== "linux") {
      await wait(() => !!document.querySelector(".plugin-ask [data-method='0']"))
      const buttons = await tab.evaluate(() => [...document.querySelectorAll(".plugin-ask [data-method]")].map(b => b.innerText))
      assert.deepEqual(buttons, ["粘贴 AI Studio 会话 JSON", "在专用浏览器窗口登录 Google AI Studio"])
      await click(".plugin-ask [data-method='0']")
    }
    const field = ".plugin-ask input[type=password]"
    await wait(s => document.querySelector(s)?.getAttribute("aria-label")?.includes("Cookie JSON"), field)
    if (validateOnly && process.env.MAGPIE_UI_CAPTURE) {
      await delay(420)
      const clip = await tab.evaluate(() => {
        const box = document.querySelector(".plugin-ask")
        box.scrollIntoView({ block: "center", behavior: "instant" })
        const { left, top, width, height } = box.getBoundingClientRect()
        return { x: left - 12, y: top - 70, width: width + 24, height: height + 82, scale: 1.5 }
      })
      const png = await tab.send("Page.captureScreenshot", { format: "png", clip })
      await writeFile(process.env.MAGPIE_UI_CAPTURE, Buffer.from(png.data, "base64"))
    }
    const paste = value => tab.evaluate((selector, value) => {
      const input = document.querySelector(selector)
      input.focus()
      input.value = value
      input.dispatchEvent(new Event("input", { bubbles: true }))
    }, field, value)
    if (validateOnly) {
      await paste("invalid-json")
      await click(".plugin-ask button[type=submit]")
      await wait(() => document.querySelector(".plugin-ask")?.innerText.includes("无法解析 JSON"))
      assert.equal(await tab.evaluate(() => document.querySelectorAll(".plugin-ask input[type=password]").length), 1)
      console.log("OK  production plugin, JSON validation stays in Magpie")
      return
    }
    const session = JSON.parse(COOKIE)
    // A realistic multi-line export, large enough to detect input truncation.
    session.cookies.unshift(...Array.from({ length: 35 }, (_, index) => ({
      name: "TEST_" + index, domain: ".google.com", value: "a".repeat(400), secure: true,
    })))
    await paste(JSON.stringify(session, null, 2))
    await click(".plugin-ask button[type=submit]")
    await wait(() => document.body.innerText.includes("fixture@example.invalid"))
    console.log("OK  Magpie UI, both methods, masked JSON input and account save")
  } finally {
    await tab?.close()
    app.kill()
    await closed
  }
}
