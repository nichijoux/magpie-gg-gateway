import { once } from "node:events"
import { createServer } from "node:http"
import { randomBytes } from "node:crypto"
import { MODEL, NAME } from "./site.mjs"

export const FULL = JSON.stringify({ cookies: [
  "SAPISID", "__Secure-1PSID", "__Secure-1PAPISID", "__Secure-3PAPISID",
].map(name => ({ name, value: "fixture-only", domain: ".google.com", secure: true })) })
export const EMAIL = "fixture@example.invalid"
export const OTHER = "gemini-3.1-pro-preview"

export async function managedSite() {
  const password = randomBytes(24).toString("hex")
  const key = randomBytes(24).toString("hex")
  const calls = []
  const requests = []
  const settings = { running: false, session: "", logins: 0, starts: 0, reply: "你好，收到" }
  const accounts = new Map()
  const tasks = new Map()
  const models = [
    { id: MODEL, name: NAME, input_token_limit: 1048576, output_token_limit: 65536 },
    { id: OTHER }, { id: "gemini-3.8-flash-tts" }, { id: "gemini-3.8-flash-build" },
    { id: "gemini-test", supported_generation_methods: ["embedContent"] },
  ]
  const status = () => ({ running: settings.running, state: settings.running ? "RUNNING" : "STOPPED" })
  const server = createServer(async (req, res) => {
    function send(value, code = 200) {
      res.writeHead(code, { "Content-Type": "application/json" })
      res.end(JSON.stringify(value))
    }
    let data = ""
    for await (const chunk of req) data += chunk
    const body = data && JSON.parse(data)
    const path = req.url
    requests.push({ path, method: req.method, headers: req.headers, body })
    if (path === "/api/auth/login") {
      if (body.username !== "magpie" || body.password !== password) return send({}, 401)
      settings.logins++
      settings.session = "aistudio_admin=" + randomBytes(16).toString("hex")
      res.setHeader("Set-Cookie", settings.session + "; Path=/api; HttpOnly")
      return send({ authenticated: true, enabled: true, username: "magpie" })
    }
    if (path.startsWith("/api/") && (!settings.session || req.headers.cookie !== settings.session)) return send({}, 401)
    if (path === "/api/accounts/import/cookies") {
      const item = body.items[0]
      const label = item.auth_user === 0 ? EMAIL : "second@example.invalid"
      const id = "task" + requests.length
      const rejected = settings.failImport || (item.email && item.email !== label)
      if (!rejected) accounts.set(label, {
        label, enabled: true, benefit_tier: "Pro", state: "ready", models: models.map(m => m.id),
        callable_models: [label === EMAIL ? MODEL : OTHER, ...models.slice(2).map(m => m.id)],
      })
      const result = rejected ? { state: "failed", code: "signed_out", error: "fixture-only" } : { state: "done", label }
      tasks.set(id, { id, state: result.state, items: [result] })
      return send({ task: { id, state: "running", items: [{ state: "pending" }] } }, 202)
    }
    if (path === "/api/accounts/tasks") {
      return send({ tasks: [{ id: "some-other-task", state: "failed" }, ...tasks.values()] })
    }
    if (path.startsWith("/api/accounts/tasks/") && req.method === "DELETE") {
      tasks.delete(path.split("/").at(-1))
      res.writeHead(204).end()
      return
    }
    if (path === "/api/accounts") return send({ accounts: [...accounts.values()] })
    if (path === "/api/status") return send(status())
    if (path === "/api/control/start" && req.method === "POST") {
      settings.starts++
      settings.running = true
      if (settings.slowLaunch) return send({ running: false, state: "LAUNCHING" })
      return send(status())
    }
    const account = accounts.get(req.headers["x-aistudio-account"])
    if (!account || req.headers.authorization !== "Bearer " + key) return send({}, 401)
    if (!settings.running) return send({}, 503)
    if (path === "/v1/models") return send({ object: "list", data: models })
    if (path !== "/v1/chat/completions") return send({}, 404)
    calls.push(data)
    if (settings.failure) return send({ error: { message: "fixture-only" } }, settings.failure)
    const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
    const base = { id: "chatcmpl-local", created: 1, model: body.model }
    const message = body.tools?.length && body.messages.at(-1).content === "TEST_ROUND" ?
      { role: "assistant", content: null, tool_calls: [
        { id: "call_fixture", type: "function", function: { name: "test_lookup", arguments: "{}" } },
      ] } : { role: "assistant", content: settings.reply }
    const finish_reason = message.tool_calls ? "tool_calls" : "stop"
    if (!body.stream) return send({ ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason }], usage })
    res.writeHead(200, { "Content-Type": "text/event-stream" })
    const event = delta => "data: " + JSON.stringify({ ...base, object: "chat.completion.chunk", ...delta }) + "\r\n\r\n"
    const first = Buffer.from(event({ choices: [{ index: 0, delta: message, finish_reason: null }] }))
    const split = Math.max(1, first.indexOf("你好") + 1)
    res.write(first.subarray(0, split))
    res.write(first.subarray(split))
    if (settings.hold) {
      res.on("close", () => settings.closed?.())
      return
    }
    res.write(event({ choices: [{ index: 0, delta: {}, finish_reason }] }))
    res.write(event({ choices: [], usage }))
    res.end("data: [DONE]\n\n")
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  return {
    params: { port: server.address().port, password, key }, calls, settings, tasks, accounts, requests,
    async close() {
      const done = once(server, "close")
      server.close()
      server.closeAllConnections()
      await done
    },
  }
}
