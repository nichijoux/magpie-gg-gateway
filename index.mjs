import { createStudio } from "./src/studio.mjs"
import { createProvider } from "./src/provider.mjs"

export const GGGatewayPlugin = async (input, options) =>
  createProvider(input, createStudio({
    browserPath: options?.browserPath,
    browserIdleSeconds: options?.browserIdleSeconds,
  }))
