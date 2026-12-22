// Published API rates in USD per million tokens. A bundled snapshot keeps the
// estimate working offline. Public indexes add new models and price changes.
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const bundled = JSON.parse(readFileSync(new URL('./rates.json', import.meta.url), 'utf8'))
const litellm =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json'
const modelsDev = 'https://models.dev/api.json'
const day = 24 * 3600000
const hour = 3600000
const maxBytes = 64 * 1024 ** 2
const kinds = ['input', 'cached', 'write', 'write1h', 'output']

// One exact key per provider and model. Resellers price the same model
// differently, so a near match would be a guess.
export function rateKey(provider, model) {
  if (typeof model !== 'string' || !model) return
  if (provider === 'codex') return 'openai/' + model
  if (provider === 'claude') return 'anthropic/' + model.replace(/\[1m\]$/i, '')
  if (provider === 'opencode' && /^[^/]+\/./.test(model)) return model
}

function tier(values, scale = 1) {
  const rates = {}
  for (const kind of kinds) {
    if (values[kind] === undefined || values[kind] === null) continue
    // Removes the noise of converting per-token prices to per-million.
    const rate = Number((values[kind] * scale).toPrecision(12))
    if (typeof values[kind] !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > 1000) return
    rates[kind] = rate
  }
  // A listed price of zero means that the source has no token price.
  if (rates.input > 0 && rates.output > 0) return rates
}

function indexed(entry) {
  const read = (suffix = '') =>
    tier(
      {
        input: entry['input_cost_per_token' + suffix],
        cached: entry['cache_read_input_token_cost' + suffix],
        write: entry['cache_creation_input_token_cost' + suffix],
        write1h: entry['cache_creation_input_token_cost_above_1hr' + suffix],
        output: entry['output_cost_per_token' + suffix]
      },
      1e6
    )
  const rate = read()
  if (!rate) return
  const above = Object.keys(entry)
    .map((key) => /^input_cost_per_token_above_(\d+)k_tokens$/.exec(key)?.[1])
    .find(Boolean)
  const long = above && read('_above_' + above + 'k_tokens')
  if (long) rate.long = { above: above * 1000, ...long }
  const priority = read('_priority')
  if (priority) rate.priority = priority
  return rate
}

export function fromLiteLLM(data) {
  const models = {}
  for (const [id, entry] of Object.entries(data ?? {})) {
    const provider = entry?.litellm_provider
    if (!['openai', 'anthropic'].includes(provider) || !['chat', 'responses'].includes(entry.mode))
      continue
    const rate = indexed(entry)
    if (rate) models[provider + '/' + id] = rate
  }
  return models
}

export function fromModelsDev(data, wanted) {
  const models = {}
  for (const key of wanted) {
    const slash = key.indexOf('/')
    const provider = data?.[key.slice(0, slash)]
    const id = key.slice(slash + 1)
    if (!provider?.models || !Object.hasOwn(provider.models, id)) continue
    const cost = provider.models[id].cost
    const read = (values) =>
      tier({
        input: values?.input,
        cached: values?.cache_read,
        write: values?.cache_write,
        output: values?.output
      })
    const rate = read(cost)
    if (!rate) continue
    const extended =
      Array.isArray(cost.tiers) && cost.tiers.find((x) => x?.tier?.type === 'context' && x.tier.size > 0)
    const long = extended && read(extended)
    if (long) rate.long = { above: extended.tier.size, ...long }
    models[key] = rate
  }
  return models
}

async function download(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(20000), redirect: 'error' })
  if (!response.ok) throw Error('Rates unavailable (' + response.status + ')')
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > maxBytes) throw Error('Rates file too large')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

// Recheck our own file too. A damaged cache falls back to the bundled rates.
function cached(value) {
  const models = {}
  for (const [key, entry] of Object.entries(value?.models ?? {})) {
    const rate = entry && tier(entry)
    if (!rate) continue
    const long = entry.long?.above > 0 && tier(entry.long)
    if (long) rate.long = { above: entry.long.above, ...long }
    const priority = entry.priority && tier(entry.priority)
    if (priority) rate.priority = priority
    models[key] = { ...rate, asOf: String(entry.asOf).slice(0, 10), source: String(entry.source) }
  }
  return models
}

