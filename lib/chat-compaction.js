// Built-in compaction rules for lead chats. No settings: Claude sessions
// compact at 400k tokens on their own. Codex keeps its native token limit.
// After a long idle, the prompt cache has expired, so the next message would
// resend the entire context. Compact first when that context is large.
export const claudeCompactWindow = 400000
export const compactFloor = 150000
export const idleLimits = { claude: 50 * 60000, codex: 20 * 60000 }
// Give up on a stalled compaction and send the message in full.
export const compactTimeoutMs = 4 * 60000

export function contextTokens(value) {
  if (Number.isSafeInteger(value) && value >= 0) return value
}

// Returns the compaction to run before the next message, if any.
export function idleCompaction(provider, state, now = Date.now()) {
  const limit = idleLimits[provider]
  const tokens = contextTokens(state?.tokens)
  const idle = contextTokens(state?.idle)
  if (!limit || tokens === undefined || idle === undefined || tokens < compactFloor) return
  const elapsed = now - idle
  if (elapsed < limit) return
  return { idleMinutes: Math.floor(elapsed / 60000), before: tokens }
}
