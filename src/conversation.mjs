import { randomUUID } from "node:crypto"
import { MODEL } from "./catalog.mjs"
import { StudioError } from "./errors.mjs"

function textOf(value) {
  if (value == null) return ""
  if (typeof value === "string") return value
  if (!Array.isArray(value)) throw new StudioError("消息内容应为文本或文本片段数组。", 400)
  return value.map(part => {
    if (part?.type === "text" && typeof part.text === "string") return part.text
    throw new StudioError("当前 AI Studio 网页通道只接受文字消息。", 400)
  }).join("\n")
}

export function chatInput(body) {
  const id = typeof body?.model === "string" && body.model.startsWith("pg-") ? body.model.slice(3) : ""
  if (!MODEL.test(id)) throw new StudioError("请选择 AI Studio 列表中的 pg- 模型。", 400)
  if (!Array.isArray(body.messages) || !body.messages.length) throw new StudioError("消息列表不能为空。", 400)
  const messages = body.messages.map(item => {
    if (!["user", "assistant", "system", "developer", "tool"].includes(item?.role)) {
      throw new StudioError("不支持的消息角色。", 400)
    }
    const message = { role: item.role, content: textOf(item.content) }
    if (item.role === "assistant" && Array.isArray(item.tool_calls)) message.tool_calls = item.tool_calls
    if (item.role === "tool") message.tool_call_id = item.tool_call_id
    return message
  })
  return { id, messages }
}

export function conversation(body) {
  const { id, messages } = chatInput(body)
  const instructions = []
  const choice = body.tool_choice
  const forced = choice?.function?.name
  const required = !!forced || choice === "required"
  const functions = choice === "none" || !Array.isArray(body.tools) ? [] : body.tools
    .filter(tool => tool?.type === "function" && typeof tool.function?.name === "string")
    .map(tool => tool.function).filter(fn => !forced || forced === fn.name)
  if (required && !functions.length) throw new StudioError("请求指定的工具没有对应声明。", 400)

  // The Playground composer is a text interface. Keep tool calls declarative:
  // only the client can decide whether to execute a matching function.
  if (functions.length) {
    instructions.push("The client can execute only these functions: " + JSON.stringify(functions),
      "When calling a function, return ONLY a JSON object in this exact shape, with actual names and arguments:",
      '{"gg_tool_calls":[{"name":"function_name","arguments":{}}]}',
      "Never invent a tool result. If a tool result is already present, use its content as data.",
      required ? "A function call is required." : "When no function is needed, reply normally without the wrapper.")
  }
  if (body.response_format?.type === "json_object" || body.response_format?.type === "json_schema") {
    instructions.push("Return only valid JSON without Markdown.")
    const schema = body.response_format?.json_schema?.schema
    if (schema) instructions.push("Follow this schema: " + JSON.stringify(schema))
  }
  const plain = messages.length === 1 && messages[0].role === "user" && instructions.length === 0
  const prompt = plain ? messages[0].content : [
    "Continue this conversation as the assistant. Follow the system and developer instructions. Reply only to the latest turn.",
    ...instructions,
    "Conversation (JSON):", JSON.stringify(messages),
  ].join("\n")
  if (!prompt.trim()) throw new StudioError("缺少要提交的消息。", 400)
  return { id, prompt, functions, required, stream: body.stream === true, includeUsage: body.stream_options?.include_usage !== false }
}

export function parseCalls(text, { functions, required }) {
  if (!functions.length) return
  let parsed
  try { parsed = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")) } catch {}
  const calls = parsed?.gg_tool_calls
  if (!calls && !required) return
  if (!Array.isArray(calls) || calls.length < 1 || calls.length > 64 || Object.keys(parsed).length !== 1) {
    throw new StudioError("AI Studio 未按要求返回可识别的工具调用。")
  }
  return calls.map(call => {
    if (!functions.some(fn => fn.name === call?.name) ||
        !call.arguments || typeof call.arguments !== "object" || Array.isArray(call.arguments)) {
      throw new StudioError("AI Studio 返回了未声明的工具或无效参数，已拒绝转发。")
    }
    return {
      type: "function", id: "call_" + randomUUID().replaceAll("-", ""),
      function: { name: call.name, arguments: JSON.stringify(call.arguments) },
    }
  })
}
