import test from "node:test"
import assert from "node:assert/strict"
import { eligible, magpieModels, readDirectory, readTier } from "../src/catalog.mjs"
import { StudioFrames } from "../src/frames.mjs"
import { chatFetch } from "../src/chat.mjs"
import { conversation, parseCalls } from "../src/conversation.mjs"
import { expired, StudioError } from "../src/errors.mjs"
import { STUDIO } from "../src/studio.mjs"
import { frame, MODEL, NAME, packet, row } from "./site.mjs"

const request = { model: "pg-" + MODEL, messages: [{ role: "user", content: "hello" }] }
const tools = [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }]
const toolJSON = JSON.stringify({ gg_tool_calls: [{ name: "lookup", arguments: { q: "test" } }] })
const address = STUDIO + "/v1/chat/completions"
function post(generate, body = request, signal) {
  return chatFetch({ generate }, async () => ({ accountId: "current" }), address, {
    method: "POST", body: JSON.stringify(body), signal,
  })
}
const sends = text => async (_auth, _id, _prompt, emit) => {
  emit(text)
  return { reason: "stop", usage: { total_tokens: 13 } }
}

test("live ListModels parsing, deduplication, exclusions and benefit tiers", () => {
  const limited = row("gemini-paid")
  limited[95] = true
  const video = row("gemini-video")
  video[64] = [1, 19]
  const toolsOnly = row("gemini-agent")
  toolsOnly[78] = [null, null, null, 1]
  const rows = [row(), row(), row("gemini-pro", "Pro", [3]), row("gemini-ultra", "Ultra", [4]),
    row("gemma-slot"), row("gemini-latest"), row("gemini-unsafe/../../"), limited, video, toolsOnly, null, {}]
  const items = readDirectory(packet([rows]))
  const names = tier => eligible(items, readTier(packet(tier))).map(item => item.id)
  assert.deepEqual(names([3]), [MODEL, "gemma-slot"])
  assert.deepEqual(names([1, 0, false]), [MODEL, "gemini-pro", "gemma-slot"])
  assert.deepEqual(names([1]), [MODEL, "gemini-pro", "gemma-slot", "gemini-paid"])
  assert.deepEqual(names([2]), [MODEL, "gemini-pro", "gemini-ultra", "gemma-slot", "gemini-paid"])
  assert.equal(readTier("[2,null,0]").plan, "Ultra Trial")
  assert.equal(readTier("[45]"), null)
  assert.throws(() => readDirectory("not-json"), StudioError)
  const entry = magpieModels(eligible(items, null))["pg-" + MODEL]
  assert.equal(entry.name, NAME)
  assert.equal(entry.limit.context, 1048576)
  assert.equal(entry.limit.output, 65536)
  assert.equal(entry.api.id, entry.id)
  assert.equal(entry.capabilities.attachment, false)
})

test("chunk decoder handles every split, skips thoughts, other generations and trailer metadata", () => {
  const first = frame('前["\\]\n', null)
  const other = frame("unwanted", 1)
  first[4] = [null, 1]
  other[4] = [null, 2]
  const raw = packet([null, [first, other, frame("hidden", null, null, true)],
    [frame("后🪶", 1, [8, 4, 16, 3, 0, 0, 0, 2, 0, 2])], [0, "ok", 12, [frame("trailer", 1)]]])
  for (const size of [1, 2, 7, 31, raw.length]) {
    const output = []
    const frames = new StudioFrames(item => output.push(item))
    for (let i = 0; i < raw.length; i += size) frames.write(raw.slice(i, i + size))
    const result = frames.end()
    assert.deepEqual(output, ['前["\\]\n', "后🪶"])
    assert.equal(result.reason, "stop")
    assert.deepEqual(result.usage, {
      prompt_tokens: 10, completion_tokens: 6, total_tokens: 16,
      prompt_tokens_details: { cached_tokens: 3 }, completion_tokens_details: { reasoning_tokens: 2 },
    })
  }
})

test("incomplete, malformed or refused upstream data never produces a false success", () => {
  const decode = text => {
    const frames = new StudioFrames(() => {})
    frames.write(text)
    return frames.end()
  }
  const good = packet([[frame("hello", 1)]])
  for (const text of [good.slice(0, -1), good + "oops", "[null]", "[[{}]]", "[[[]]]", "[]",
    packet([[frame("unfinished", null)]]), packet([[frame("", 1)]])]) {
    assert.throws(() => decode(text), { status: 502 })
  }
  for (const [code, expected] of [[8, 429], [16, 401], [7, 403], [3, 400], [14, 503]]) {
    assert.throws(() => decode(packet([[frame("partial", 1)], [code, "reason", [1, 2], 8]])), { status: expected })
  }
  assert.equal(decode(packet([[frame("short", 2)]])).reason, "length")
  assert.equal(decode(packet([[frame("", 3)]])).reason, "content_filter")
})

