import { magpieModels } from "./catalog.mjs"
import { chatFetch } from "./chat.mjs"
import { cancelled, safeError } from "./errors.mjs"
import { parseAccounts } from "./import.mjs"
import { createProfiles } from "./profiles.mjs"
import { STUDIO } from "./studio.mjs"

const ID = "gggateway"

function pastedAccount(text, backend) {
  const entries = parseAccounts(text)
  if (entries.length !== 1) return { error: "输入框一次添加一个账号。批量添加请使用“从文件导入账号”。" }
  const [entry] = entries
  if (!entry.error && backend) entry.error = backend.validate(entry.cookies)
  return entry
}

async function importFiles(profiles, texts, signal) {
  const entries = []
  for (const text of texts) {
    cancelled(signal)
    try { entries.push(...parseAccounts(text)) }
    catch (error) { entries.push({ error: safeError(error).message }) }
    if (entries.length > 100) return [{ type: "failed", error: "一次最多可导入 100 个账号，请分批导入。" }]
  }
  if (!entries.length) return [{ type: "failed", error: "请选择账号 JSON 文件。" }]
  const results = []
  for (const entry of entries) {
    cancelled(signal)
    results.push(entry.error ? { type: "failed", error: entry.error } : await profiles.connect({ ...entry, signal }))
  }
  return results
}

export function createProvider(input, studio, backend) {
  const profiles = createProfiles(input?.directory, studio, backend)
  return {
    async config(config) {
      config.provider ??= {}
      config.provider[ID] ??= {
        name: "Google AI Studio · GG",
        website: STUDIO,
        api: STUDIO,
        npm: "@ai-sdk/openai-compatible",
        models: {},
      }
    },
    auth: {
      provider: ID,
      maxConcurrency: 1,
      methods: [{
        type: "api",
        keyless: true,
        label: "Paste AI Studio session JSON",
        labels: { zh: "粘贴 AI Studio 会话 JSON" },
        prompts: [{
          key: "sessionJSON",
          type: "password",
          message: "Paste one Google AI Studio account's session JSON",
          messages: { zh: "粘贴一个 Google AI Studio 账号的 Cookie JSON" },
          placeholder: '[{"name":"…","value":"…","domain":".google.com"}]',
          validate(value) {
            try { return pastedAccount(value, backend).error }
            catch (error) { return safeError(error).message }
          },
        }],
        async authorize(inputs, { account, signal } = {}) {
          let entry
          try { entry = pastedAccount(inputs?.sessionJSON, backend) }
          catch (error) { return { type: "failed", error: safeError(error).message } }
          if (entry.error) return { type: "failed", error: entry.error }
          return profiles.connect({ ...entry, previous: account, signal })
        },
      }, {
        type: "oauth",
        label: "Sign in to Google AI Studio in a dedicated browser window",
        labels: { zh: "在专用浏览器窗口登录 Google AI Studio" },
        async authorize(_inputs, { account } = {}) {
          return {
            url: "", opened: true, method: "auto",
            instructions: "在弹出的专用浏览器窗口登录 Google，完成 AI Studio 初次使用设置。看到对话框后，关闭这个专用窗口，Magpie 会读取模型。请勿关闭平常使用的浏览器。",
            async callback(_code, { signal } = {}) {
              return profiles.connect({ previous: account, signal })
            },
          }
        },
      }].filter(method => method.type !== "oauth" || (!backend && studio.canLogin !== false)),
      importFrom: "Choose your Google AI Studio session JSON (Google cookies or browser storage state).",
      importFroms: { zh: "选择自己的 Google AI Studio 会话 JSON 文件，支持 Google Cookie 列表和浏览器 storageState。" },
      async import(texts, { signal } = {}) {
        return importFiles(profiles, texts, signal)
      },
      async loader(getAuth) {
        return {
          baseURL: STUDIO,
          apiKey: backend ? "local-managed" : "local-browser",
          fetch: (resource, init) => chatFetch(profiles, getAuth, resource, init),
        }
      },
    },
    provider: {
      id: ID,
      localModels: true,
      async models(provider, { auth, signal, refresh, local } = {}) {
        if (!auth) return provider.models ?? {}
        const catalog = await profiles.catalog(auth, { signal, refresh, local })
        return magpieModels(catalog.models)
      },
    },
  }
}
