import { randomUUID } from "node:crypto"
import { chatInput, conversation, parseCalls } from "./conversation.mjs"
import { cancelled, safeError, StudioError } from "./errors.mjs"
import { STUDIO } from "./studio.mjs"

function failure(error) {
  const type = ({ 401: "authentication_error", 403: "permission_error", 429: "rate_limit_error" })[error.status]
  return { error: { message: error.message, type: type ?? (error.status < 500 ? "invalid_request_error" : "api_error"), code: error.status } }
}

function errorResponse(cause) {
  const error = safeError(cause)
  return Response.json(failure(error), {
    status: error.status,
    headers: error.signIn ? { "X-Magpie-Sign-In": error.signIn } : {},
  })
}

async function complete(profiles, auth, job, emit, signal) {
  const chunks = []
  let plain = job.functions.length === 0
  let buffered = !job.stream || job.required
  const result = await profiles.generate(auth, job.id, job.prompt, text => {
    cancelled(signal)
    if (buffered) {
      chunks.push(text)
      return
    }
    if (plain) return emit({ content: text })
    // Stream normal prose even for clients that attach tools to every turn.
    // Hold JSON and fenced responses until a whole envelope can be validated.
    chunks.push(text)
    if (text.trimStart()) {
      buffered = /^[{`]/.test(text.trimStart())
      if (buffered) return
      plain = true
      emit({ content: chunks.join("") })
      chunks.length = 0
    }
  }, signal)
  cancelled(signal)
  const text = chunks.join("")
  const calls = result.reason === "stop" && !plain && parseCalls(text, job)
  const message = { role: "assistant", content: calls ? null : text }
  if (calls) {
    message.tool_calls = calls
    if (job.stream) emit({ tool_calls: calls.map((call, index) => ({ index, ...call })) })
  } else if (job.stream && text) {
    emit({ content: text })
  }
  return { message, reason: calls ? "tool_calls" : result.reason, usage: result.usage }
}

// Resolve only after the first delta, so a refusal before generation reaches
// Magpie with its actual status and the correct account can be reconnected.
function streamReply(profiles, auth, job, base, parent) {
  const encoder = new TextEncoder()
  const abort = new AbortController()
  const signal = AbortSignal.any([parent, abort.signal])
  const chunk = { ...base, object: "chat.completion.chunk" }
  return new Promise(resolve => {
    let writer
    function send(data) {
      writer.enqueue(encoder.encode("data: " + (typeof data === "string" ? data : JSON.stringify(data)) + "\n\n"))
    }
    function delta(delta, finish_reason = null) {
      if (!writer) {
        const body = new ReadableStream({
          start(controller) { writer = controller },
          cancel() { abort.abort() },
        })
        resolve(new Response(body, {
          headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" },
        }))
        delta = { role: "assistant", ...delta }
      }
      send({ ...chunk, choices: [{ index: 0, delta, finish_reason }] })
    }
    complete(profiles, auth, job, delta, signal).then(({ reason, usage }) => {
      if (abort.signal.aborted) return
      delta({}, reason)
      if (job.includeUsage && usage) send({ ...chunk, choices: [], usage })
      send("[DONE]")
      writer.close()
    }).catch(error => {
      if (!writer) return resolve(errorResponse(error))
      if (!abort.signal.aborted) {
        send(failure(safeError(error)))
        writer.close()
      }
    })
  })
}

// Keep the client-facing pg- ID and don't expose private backend diagnostics.
// Decode whole SSE lines, never whole answers, so tool deltas and usage survive.
function managedStream(body, model) {
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let pending = ""
  function line(value, controller) {
    if (!value.startsWith("data:")) return
    const raw = value.slice(5).trim()
    if (!raw) return
    let data = raw
    if (raw !== "[DONE]") {
      try {
        const chunk = JSON.parse(raw)
        if (chunk.error || !Array.isArray(chunk.choices)) throw new Error()
        data = JSON.stringify({ ...chunk, model })
      } catch {
        data = JSON.stringify(failure(new StudioError("AI Studio 的流式响应中断。")))
      }
    }
    controller.enqueue(encoder.encode("data: " + data + "\n\n"))
  }
  return body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n")
      pending = lines.pop()
      for (const value of lines) line(value, controller)
    },
    flush(controller) { line(pending + decoder.decode(), controller) },
  }))
}

async function managedReply(profiles, auth, input, signal) {
  const { id, messages } = chatInput(input)
  const response = await profiles.forward(auth, { ...input, messages, model: id }, signal)
  if (input.stream === true) {
    if (!response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
      await response.body?.cancel()
      throw new StudioError("AI Studio 未返回流式响应。")
    }
    return new Response(managedStream(response.body, input.model), {
      headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" },
    })
  }
  const data = await response.json()
  if (!Array.isArray(data?.choices) || data.error) throw new StudioError("AI Studio 对话响应无效。")
  return Response.json({ ...data, model: input.model })
}

export async function chatFetch(profiles, getAuth, resource, init) {
  try {
    const request = new Request(resource, init)
    const url = new URL(request.url)
    if (request.method !== "POST" || url.origin !== STUDIO || !/^\/(?:v1\/)?chat\/completions\/?$/.test(url.pathname)) {
      throw new StudioError("Google AI Studio 插件只处理 Chat Completions 请求。", 404)
    }
    cancelled(request.signal)
    let input
    try { input = await request.json() }
    catch { throw new StudioError("请求正文应为 JSON。", 400) }
    const auth = await getAuth()
    if (auth?.studioVersion === 2) return await managedReply(profiles, auth, input, request.signal)
    const job = conversation(input)
    const base = { id: "chatcmpl-" + randomUUID(), created: Math.floor(Date.now() / 1000), model: input.model }
    if (job.stream) return streamReply(profiles, auth, job, base, request.signal)
    const { message, reason, usage } = await complete(profiles, auth, job, null, request.signal)
    return Response.json({
      ...base, object: "chat.completion",
      choices: [{ index: 0, message, finish_reason: reason }], usage,
    })
  } catch (error) {
    return errorResponse(error)
  }
}
