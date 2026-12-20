// Optional preflight for the official Magpie Linux image. No user credentials
// are required. Only a pinned release archive is accepted for offline installs.
import { resolve } from "node:path"
import { safeError } from "../src/errors.mjs"
import { engineBuild } from "../src/install.mjs"
import { backendRoot } from "../src/profiles.mjs"
import { createService } from "../src/service.mjs"

try {
  const build = engineBuild()
  const archive = process.argv[2] ? resolve(process.argv[2]) : undefined
  const signal = AbortSignal.timeout(60000)
  const service = createService(backendRoot(), archive)
  const client = await service(signal)
  await client.admin("status", { signal })
  console.log("OK  " + build.name + " 已校验，本地管理接口鉴权成功。")
} catch (error) {
  console.error(safeError(error, "自检失败，请检查压缩包路径、/config 权限和剩余空间。").message)
  process.exitCode = 1
}
