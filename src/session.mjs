import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto"
import { lstat, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { expired, StudioError } from "./errors.mjs"
import { hasLogin, sessionCookies } from "./import.mjs"

const writing = new Map()
const privateFile = { flag: "wx", mode: 0o600 }

async function localKey(path, create) {
  if (create) {
    if (!writing.has(path)) {
      const creating = writeFile(path, randomBytes(32), privateFile)
        .catch(error => { if (error.code !== "EEXIST") throw error })
        .finally(() => writing.delete(path))
      writing.set(path, creating)
    }
    await writing.get(path)
  }
  if (!(await lstat(path)).isFile()) throw expired()
  const key = await readFile(path)
  if (key.length !== 32) throw expired()
  return key
}

// Only JSON imports use transient browser contexts. Keep their filtered
// session across browser restarts, bound to this account's random id.
// The key is on the same volume: protect the whole Magpie data directory.
export function accountSession(root, id) {
  const folder = join(root, id)
  const keyPath = join(root, "..", "session.key")
  const path = join(folder, "session.bin")
  const aad = Buffer.from("gggateway/session/v1/" + id)
  return {
    id,
    async load() {
      try {
        const key = await localKey(keyPath, false)
        const info = await lstat(path)
        if (!info.isFile() || info.size < 29 || info.size > 5 * 1024 * 1024) throw expired()
        const blob = await readFile(path)
        const decipher = createDecipheriv("aes-256-gcm", key, blob.subarray(0, 12))
        decipher.setAAD(aad)
        decipher.setAuthTag(blob.subarray(12, 28))
        const data = Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()])
        const cookies = JSON.parse(data.toString("utf8")).filter(c => c.expires > Date.now() / 1000)
        if (!hasLogin(cookies)) throw expired()
        return cookies
      } catch {
        throw expired()
      }
    },
    async save(rows, first) {
      const cookies = sessionCookies(rows)
      if (!cookies.length) throw expired()
      const temporary = path + "." + randomUUID()
      try {
        const key = await localKey(keyPath, first)
        const iv = randomBytes(12)
        const cipher = createCipheriv("aes-256-gcm", key, iv)
        cipher.setAAD(aad)
        const body = Buffer.concat([cipher.update(JSON.stringify(cookies)), cipher.final()])
        await writeFile(temporary, Buffer.concat([iv, cipher.getAuthTag(), body]), privateFile)
        await rename(temporary, path)
      } catch {
        await rm(temporary, { force: true }).catch(() => {})
        throw new StudioError("无法保存独立会话，请检查 Magpie 数据目录的权限和可用空间。")
      }
    },
  }
}
