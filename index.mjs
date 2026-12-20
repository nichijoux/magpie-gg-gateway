import { existsSync } from "node:fs"
import { createBackend } from "./src/backend.mjs"
import { backendRoot } from "./src/profiles.mjs"
import { createStudio } from "./src/studio.mjs"
import { createProvider } from "./src/provider.mjs"

export const GGGatewayPlugin = async (input, options) => {
  const engine = options?.engine ?? process.env.GGGATEWAY_ENGINE ?? "auto"
  if (!["auto", "managed", "browser"].includes(engine)) throw new Error("engine 应为 auto、managed 或 browser。")
  const server = process.platform === "linux" &&
    (existsSync("/.dockerenv") || (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY))
  const managed = engine === "managed" || (engine === "auto" && server)
  const studio = createStudio({
    browserPath: options?.browserPath,
    browserIdleSeconds: options?.browserIdleSeconds,
  })
  const backend = managed ? createBackend(backendRoot(input?.directory)) : undefined
  return createProvider(input, studio, backend)
}
