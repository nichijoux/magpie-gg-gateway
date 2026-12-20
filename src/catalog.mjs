import { StudioError } from "./errors.mjs"

export const MODEL = /^(?:gemini|gemma)-[a-z0-9][a-z0-9._-]{0,200}$/
const NON_CHAT = new Set([19, 20, 21, 22, 26, 37, 53])
const clean = text => typeof text === "string" ? text.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 128) : ""
const limit = n => Number.isSafeInteger(n) && n > 0 ? n : 0
const list = value => Array.isArray(value) ? value : []

export function unpack(text) {
  try { return JSON.parse(text.trim().replace(/^\)\]\}'\s*/, "")) }
  catch { throw new StudioError("AI Studio 的目录响应格式已变化，请刷新模型或重新登录。") }
}

export function readTier(text) {
  const data = unpack(text)
  if (!Array.isArray(data)) return null
  const tier = data[0] ?? 0
  const level = tier === 3 ? 0 : tier
  if (![0, 1, 2].includes(level)) return null
  const trial = level > 0 && (data[2] === false || data[2] === 0)
  return { level, trial, plan: ["Free", "Pro", "Ultra"][level] + (trial ? " Trial" : "") }
}

// AI Studio ListModels is a positional array. Use only the logged-in page's
// advertised text-generation models, with their original input/output limits.
export function readDirectory(text) {
  const packet = unpack(text)
  const rows = list(packet?.[0])
  const models = []
  for (const row of rows) {
    if (!Array.isArray(row) || typeof row[0] !== "string" || !row[0].startsWith("models/")) continue
    const id = row[0].slice(7)
    if (!MODEL.test(id) || id.endsWith("-latest")) continue
    const caps = list(row[64])
    if (!list(row[7]).includes("generateContent") || !caps.includes(1) || caps.some(c => NON_CHAT.has(c))) continue
    if ([66, 68, 70, 75, 76, 89].some(i => list(row[i]).length) || row[78]?.[3] === 1) continue
    const modes = list(row[82])
    models.push({
      id, name: clean(row[3]) || id,
      input: limit(row[5]), output: limit(row[6]),
      required: modes.includes(3) ? 1 : modes.includes(4) ? 2 : 0,
      paid: row[95] === true || row[95] === 1 || id === "gemini-4-neon" || id === "gemini-4-carbon",
    })
  }
  return models
}

export function eligible(models, tier) {
  const entries = new Map()
  for (const item of models) {
    if (typeof item?.id !== "string" || !MODEL.test(item.id) || item.id.endsWith("-latest") || entries.has(item.id)) continue
    if (tier && ((item.required ?? 0) > tier.level || item.paid && (tier.trial || !tier.level))) continue
    entries.set(item.id, {
      id: item.id, name: clean(item.name) || item.id,
      input: limit(item.input), output: limit(item.output),
    })
  }
  return [...entries.values()]
}

export function magpieModels(items) {
  return Object.fromEntries(items.map(model => {
    const id = "pg-" + model.id
    return [id, {
      id, name: model.name,
      api: { id, npm: "@ai-sdk/openai-compatible" },
      limit: { input: model.input, context: model.input, output: model.output },
      capabilities: {
        toolcall: true, attachment: false, reasoning: false,
        input: { text: true, image: false }, output: { text: true },
      },
    }]
  }))
}
