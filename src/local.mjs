import { request } from "node:http"
import { Readable } from "node:stream"
import { cancelled, StudioError } from "./errors.mjs"

export const validEmail = email => typeof email === "string" && email.length <= 254 && /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+$/.test(email)

// Never let Magpie's proxy, auth headers, redirects or a URL in imported data
// decide where to send account data. Only the port varies.
export async function localRequest(port, path, { headers = {}, body, method, signal } = {}) {
  cancelled(signal)
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
  const options = {
    hostname: "127.0.0.1", port, path, agent: false, signal,
    method: method ?? (payload ? "POST" : "GET"),
    headers: payload ? { ...headers, "Content-Type": "application/json", "Content-Length": payload.length } : headers,
  }
  try {
    const res = await new Promise((resolve, reject) => {
      const req = request(options, resolve)
      req.once("error", reject)
      req.end(payload)
    })
    const responseHeaders = new Headers()
    if (res.headers["content-type"]) responseHeaders.set("Content-Type", res.headers["content-type"])
    for (const value of res.headers["set-cookie"] ?? []) responseHeaders.append("Set-Cookie", value)
    if (res.statusCode === 204) res.resume()
    return new Response(res.statusCode === 204 ? null : Readable.toWeb(res), {
      status: res.statusCode, headers: responseHeaders,
    })
  } catch {
    cancelled(signal)
    throw new StudioError("无法连接容器内的 AIStudio2API，请检查服务状态后重试。", 503)
  }
}

export function localClient({ port, password, key }) {
  let session
  async function login(signal) {
    const res = await localRequest(port, "/api/auth/login", {
      signal, body: { username: "magpie", password },
    })
    const cookie = res.headers.get("set-cookie")?.match(/^aistudio_admin=[a-zA-Z0-9._~+/=-]+(?=;|$)/)?.[0]
    const info = await res.json().catch(() => null)
    if (!res.ok || !cookie || !info?.enabled || !info.authenticated || info.username !== "magpie") {
      throw new StudioError("AIStudio2API 本地管理鉴权失败，请重启 Magpie 容器。", 503)
    }
    session = cookie
  }

  return {
    async admin(path, { body, method, signal } = {}) {
      if (!session) await login(signal)
      const call = () => localRequest(port, "/api/" + path, { body, method, signal, headers: { Cookie: session } })
      let res = await call()
      if (res.status === 401) {
        await res.body?.cancel()
        await login(signal)
        res = await call()
      }
      if (!res.ok) {
        await res.body?.cancel()
        throw new StudioError("AIStudio2API 管理请求失败（HTTP " + res.status + "），请检查账号和服务状态。", 503)
      }
      if (res.status === 204 || method === "DELETE") {
        await res.body?.cancel()
        return
      }
      return res.json()
    },

    api(path, email, { body, signal } = {}) {
      if (!validEmail(email)) {
        throw new StudioError("Google 账号标识无效，请重新导入。", 401)
      }
      return localRequest(port, "/v1/" + path, {
        body, signal, headers: { Authorization: "Bearer " + key, "X-AIStudio-Account": email },
      })
    },
  }
}
