// A durable record of what each model call would cost at published API rates.
// It has no link to chats, so deleting one never rewrites past spending. It
// holds counts, model names and rates, never prompts, replies or reports.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { releaseDeliverables } from './library-summary.js'
import { applied, rateKey } from './rates.js'

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const kinds = ['input', 'cached', 'write', 'write1h', 'output']
const windowDays = 30
const saveEvery = 5000

export const costTables = `
  CREATE TABLE IF NOT EXISTS cost_runs (
    id TEXT PRIMARY KEY, library TEXT NOT NULL, project TEXT NOT NULL, turn TEXT, worker TEXT,
    role TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL,
    preset TEXT, version TEXT, started INTEGER NOT NULL, ended INTEGER, status TEXT NOT NULL,
    approximate INTEGER NOT NULL, unpriced INTEGER NOT NULL, usd REAL, lines TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS cost_runs_library ON cost_runs(library,started);
  CREATE INDEX IF NOT EXISTS cost_runs_turn ON cost_runs(turn);
  CREATE TABLE IF NOT EXISTS cost_outputs (
    library TEXT NOT NULL, project TEXT NOT NULL, file TEXT NOT NULL, type TEXT NOT NULL,
    staged INTEGER NOT NULL, consumed INTEGER, PRIMARY KEY(library,project,file)
  );
  CREATE TABLE IF NOT EXISTS cost_routing (
    id TEXT PRIMARY KEY, at INTEGER NOT NULL, action TEXT NOT NULL, preset TEXT NOT NULL, roles TEXT
  );
  CREATE TABLE IF NOT EXISTS cost_imports (name TEXT PRIMARY KEY, at INTEGER NOT NULL);`

const count = (value) => (Number.isSafeInteger(value) && value > 0 ? value : 0)
const priceOf = (tokens, rates) =>
  kinds.reduce((sum, kind) => sum + (tokens[kind] || 0) * rates[kind], 0) / 1e6

// Usage totals include cache reads and writes in the input.
function totals(usage, provider) {
  const cached = count(usage.cachedInput)
  const write = count(usage.cacheWrite)
  const input =
    usage.input !== undefined
      ? count(usage.input - cached - write)
      : count((usage.uncachedInput ?? 0) - write) || count(usage.directInput)
  // Claude Code uses one-hour writes on subscriptions. Assume it when the
  // duration is not reported.
  const writes = provider === 'claude' ? { write: 0, write1h: write } : { write, write1h: 0 }
  return { input, cached, ...writes, output: count(usage.output) }
}

// Turn requests, plus any tokens only the final total reported, into priced
// lines. Requests on the same terms share a line.
export function priceRun({ provider, requests = [], usage, at, imported, lookup }) {
  const lines = new Map()
  const sums = Object.fromEntries(kinds.map((kind) => [kind, 0]))
  function add(tokens, { model, at, speed, approximate, size }) {
    const key = rateKey(provider, model)
    const rate = lookup(key)
    const terms = rate && applied(rate, { provider, size, at, speed })
    const line = {
      model: model || '',
      ...(speed && { speed }),
      ...(terms?.long && { long: true }),
      ...(terms?.peak && { peak: true }),
      ...((approximate || terms?.known === false) && { approximate: true })
    }
    // Peak hours can start during a run, so rates are part of the identity.
    const id = JSON.stringify([line, terms?.rates])
    let entry = lines.get(id)
    if (!entry) {
      entry = { ...line, ...tokens, requests: 1, usd: null }
      if (terms) Object.assign(entry, { rates: terms.rates, asOf: rate.asOf, source: rate.source })
      lines.set(id, entry)
    } else {
      entry.requests++
      for (const kind of kinds) entry[kind] += tokens[kind]
    }
    if (terms) entry.usd = priceOf(entry, terms.rates)
  }
  for (const request of requests) {
    const tokens = Object.fromEntries(kinds.map((kind) => [kind, count(request[kind])]))
    for (const kind of kinds) sums[kind] += tokens[kind]
    if (!kinds.some((kind) => tokens[kind])) continue
    add(tokens, { ...request, size: tokens.input + tokens.cached + tokens.write + tokens.write1h })
  }
  if (usage) {
    const total = totals(usage, provider)
    // The two write durations are one total here, whichever way it was split.
    const extraWrite = total.write + total.write1h - sums.write - sums.write1h
    const rest = {
      input: count(total.input - sums.input),
      cached: count(total.cached - sums.cached),
      write: provider === 'claude' ? 0 : count(extraWrite),
      write1h: provider === 'claude' ? count(extraWrite) : 0,
      output: count(total.output - sums.output)
    }
    // Several models leave no way to tell whose tokens these are.
    if (kinds.some((kind) => rest[kind]))
      add(rest, { model: usage.models ? '' : usage.model, at, approximate: true, size: 0 })
  }
  return settle([...lines.values()], imported)
}