test("text is preserved, history and tool results keep their roles, invalid inputs are rejected", () => {
  assert.equal(conversation(request).prompt, "hello")
  const call = { id: "call-fixture", type: "function", function: { name: "lookup", arguments: "{}" } }
  const messages = [
    { role: "system", content: "system note" }, { role: "developer", content: "developer note" },
    { role: "user", content: [{ type: "text", text: "hello" }] },
    { role: "assistant", tool_calls: [call], content: null },
    { role: "tool", tool_call_id: call.id, content: "done" },
  ]
  const prompt = conversation({ ...request, messages, tools, response_format: { type: "json_object" } }).prompt
  for (const value of ["developer note", "system note", "done", "call-fixture", "lookup", "Return only valid JSON"]) {
    assert.ok(prompt.includes(value))
  }
  for (const body of [{ model: "arbitrary" }, { messages: [] }, { messages: [{ role: "other", content: "hi" }] },
    { messages: [{ role: "user", content: [{ type: "image_url" }] }] }, { tool_choice: "required" }]) {
    assert.throws(() => conversation({ ...request, ...body }), { status: 400 })
  }
})

test("only declared tools can be forwarded, with no local execution", () => {
  const task = conversation({ ...request, tools })
  assert.equal(parseCalls("plain text", task), undefined)
  assert.equal(parseCalls(toolJSON, conversation({ ...request, tools, tool_choice: "none" })), undefined)
  assert.throws(() => parseCalls("not a tool", { ...task, required: true }), StudioError)
  assert.throws(() => parseCalls(toolJSON.replace("lookup", "unknown"), task), StudioError)
  assert.throws(() => parseCalls(toolJSON.replace('{"q":"test"}', "[]"), task), StudioError)
  const [call] = parseCalls("```json\n" + toolJSON + "\n```", task)
  assert.equal(call.function.name, "lookup")
  assert.equal(call.function.arguments, '{"q":"test"}')
  assert.match(call.id, /^call_/)
})

test("ordinary replies use OpenAI structures, unrecognized endpoints never reach a browser", async () => {
  const response = await post(async (auth, id, prompt, emit) => {
    assert.equal(auth.accountId, "current")
    assert.equal(id, MODEL)
    assert.equal(prompt, "hello")
    emit("a")
    emit("b")
    return { reason: "stop", usage: { total_tokens: 7 } }
  })
  const result = await response.json()
  assert.equal(result.object, "chat.completion")
  assert.equal(result.model, request.model)
  assert.equal(result.usage.total_tokens, 7)
  assert.equal(result.choices[0].message.content, "ab")
  const tool = await (await post(sends(toolJSON), { ...request, tools })).json()
  assert.equal(tool.choices[0].finish_reason, "tool_calls")
  assert.equal(tool.choices[0].message.tool_calls[0].function.name, "lookup")
  let used = false
  for (const resource of ["https://wrong.invalid/chat/completions", STUDIO + "/v1/models"]) {
    assert.equal((await chatFetch({}, () => { used = true }, resource, { method: "POST" })).status, 404)
  }
  assert.equal((await chatFetch({}, () => { used = true }, address, { method: "POST", body: "bad" })).status, 400)
  assert.equal(used, false)
})

test("streaming returns the first token before completion, includes usage, and reports errors", async () => {
  const { promise, resolve } = Promise.withResolvers()
  const stream = { ...request, stream: true }
  const result = await post(async (_a, _b, _c, emit) => {
    emit("first")
    await promise
    emit("second")
    return { reason: "stop", usage: { total_tokens: 13 } }
  }, { ...stream, tools })
  const reader = result.body.getReader()
  const first = new TextDecoder().decode((await reader.read()).value)
  assert.match(first, /"content":"first"/)
  resolve()
  let rest = ""
  for (;;) {
    const chunk = await reader.read()
    if (chunk.done) break
    rest += new TextDecoder().decode(chunk.value)
  }
  assert.match(rest, /"content":"second"/)
  assert.match(rest, /"total_tokens":13/)
  assert.match(rest, /data: \[DONE\]/)
  const tool = await (await post(sends(toolJSON), { ...stream, tools, stream_options: { include_usage: false } })).text()
  assert.match(tool, /"finish_reason":"tool_calls"/)
  assert.doesNotMatch(tool, /gg_tool_calls|total_tokens/)
  const interrupted = await post(async (_a, _b, _c, emit) => {
    emit("partial")
    throw new Error("sensitive details")
  }, stream)
  const error = await interrupted.text()
  assert.match(error, /"error":/)
  assert.doesNotMatch(error, /sensitive details|\[DONE\]/)
})

test("before the first token errors retain HTTP status and consumer cancellation propagates", async () => {
  const stream = { ...request, stream: true }
  const unauthorized = await post(async () => { throw expired() }, stream)
  assert.equal(unauthorized.status, 401)
  assert.equal(unauthorized.headers.get("x-magpie-sign-in"), "expired")
  const limit = await post(async () => { throw new StudioError("limited", 429) }, stream)
  assert.equal(limit.status, 429)
  const { promise, resolve } = Promise.withResolvers()
  const result = await post(async (_a, _b, _c, emit, signal) => {
    emit("first")
    await new Promise(done => signal.addEventListener("abort", done, { once: true }))
    resolve(signal.aborted)
    throw signal.reason
  }, stream)
  await result.body.cancel()
  assert.equal(await promise, true)
})
