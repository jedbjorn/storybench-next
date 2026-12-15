// Input includes cache reads and writes. Uncached input excludes reads, and
// cache writes and reasoning are subsets of input and output respectively.
export const tokenFields = [
  'input',
  'uncachedInput',
  'directInput',
  'cachedInput',
  'cacheWrite',
  'output',
  'reasoning',
  'total'
]

export function tokenCount(value) {
  if (Number.isSafeInteger(value) && value >= 0) return value
}

export function addTokens(...values) {
  if (values.every((value) => tokenCount(value) !== undefined))
    return tokenCount(values.reduce((sum, value) => sum + value, 0))
}

export function subtractTokens(value, previous) {
  if (tokenCount(value) !== undefined && tokenCount(previous) !== undefined)
    return tokenCount(value - previous)
}

export function usageSnapshot(tokens, { model, complete = false } = {}) {
  const counts = Object.fromEntries(
    tokenFields.filter((key) => tokenCount(tokens[key]) !== undefined).map((key) => [key, tokens[key]])
  )
  if (!Object.keys(counts).length) return
  const selected = typeof model === 'string' && model.trim().slice(0, 200)
  return { ...counts, ...(selected && { model: selected }), complete }
}

// Each entry represents a distinct invocation or request. Missing entries and
// fields keep the sum of known counts visible and mark that field partial.
export function combineUsage(snapshots) {
  const counts = {},
    partial = []
  for (const key of tokenFields) {
    let total,
      missing = false
    for (const usage of snapshots) {
      const count = tokenCount(usage?.[key])
      if (count === undefined || usage.partial?.includes(key)) missing = true
      if (count !== undefined) total = (total ?? 0) + count
    }
    if (tokenCount(total) === undefined) continue
    counts[key] = total
    if (missing) partial.push(key)
  }
  const models = Array.from(
    new Set(snapshots.flatMap((usage) => usage?.models ?? (usage?.model ? [usage.model] : [])))
  )
  const usage = usageSnapshot(counts, {
    model: models.length === 1 ? models[0] : undefined,
    complete: snapshots.every((value) => value?.complete === true)
  })
  if (usage)
    return {
      ...usage,
      ...(models.length > 1 && { models }),
      ...(partial.length && { partial })
    }
}

export function summarizeUsage(lead, workers) {
  const summary = (snapshots) => ({
    ...combineUsage(snapshots),
    reported: snapshots.filter(Boolean).length,
    invocations: snapshots.length
  })
  return { ...summary([...lead, ...workers]), lead: summary(lead), workers: summary(workers) }
}