function settle(lines, imported) {
  const priced = lines.filter((line) => line.usd !== null)
  const usd = priced.length ? priced.reduce((sum, line) => sum + line.usd, 0) : null
  const guessed = priced.reduce((sum, line) => sum + (line.approximate ? line.usd : 0), 0)
  return {
    lines,
    usd,
    unpriced: lines.length - priced.length,
    // Rounding in a provider's final total should not relabel a measured run.
    approximate: !!imported || guessed > (usd ?? 0) * 0.01
  }
}

const pad = (n) => String(n).padStart(2, '0')
const dayKey = (time) => {
  const d = new Date(time)
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
}
// Calendar arithmetic at noon stays on the right day across clock changes.
const noon = (key, offset = 0) => {
  const [y, m, d] = key.split('-').map(Number)
  return new Date(y, m - 1, d + offset, 12)
}
const shift = (key, days) => dayKey(noon(key, days))
const weekOf = (key) => shift(key, -((noon(key).getDay() + 6) % 7))

const parsed = (text) => {
  try {
    return JSON.parse(text) ?? undefined
  } catch {
    // Missing or damaged.
  }
}

function consumedTime(value) {
  return value.length === 10 ? noon(value).getTime() : Date.parse(value)
}

export function costLedger({ history, root, rates }) {
  // Calls in progress, each with a way to save what is known so far.
  const active = new Map()
  // Releases staged now, as of the last sync.
  let waiting = 0
  const guard = (operation) => {
    try {
      return operation()
    } catch (error) {
      // Background work can end just after the app closes its history.
      if (error.message !== 'database is not open') console.warn('Cost record skipped:', error.message)
    }
  }
  const lookup = (key) => rates.lookup(key)

  function insert(db, row) {
    return db
      .prepare(
        `INSERT OR IGNORE INTO cost_runs(id,library,project,turn,worker,role,provider,model,effort,preset,
         version,started,ended,status,approximate,unpriced,usd,lines) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        row.id,
        row.library ?? root,
        row.project ?? '',
        row.turn ?? null,
        row.worker ?? null,
        row.role ?? 'other',
        row.provider,
        row.model || '',
        row.effort || '',
        row.preset ?? null,
        row.version ?? null,
        row.started,
        row.ended ?? null,
        row.status,
        row.approximate ? 1 : 0,
        row.unpriced ?? 0,
        row.usd ?? null,
        JSON.stringify(row.lines ?? [])
      )
  }

  // Every model call passes through here, whatever started it. The caller gets
  // the provider's own promise, so recording never delays the end of a turn.
  function measure(provider, { meter = {}, ...input }, call) {
    const id = randomUUID()
    const started = Date.now()
    const requests = new Map()
    // Keep a run's first rate, even when newer ones arrive before it ends.
    const held = new Map()
    const hold = (key) => {
      if (!held.has(key)) {
        const rate = lookup(key)
        if (!rate) return
        held.set(key, rate)
      }
      return held.get(key)
    }
    let usage,
      saved = started
    active.set(id, () => close('stopped'))
    guard(() =>
      insert(history(), {
        ...meter,
        id,
        provider,
        model: input.model,
        effort: input.effort,
        version,
        started,
        status: 'running'
      })
    )
    function save(status) {
      saved = Date.now()
      return guard(() => {
        const result = priceRun({
          provider,
          requests: requests.values(),
          usage,
          at: started,
          lookup: hold
        })
        const main = result.lines.toSorted((a, b) => (b.usd ?? 0) - (a.usd ?? 0))[0]
        history()
          .prepare(
            `UPDATE cost_runs SET ended=?,status=?,approximate=?,unpriced=?,usd=?,lines=?,
             model=CASE WHEN ?='' THEN model ELSE ? END WHERE id=?`
          )
          .run(
            status === 'running' ? null : saved,
            status,
            result.approximate ? 1 : 0,
            result.unpriced,
            result.usd,
            JSON.stringify(result.lines),
            main?.model ?? '',
            main?.model ?? '',
            id
          )
        return result
      })
    }
    const progress = () => {
      if (active.has(id) && Date.now() - saved >= saveEvery) save('running')
    }
    // Only the first ending counts. Later events cannot reopen the record.
    function close(status) {
      return active.delete(id) ? save(status) : undefined
    }
    function finish(status) {
      const result = close(status)
      if (result?.unpriced) guard(() => refresh(true))
    }
    const fail = () => finish(input.signal?.aborted ? 'stopped' : 'failed')
    try {
      const work = call({
        ...input,
        onUsage(value) {
          usage = value
          progress()
          input.onUsage?.(value)
        },
        onRequest(request) {
          requests.set(request.key, request)
          progress()
          input.onRequest?.(request)
        }
      })
      work.then(() => finish('completed'), fail)
      return work
    } catch (error) {
      fail()
      throw error
    }
  }

  // The client leading an MCP session keeps its own usage. Show the gap.
  function external(run, project, status) {
    guard(() =>
      insert(history(), {
        id: 'external:' + run.id,
        project,
        turn: run.id,
        role: 'lead',
        provider: 'external',
        preset: run.preset,
        version,
        started: run.started,
        ended: Date.now(),
        status
      })
    )
  }

  // Turns saved before this ledger existed. Only their totals are known.
  function importHistory(db) {
    if (db.prepare("SELECT 1 FROM cost_imports WHERE name='turns'").get()) return
    db.exec('BEGIN IMMEDIATE')
    try {
      const rows = db
        .prepare(
          `SELECT t.id,t.model,t.effort,t.error,c.library,c.project,c.provider,c.updated,
                  u.usage,u.started,w.workers,p.preset
           FROM turns t JOIN chats c ON c.id=t.chat LEFT JOIN turn_usage u ON u.turn=t.id
           LEFT JOIN work_reports w ON w.turn=t.id LEFT JOIN turn_presets p ON p.turn=t.id
           WHERE NOT EXISTS (SELECT 1 FROM cost_runs r WHERE r.turn=t.id)`
        )
        .all()
      for (const row of rows) {
        const started = row.started ?? row.updated
        const base = {
          library: row.library,
          project: row.project,
          turn: row.id,
          preset: row.preset,
          started
        }
        const add = (id, provider, usage, rest) => {
          const result = priceRun({ provider, usage, at: started, imported: true, lookup })
          insert(db, { ...base, ...rest, ...result, id, provider, model: usage?.model || rest.model })
        }
        // Damaged counts leave a visible gap and never hide the other runs.
        add('turn:' + row.id, row.provider, parsed(row.usage), {
          role: 'lead',
          model: row.model,
          effort: row.effort,
          status: row.error ? 'failed' : 'completed'
        })
        const workers = parsed(row.workers)
        for (const job of Array.isArray(workers) ? workers : []) {
          if (!job?.workerId || !job.provider) continue
          if (!job.usage && !(job.started ?? job.status !== 'Denied')) continue
          add('worker:' + job.workerId, job.provider, job.usage, {
            worker: job.workerId,
            role: job.role,
            model: job.model,
            effort: job.effort,
            status: String(job.status).toLowerCase()
          })
        }
      }
      db.prepare("INSERT OR IGNORE INTO cost_imports(name,at) VALUES('turns',?)").run(Date.now())
      db.exec('COMMIT')
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }

  // Follow each release while its project exists. Rows are never deleted, so
  // past weeks stay the same after a release is retired or a project removed.
  function syncOutputs(projects) {
    const db = history()
    let count = 0
    db.exec('BEGIN IMMEDIATE')
    try {
      const put = db.prepare(
        `INSERT INTO cost_outputs(library,project,file,type,staged,consumed) VALUES(?,?,?,?,?,?)
         ON CONFLICT(library,project,file) DO UPDATE SET type=excluded.type,staged=excluded.staged,
         consumed=excluded.consumed`
      )
      for (const project of projects) {
        const retired = project.retired || project.production?.retired
        for (const { file, type } of releaseDeliverables(project)) {
          const staged = Date.parse(file.createdAt)
          const consumed = file.consumed ? consumedTime(file.consumedAt || file.createdAt) : null
          if (!Number.isFinite(staged) || Number.isNaN(consumed)) continue
          put.run(root, project.id, file.id, type, staged, consumed)
          if (!retired && !file.consumed && !file.retired && !file.missing) count++
        }
      }
      db.exec('COMMIT')
      waiting = count
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }

  function routing({ action, preset, roles }) {
    guard(() =>
      history()
        .prepare('INSERT INTO cost_routing(id,at,action,preset,roles) VALUES(?,?,?,?,?)')
        .run(randomUUID(), Date.now(), action, preset, roles ? JSON.stringify(roles) : null)
    )
  }

  // Give a price to work that had none. Never touch a line already priced.
  function reprice() {
    const db = history()
    const rows = db
      .prepare('SELECT id,provider,approximate,lines FROM cost_runs WHERE library=? AND unpriced>0')
      .all(root)
    for (const row of rows) {
      if (active.has(row.id)) continue
      const lines = JSON.parse(row.lines)
      let changed = false
      for (const line of lines) {
        if (line.usd !== null) continue
        const rate = lookup(rateKey(row.provider, line.model))
        if (!rate) continue
        // The request sizes and times are gone, so tiers cannot be applied.
        const { rates: terms, known } = applied(
          { ...rate, long: undefined, peak: undefined },
          { provider: row.provider, size: 0, at: 0, speed: line.speed }
        )
        Object.assign(line, { rates: terms, asOf: rate.asOf, source: rate.source })
        line.usd = priceOf(line, terms)
        if (rate.long || rate.peak || !known) line.approximate = true
        changed = true
      }
      if (!changed) continue
      const result = settle(lines, row.approximate)
      db.prepare('UPDATE cost_runs SET approximate=?,unpriced=?,usd=?,lines=? WHERE id=?').run(
        result.approximate ? 1 : 0,
        result.unpriced,
        result.usd,
        JSON.stringify(lines),
        row.id
      )
    }
  }

  function refresh(urgent = false) {
    const db = history()
    const wanted = new Set()
    for (const { provider, model } of db
      .prepare('SELECT DISTINCT provider,model FROM cost_runs WHERE library=? AND usd IS NOT NULL')
      .all(root))
      wanted.add(rateKey(provider, model))
    for (const { provider, lines } of db
      .prepare('SELECT provider,lines FROM cost_runs WHERE library=? AND unpriced>0')
      .all(root))
      for (const { model, usd } of JSON.parse(lines))
        if (usd === null) wanted.add(rateKey(provider, model))
    const running = rates.pending()
    const update = rates.refresh(wanted, urgent)
    if (update && update !== running) void update.then(() => guard(reprice))
    return update
  }

  // `range` limits the charts and tables to recent days. The headline always
  // covers the same window, and spending is never dropped from its totals.
  function report({ range = 0, now = Date.now() } = {}) {
    const db = history()
    const runs = db
      .prepare(
        `SELECT id,role,provider,model,version,started,status,approximate,unpriced,usd,
                CASE WHEN unpriced>0 THEN lines END lines
         FROM cost_runs WHERE library=? ORDER BY started`
      )
      .all(root)
      // A call that has yet to report anything is not a gap.
      .filter((run) => run.usd !== null || run.unpriced || !active.has(run.id))
    const today = dayKey(now)
    const since = range ? shift(today, 1 - range) : ''
    // Work without a price still happened, so it starts the clock too.
    const counted = runs.find((run) => run.usd !== null || run.unpriced)
    const first = counted && dayKey(counted.started)
    const outputs = db.prepare('SELECT type,staged,consumed FROM cost_outputs WHERE library=?').all(root)
    const days = new Map()
    const dayOf = (key) => {
      if (!days.has(key)) days.set(key, { usd: 0, staged: 0, gaps: 0, types: {} })
      return days.get(key)
    }
    const coverage = { runs: 0, uncounted: 0, unpriced: 0, external: 0, approximate: 0 }
    const unknown = new Set()
    const roles = new Map()
    for (const run of runs) {
      const key = dayKey(run.started)
      const day = dayOf(key)
      day.usd += run.usd ?? 0
      if (run.version) day.version = run.version
      const stale = run.status === 'running' && !active.has(run.id)
      const gap = run.unpriced > 0 || run.usd === null
      if (gap) day.gaps++
      if (key < since) continue
      if (run.provider === 'external') {
        coverage.external++
        continue
      }
      coverage.runs++
      if (run.unpriced) {
        coverage.unpriced++
        for (const line of JSON.parse(run.lines))
          if (line.usd === null && line.model) unknown.add(line.model)
      } else if (run.usd === null) coverage.uncounted++
      else if (run.approximate || stale) coverage.approximate++
      const kind = JSON.stringify([run.role, run.model])
      const row = roles.get(kind) ?? {
        role: run.role,
        model: run.model,
        runs: 0,
        priced: 0,
        gaps: 0,
        usd: 0,
        first: run.started
      }
      row.runs++
      if (gap) row.gaps++
      row.last = run.started
      if (run.usd !== null) {
        row.priced++
        row.usd += run.usd
      }
      roles.set(kind, row)
    }
    for (const item of outputs) {
      dayOf(dayKey(item.staged)).staged++
      if (item.consumed === null) continue
      const { types } = dayOf(dayKey(item.consumed))
      types[item.type] = (types[item.type] ?? 0) + 1
    }
    const series = []
    const weeks = new Map()
    let version
    // Bounded, since a wrong clock could otherwise span centuries.
    for (let key = first; key && key <= today && series.length < 20000; key = shift(key, 1)) {
      const day = days.get(key) ?? { usd: 0, staged: 0, gaps: 0, types: {} }
      const consumed = Object.values(day.types).reduce((sum, n) => sum + n, 0)
      version = day.version ?? version
      series.push({ day: key, spent: day.usd, consumed, types: day.types, gaps: day.gaps, version })
      const start = weekOf(key)
      const week = weeks.get(start) ?? { start, usd: 0, consumed: 0, staged: 0, gaps: 0 }
      week.usd += day.usd
      week.gaps += day.gaps
      week.consumed += consumed
      week.staged += day.staged
      weeks.set(start, week)
    }
    const window = series.map((point, index) => {
      const range = series.slice(Math.max(0, index - windowDays + 1), index + 1)
      const usd = range.reduce((sum, x) => sum + x.spent, 0)
      const consumed = range.reduce((sum, x) => sum + x.consumed, 0)
      const gaps = range.reduce((sum, x) => sum + x.gaps, 0)
      const types = {}
      for (const x of range)
        for (const [type, n] of Object.entries(x.types)) types[type] = (types[type] ?? 0) + n
      return {
        day: point.day,
        usd,
        consumed,
        types,
        // Nothing priced yet is unknown, not free.
        perDeliverable: consumed && (usd || !gaps) ? usd / consumed : null,
        days: range.length,
        gaps,
        version: point.version
      }
    })
    const routing = db.prepare('SELECT at,action,preset FROM cost_routing ORDER BY at').all()
    return {
      windowDays,
      headline: window.at(-1) ?? null,
      since: first ?? null,
      series: window.filter((point) => point.day >= since),
      weeks: [...weeks.values()].filter((week) => !since || week.start >= weekOf(since)),
      staged: waiting,
      roles: [...roles.values()].sort((a, b) => b.usd - a.usd || b.runs - a.runs),
      routing: routing
        .map(({ at, ...event }) => ({ ...event, day: dayKey(at) }))
        .filter((event) => event.day >= since),
      coverage: { ...coverage, models: [...unknown].sort() },
      rates: { ...rates.info(), refreshing: !!rates.pending() }
    }
  }

  return {
    open: (db) => guard(() => importHistory(db)),
    measure,
    external,
    syncOutputs,
    // Save the calls still running before the app closes its history.
    stop() {
      for (const end of [...active.values()]) end()
    },
    routing,
    refresh,
    settled: () => rates.pending(),
    report
  }
}
