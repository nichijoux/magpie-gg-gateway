// No network calls, account directories or Google credentials required.
import { browserBinary, isShell } from "../src/browser.mjs"
import { createPool } from "../src/pool.mjs"
import { safeError } from "../src/errors.mjs"

let pool
try {
  const binary = browserBinary()
  console.log("Browser", binary, isShell(binary) ? "(headless shell)" : "(Chromium)")
  console.log("User", process.getuid?.() ?? "desktop")
  pool = createPool({ browserPath: binary, browserIdleSeconds: 0 })
  const session = { id: "probe", async save() {} }
  const signal = AbortSignal.timeout(20000)
  await pool.visit(session, [], signal, async tab => {
    await tab.navigate("data:text/html,<title>GG browser check</title>")
    for (let n = 0; n < 40; n++) {
      if (await tab.evaluate(() => document.title).catch(() => "") === "GG browser check") return
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    throw new Error("render")
  })
  console.log("OK  isolated Chromium context, private pipe and page rendering")
} catch (error) {
  console.error(safeError(error, "浏览器自检失败，请检查运行用户、共享内存和沙箱配置。").message)
  process.exitCode = 1
} finally {
  await pool?.close()
}
