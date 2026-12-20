import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { chmod, link, lstat, mkdir, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { cancelled, StudioError } from "./errors.mjs"

// Keep the downloaded archive and the installed executable pinned independently.
// An existing file on the persistent volume must pass the same checks on restart.
const VERSION = "v0.4.1"
const BUILDS = {
  x64: {
    arch: "amd64",
    archive: "f0c3d742597a27131ede58424309aaeabc5a74c55b7c034ac3869f57289cbd81",
    executable: "2f30baea0cba046120d017bad2f9f8cdce3c1664ca96faa2d36fe1e542b71449",
  },
  arm64: {
    arch: "arm64",
    archive: "4fa3fff54298b0816008b5dce0ed175149d4868b7b2763982b32c645a3c6de3a",
    executable: "6e6183ddd5aa398123dae9e89197c4e0bd66c1af0600f553d7fc11117ef1c269",
  },
}

export function engineBuild(platform = process.platform, arch = process.arch) {
  const build = BUILDS[arch]
  if (platform !== "linux" || !build?.arch) throw new StudioError("托管模式支持 Linux amd64 和 arm64。其他平台请使用 browser 模式。", 400)
  const name = `aistudio2api-${VERSION}-linux-${build.arch}`
  const url = `https://github.com/Mag1cFall/AIStudio2API/releases/download/${VERSION}/${name}.tar.gz`
  return { ...build, name, url }
}

async function verify(path, checksum, signal) {
  const file = await lstat(path)
  if (!file.isFile() || file.size > 128 * 1024 * 1024) throw new StudioError("AIStudio2API 文件无效。")
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(path)) {
    cancelled(signal)
    hash.update(chunk)
  }
  if (hash.digest("hex") !== checksum) throw new StudioError("AIStudio2API 的 SHA-256 校验失败。请检查下载内容或移除损坏的缓存后重试。")
}

async function run(program, args, signal, message) {
  cancelled(signal)
  const code = await new Promise(resolve => {
    const child = spawn(program, args, { stdio: "ignore" })
    const stop = () => child.kill()
    signal?.addEventListener("abort", stop, { once: true })
    child.once("error", () => resolve(-1))
    child.once("close", code => {
      signal?.removeEventListener("abort", stop)
      resolve(code)
    })
  })
  cancelled(signal)
  if (code !== 0) throw new StudioError(message, 503)
}

export async function installEngine(home, signal, localArchive) {
  const build = engineBuild()
  const bin = join(home, "bin")
  const target = join(bin, build.name)
  await mkdir(bin, { recursive: true, mode: 0o700 })
  try {
    await verify(target, build.executable, signal)
    return target
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }

  const stage = await mkdtemp(join(bin, ".install-"))
  try {
    const archive = localArchive || join(stage, "release.tar.gz")
    if (!localArchive) {
      await run("/usr/bin/curl", [
        "-q", "-fsSL", "--proto", "=https", "--proto-redir", "=https", "--connect-timeout", "10",
        "--max-time", "40", "--max-filesize", "30000000", "-o", archive, build.url,
      ], signal, "AIStudio2API 下载失败。请检查容器到 GitHub Releases 的网络，或按 Docker 文档预装后端。")
    }
    await verify(archive, build.archive, signal)
    await run("/usr/bin/tar", ["-xzf", archive, "-C", stage, "--strip-components=1", build.name + "/aistudio2api"],
      signal, "AIStudio2API 解压失败。请检查 tar、gzip 和可用空间。")
    const binary = join(stage, "aistudio2api")
    await verify(binary, build.executable, signal)
    await chmod(binary, 0o700)
    // Publish without replacing the executable of a concurrent winner.
    // Overwriting it would invalidate /proc/<pid>/exe while it is running.
    try {
      await link(binary, target)
    } catch (error) {
      if (error.code !== "EEXIST") throw error
      await verify(target, build.executable, signal)
    }
    return target
  } finally {
    await rm(stage, { recursive: true, force: true }).catch(() => {})
  }
}