// `read` is null when nothing may use the network.
export function rateBook({ home, read = download, now = Date.now }) {
  const folder = path.join(home, '.local/state/storybench-next')
  const file = path.join(folder, 'rates.json')
  let state, pending
  function load() {
    if (state) return state
    state = { models: {}, checked: 0, attempted: 0 }
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'))
      state.models = cached(saved)
      for (const key of ['checked', 'attempted'])
        // A clock set back must not postpone the next check indefinitely.
        if (Number.isFinite(saved[key]) && saved[key] <= now()) state[key] = saved[key]
    } catch {
      // First use, or a damaged cache.
    }
    return state
  }
  function save() {
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    const temp = file + '.' + randomUUID()
    try {
      writeFileSync(temp, JSON.stringify(state) + '\n', { mode: 0o600, flag: 'wx' })
      renameSync(temp, file)
    } finally {
      rmSync(temp, { force: true })
    }
  }
  function lookup(key) {
    if (!key) return
    const own = Object.hasOwn(bundled.models, key) ? bundled.models[key] : undefined
    const base = own && { ...own, asOf: bundled.asOf, source: 'bundled' }
    if (own?.pinned) return base
    const { models } = load()
    return (Object.hasOwn(models, key) ? models[key] : undefined) ?? base
  }
  async function update(wanted) {
    const asOf = new Date(now()).toISOString().slice(0, 10)
    const found = {}
    const collect = (models, source) => {
      for (const [key, rate] of Object.entries(models)) found[key] ??= { ...rate, asOf, source }
    }
    let reached = false
    state.attempted = now()
    try {
      collect(fromLiteLLM(await read(litellm)), 'LiteLLM')
      reached = Object.keys(found).length > 0
    } catch {
      // Offline or unreadable. The second index may still answer.
    }
    // models.dev lists fewer rates per model, so it never replaces a saved
    // LiteLLM entry during an outage.
    const missing = wanted.filter(
      (key) => !found[key] && !bundled.models[key]?.pinned && state.models[key]?.source !== 'LiteLLM'
    )
    if (missing.length) {
      try {
        const models = fromModelsDev(await read(modelsDev), missing)
        collect(models, 'models.dev')
        reached ||= Object.keys(models).length > 0
      } catch {
        // Keep the previous rates.
      }
    }
    if (reached) {
      state.models = { ...state.models, ...found }
      state.checked = now()
    }
    try {
      save()
    } catch (error) {
      console.warn('Could not save token rates:', error.message)
    }
    return reached
  }
  // `urgent` means that a run used a model without a rate.
  function refresh(wanted, urgent = false) {
    if (pending || !read) return pending
    load()
    if (now() - state.attempted < (urgent ? hour : day)) return
    pending = update([...new Set(wanted)].filter(Boolean)).finally(() => (pending = undefined))
    return pending
  }
  return {
    lookup,
    refresh,
    pending: () => pending,
    info() {
      const { checked, models } = load()
      const sources = [...new Set(Object.values(models).map((rate) => rate.source))]
      return {
        asOf: sources.length && checked ? new Date(checked).toISOString().slice(0, 10) : bundled.asOf,
        // Models missing from the indexes still use the included list.
        source: [...sources, 'the list included with Storybench'].join(', then ')
      }
    }
  }
}

// Rates in force for one request. Long context reprices the whole request.
export function applied(rate, { provider, size, at, speed }) {
  let base = rate
  const long = !!rate.long && size > rate.long.above
  if (long) base = rate.long
  let known = true
  if (speed) {
    if (speed === 'priority' && rate.priority && !long) base = rate.priority
    else known = false
  }
  const time = new Date(at)
  const { peak } = rate
  const factor =
    peak &&
    peak.days.includes(time.getUTCDay()) &&
    time.getUTCHours() >= peak.from &&
    time.getUTCHours() < peak.to
      ? peak.factor
      : 1
  const { input, output, cached = input, write = input } = base
  const write1h = base.write1h ?? (provider === 'claude' ? input * 2 : write)
  return {
    known,
    long,
    peak: factor !== 1,
    rates: {
      input: input * factor,
      cached: cached * factor,
      write: write * factor,
      write1h: write1h * factor,
      output: output * factor
    }
  }
}
