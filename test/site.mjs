import http from "node:http"
import { once } from "node:events"
import { createStudio } from "../src/studio.mjs"

export const MODEL = "gemini-3.8-flash"
export const NAME = "Gemini 3.8 Flash"
export const COOKIE = JSON.stringify({ cookies: [{ name: "SAPISID", domain: ".google.com", value: "fixture-only" }] })

export function row(id = MODEL, name = NAME, modes = []) {
  const data = ["models/" + id, null, "001", name, "A fixture", 1048576, 65536, ["generateContent"]]
  data[64] = [1, 52]
  data[82] = modes
  return data
}

export function frame(text, finish, usage, thought = false) {
  const part = [null, text]
  if (thought) part[12] = 1
  const content = [[part], "model"]
  return [[[content, finish]], null, usage]
}

export const packet = data => ")]}'\n" + JSON.stringify(data)
const path = "/$rpc/google.internal.alkali.applications.makersuite.v1.MakerSuiteService/"

export async function makeSite(options = {}, adapters = {}) {
  const calls = []
  const pages = []
  const settings = { tier: [0], models: [row(), row("gemini-4-neon", "Neon", [3])], delay: 100 }
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost")
    const json = body => {
      res.setHeader("content-type", "application/json")
      res.end(packet(body))
    }
    if (url.pathname.endsWith("/prompts/new_chat")) {
      pages.push(url)
      const selected = settings.mismatch ? NAME + " Lite" : NAME
      res.setHeader("content-type", "text/html;charset=UTF-8")
      res.end(`<!doctype html><title>Isolated Studio fixture</title>
        <button aria-label="Google Account: test (${settings.email ?? "fixture@example.invalid"})"></button>
        <button data-test-ms-model-selector data-model-id="${settings.mismatch ? "" : MODEL}">${selected}</button>
        ${settings.options ? '<div role="option">gemini-enabled</div><div role="option" aria-disabled="true">gemini-disabled</div>' : ""}
        <textarea aria-label="Prompt"></textarea>
        <ms-run-button><button aria-label="Run" id="run">Run</button></ms-run-button>
        <script>
          const rpc = "${path}"
          const post = (method, body) => fetch(rpc+method, {method:"POST",body}).then(r=>r.text())
          if (${!settings.omitList}) post("ListModels")
          post("GetAiStudioBenefitTier")
          document.querySelector("#run").onclick=async e=>{
            const value = document.querySelector("textarea").value
            const button = e.currentTarget
            button.innerText="Stop"
            if (${!!settings.dom}) {
              const turn = document.createElement("div")
              turn.setAttribute("data-turn-role","model")
              turn.innerHTML = "<div class='thoughts'><ms-text-chunk>hidden</ms-text-chunk></div><ms-text-chunk>visible</ms-text-chunk><button>Copy</button>"
              document.body.append(turn)
            } else await post("GenerateContent", value)
            button.innerText="Run"
          }
        </script>`)
    } else if (url.pathname.endsWith("/ListModels")) {
      if (settings.listError) { res.writeHead(settings.listError); res.end(); return }
      json([settings.models])
    } else if (url.pathname.endsWith("/GetAiStudioBenefitTier")) {
      json(settings.tier)
    } else if (url.pathname.endsWith("/GenerateContent")) {
      let body = ""
      req.setEncoding("utf8")
      for await (const data of req) body += data
      calls.push(body)
      if (settings.error) { res.writeHead(settings.error); res.end(); return }
      res.writeHead(200, { "content-type": "application/json+protobuf" })
      res.write(")]}'\n[[" + JSON.stringify(frame(settings.reply ?? "你好", null, null)) + ",")
      setTimeout(() => res.end(JSON.stringify(frame(settings.reply ? "" : "，收到", 1, [10, 4, 15, 2, 0, 0, 0, 0, 0, 1])) + "]]"), settings.delay)
    } else { res.writeHead(404); res.end() }
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const origin = "http://127.0.0.1:" + server.address().port
  const studio = createStudio(options, { origin, login: async () => {}, ...adapters })
  return {
    calls, pages, settings, origin, studio,
    async close() {
      await studio.close()
      const closed = once(server, "close")
      server.close()
      server.closeAllConnections()
      await closed
    },
  }
}
