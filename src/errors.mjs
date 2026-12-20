export class StudioError extends Error {
  constructor(message, status = 502) {
    super(message)
    this.name = "StudioError"
    this.status = status
    if (status === 401) this.signIn = "expired"
  }
}

export function safeError(error, fallback = "AI Studio 操作失败，请检查网络、登录状态和数据目录权限。") {
  if (error instanceof StudioError) return error
  if (error?.name === "TimeoutError") return new StudioError("等待 AI Studio 超时，请检查网络与登录状态。", 504)
  if (error?.name === "AbortError") return new StudioError("操作已取消。", 499)
  return new StudioError(fallback)
}

export function deadline(signal, ms) {
  const timeout = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

export function cancelled(signal) {
  if (signal?.aborted) throw signal.reason
}

export function expired() {
  return new StudioError("Google 登录未完成或已过期，请在 Magpie 重新登录 AI Studio，或导入最新的账号 JSON。", 401)
}
