import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { codexLimits } from './chat-codex.js'

export const threshold = 90

// Keep only display and routing fields. Provider replies also contain account and billing data.
export function windows(provider, data, now = Date.now()) {
  const rows = new Map()
  function add(label, model, used, reset) {
    if (typeof model !== 'string' || !Number.isFinite(used) || used < 0 || (reset && reset <= now))
      return
    const key = label + ':' + model
    if (!rows.has(key)) rows.set(key, { label, model, used, reset: reset || null })
  }
  if (provider === 'codex') {
    const limits = data.rateLimitsByLimitId || {}
    for (const [id, limit] of Object.entries({ codex: data.rateLimits, ...limits })) {
      if (!limit) continue
      const model = (limit.limitId || id) === 'codex' ? '' : limit.limitId || id
      for (const slot of ['primary', 'secondary']) {
        const window = limit[slot]
        if (!window) continue
        const mins = window.windowDurationMins
        const label =
          mins === 10080
            ? 'Weekly'
            : mins && mins % 60 === 0
              ? mins / 60 + ' hours'
              : mins
                ? mins + ' minutes'
                : slot
        add(label, model, window.usedPercent, window.resetsAt * 1000)
      }
    }
  }
  if (provider === 'claude') {
    for (const row of data.limits || []) {
      const model = row.scope?.model
      if (row.scope?.surface || (row.scope && !model)) continue
      const name = model ? model.display_name || model.id || row.scope_key : ''
      if (
        (model && !name) ||
        (!model && !['weekly_all', 'session', 'session_all', 'five_hour'].includes(row.kind))
      )
        continue
      add(
        row.group === 'weekly' ? 'Weekly' : '5 hours',
        name,
        row.percent_precise ?? row.percent,
        Date.parse(row.resets_at)
      )
    }
    for (const [key, value] of Object.entries(data)) {
      const match = /^(five_hour|seven_day)(?:_(opus|sonnet|haiku|fable))?$/.exec(key)
      if (!match || !value) continue
      const family = match[2]
      add(
        match[1] === 'seven_day' ? 'Weekly' : '5 hours',
        family ? family[0].toUpperCase() + family.slice(1) : '',
        value.utilization_precise ?? value.utilization,
        Date.parse(value.resets_at)
      )
    }
  }
  return [...rows.values()]
}

export function quotaBlock(rows, model) {
  const words = (s) => ' ' + s.toLowerCase().replace(/[^a-z0-9]+/g, ' ') + ' '
  return rows.find(
    (row) => row.used >= threshold && (!row.model || words(model).includes(words(row.model)))
  )
}

async function readUsage(client, home, env) {
  const signal = AbortSignal.timeout(5000)
  if (client.id === 'codex')
    return codexLimits({ executable: client.executable, cwd: home, env: { ...env, PWD: home }, signal })
  if (
    env.ANTHROPIC_BASE_URL ||
    env.ANTHROPIC_API_KEY ||
    env.ANTHROPIC_AUTH_TOKEN ||
    env.CLAUDE_CODE_USE_BEDROCK ||
    env.CLAUDE_CODE_USE_VERTEX ||
    env.CLAUDE_CODE_USE_FOUNDRY
  )
    return {}
  const dir = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude')
  const token =
    env.CLAUDE_CODE_OAUTH_TOKEN ||
    JSON.parse(await readFile(path.join(dir, '.credentials.json'), { encoding: 'utf8', signal }))
      .claudeAiOauth?.accessToken
  if (!token) return {}
  const response = await fetch('https://api.anthropic.com/api/oauth/usage?skip_spend=1', {
    signal,
    redirect: 'error',
    headers: { authorization: 'Bearer ' + token, 'anthropic-beta': 'oauth-2025-04-20' }
  })
  return response.ok ? response.json() : {}
}

export function providerQuota({ home, env, read = readUsage }) {
  const cache = new Map()
  async function get(client, refresh = false) {
    if (!client?.executable || !['codex', 'claude'].includes(client.id)) return []
    const key = client.id + ':' + client.executable
    const last = cache.get(key)
    const now = Date.now()
    if (last && (last.pending || (now < last.until && (!refresh || now - last.start < 5000))))
      return last.result
    const entry = { pending: true, start: now }
    entry.result = Promise.resolve()
      .then(() => read(client, home, env))
      .then((data) => windows(client.id, data))
      .catch(() => [])
      .then((rows) => {
        entry.pending = false
        entry.until = Math.min(Date.now() + 30000, ...rows.map((row) => row.reset || Infinity))
        return rows
      })
    cache.set(key, entry)
    return entry.result
  }
  return get
}
