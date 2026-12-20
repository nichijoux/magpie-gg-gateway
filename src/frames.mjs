import { StudioError, expired } from "./errors.mjs"

const count = n => Number.isSafeInteger(n) && n > 0 ? n : 0

function tokens(row) {
  if (!Array.isArray(row) || ![0, 1, 2, 3, 7, 9].some(i => Number.isSafeInteger(row[i]))) return
  const prompt = count(row[0]) + count(row[7])
  const completion = count(row[1]) + count(row[9])
  return {
    prompt_tokens: prompt, completion_tokens: completion,
    total_tokens: count(row[2]) || prompt + completion,
    prompt_tokens_details: { cached_tokens: count(row[3]) },
    completion_tokens_details: { reasoning_tokens: count(row[9]) },
  }
}

export function statusError(status) {
  if (status === 401) return expired()
  if (status === 403) return new StudioError("AI Studio 拒绝了这次请求。请在登录窗口确认账号权限和地区可用性。", 403)
  if (status === 429) return new StudioError("此账号的模型额度或请求速率已达上限，请稍后再试。", 429)
  if (status === 400) return new StudioError("AI Studio 无法处理此请求，请检查模型和对话长度。", 400)
  return new StudioError("AI Studio 生成请求失败，请稍后重试。", status >= 500 && status <= 599 ? status : 502)
}

function statusTrailer(code) {
  if (code === 0) return
  throw statusError(({ 3: 400, 7: 403, 8: 429, 14: 503, 16: 401 })[code] ?? 502)
}

// Read the incremental array batches returned to the normal AI Studio tab.
// Framing is by JSON depth, so a bracket, escape or newline in text is data.
export class StudioFrames {
  #state = "start"
  #depth = 0
  #quoted = false
  #escaped = false
  #frame = ""
  #generation
  #emit
  finish
  usage
  seen = false

  constructor(emit) {
    this.#emit = emit
  }

  // The outer array contains batches of frames, null placeholders and RPC
  // trailers. A trailer's detailed metadata is never treated as model text.
  write(text) {
    for (const char of text) {
      if (this.#state === "frame" || this.#state === "trailer") {
        this.#frame += char
        if (this.#frame.length > 16 * 1024 * 1024 || this.#depth > 200) {
          throw new StudioError("AI Studio 返回的单帧过大或嵌套过深。")
        }
        if (this.#quoted) {
          if (this.#escaped) this.#escaped = false
          else if (char === "\\") this.#escaped = true
          else if (char === '"') this.#quoted = false
          continue
        }
        if (char === '"') this.#quoted = true
        if (char === "[") this.#depth++
        if (char === "]" && --this.#depth === 0) {
          let value
          try { value = JSON.parse(this.#frame) } catch { this.#bad() }
          this.#frame = ""
          if (this.#state === "trailer") {
            if (!Number.isSafeInteger(value[0])) this.#bad()
            statusTrailer(value[0])
            this.#state = "after-batch"
          } else {
            this.#accept(value)
            this.#state = "after-frame"
          }
        }
        continue
      }
      if (/\s/.test(char)) continue
      switch (this.#state) {
        case "start":
          if (char === "[") this.#state = "batch"
          else if (char === ")") this.#state = "]}'"
          else this.#bad()
          break
        case "batch":
          if (char === "[") this.#state = "item"
          else if (char === "n") this.#state = "ull"
          else this.#bad()
          break
        case "item":
        case "next-frame":
          if (char === "[") {
            this.#depth = 1
            this.#frame = "["
            this.#state = "frame"
          } else if (this.#state === "item" && /[-\d]/.test(char)) {
            this.#depth = 1
            this.#frame = "[" + char
            this.#state = "trailer"
          } else if (this.#state === "item" && char === "]") this.#state = "after-batch"
          else this.#bad()
          break
        case "after-frame":
          if (char === "]") this.#state = "after-batch"
          else if (char === ",") this.#state = "next-frame"
          else this.#bad()
          break
        case "after-batch":
          if (char === "]") this.#state = "done"
          else if (char === ",") this.#state = "batch"
          else this.#bad()
          break
        case "done":
          this.#bad()
          break
        default:
          // Remaining characters of the XSSI prefix or a null placeholder.
          if (char !== this.#state[0]) this.#bad()
          this.#state = this.#state.slice(1) || (char === "'" ? "start" : "after-batch")
      }
    }
  }

  #bad() {
    throw new StudioError("无法解析 AI Studio 生成帧。")
  }

  #accept(frame) {
    const candidate = frame?.[0]?.[0]
    const id = frame?.[4]?.[1]
    if (id != null && this.#generation != null && id !== this.#generation) return
    const parts = candidate?.[0]?.[0]
    const finish = candidate?.[1]
    if (Array.isArray(parts) || finish) this.#generation ??= id
    const usage = tokens(frame?.[2])
    if (usage) this.usage = usage
    if (Array.isArray(parts)) {
      for (const part of parts) {
        if (typeof part?.[1] !== "string" || !part[1]) continue
        if (part[12] === 1 || part[12] === true || part[0] === true || part[0] === 1) continue
        this.seen = true
        this.#emit(part[1])
      }
    }
    if (frame?.[1]?.[0] > 0 || [3, 4, 5, 7, 8, 9, 11, 14, 16].includes(finish)) this.finish = "content_filter"
    else if (finish === 1) this.finish = "stop"
    else if (finish === 2 || finish === 22) this.finish = "length"
    else if (finish > 0) throw new StudioError("AI Studio 非正常结束生成，请在网页确认响应。")
  }

  end() {
    if (this.#state !== "done" || !this.finish) {
      throw new StudioError("AI Studio 数据流不完整，不会自动重发这次请求。")
    }
    if (!this.seen && this.finish === "stop") throw new StudioError("该模型未返回文本。")
    return { reason: this.finish, usage: this.usage }
  }
}
