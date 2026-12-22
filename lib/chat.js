// The CLI owns its native conversation. Storybench keeps visible turns,
// their local evidence and the resume token in the desktop history.
import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { check, checkedPath } from './storage-files.js'
import { executable, runtimeEnv, windowsEnvValue } from './platform.js'
import { mcpConfig } from './agents.js'
import { chatLearning } from './chat-learning.js'
import { observationInstructions } from './postures.js'
import { clientManager } from './chat-clients.js'
import { ask, answer, sidebarSupport } from './questions.js'
import { workerPool, routingPrompt } from './workers.js'
import { providerQuota, quotaBlock, threshold } from './provider-quota.js'
import { delegationService } from './delegation.js'
import { macPath } from './production-tools.js'
import { handoff, thumbnailInstructions } from './chat-context.js'
import { adminHandoff } from './workspace-admin.js'
import { combineUsage, summarizeUsage } from './chat-usage.js'
import { compactTimeoutMs, idleCompaction } from './chat-compaction.js'
import { costLedger, costTables } from './costs.js'
import { rateBook } from './rates.js'

const providers = {
  codex: {
    name: 'Codex',
    run: async (input) => (await import('./chat-codex.js')).runCodex(input),
    compact: async (input) => (await import('./chat-codex.js')).compactCodex(input)
  },
  claude: {
    name: 'Claude Code',
    run: async (input) => (await import('./chat-claude.js')).runClaude(input),
    compact: async (input) => (await import('./chat-claude.js')).compactClaude(input)
  },
  opencode: {
    name: 'OpenCode',
    run: async (input) => (await import('./chat-opencode.js')).runOpenCode(input)
  }
}

export function agentEnv() {
  const env = { ...runtimeEnv() }
  for (const name of [
    'CLAUDECODE',
    'CLAUDE_CODE_ENTRYPOINT',
    'CODEX_THREAD_ID',
    'CODEX_INTERNAL_ORIGINATOR_OVERRIDE',
    'OPENCODE_PID',
    'PWD',
    'OLDPWD'
  ])
    delete env[name]
  const roaming = process.platform === 'win32' && windowsEnvValue(env, 'APPDATA')
  const local = process.platform === 'win32' && windowsEnvValue(env, 'LOCALAPPDATA')
  const dirs = [
    ...(process.platform === 'darwin' ? macPath.split(':') : []),
    ...(env.PATH || '').split(path.delimiter),
    ...[
      '.local/bin',
      '.opencode/bin',
      '.bun/bin',
      '.npm-global/bin',
      '.volta/bin',
      '.nvm/current/bin'
    ].map((x) => path.join(homedir(), x)),
    ...(roaming ? [path.join(roaming, 'npm')] : []),
    ...(local
      ? ['Programs/OpenAI/Codex/bin', 'Microsoft/WinGet/Links'].map((x) => path.join(local, x))
      : [])
  ]
  env.PATH = [...new Set(dirs.filter((dir) => path.isAbsolute(dir)))].join(path.delimiter)
  delete env.STORYBENCH_WORKER
  delete env.STORYBENCH_ASK
  delete env.STORYBENCH_CHAT_MODE
  delete env.STORYBENCH_CHAT_PAGE
  delete env.STORYBENCH_CANVA
  delete env.STORYBENCH_ARC
  delete env.STORYBENCH_ARC_DRAFT
  delete env.STORYBENCH_ARC_TRANSCRIPT
  delete env.STORYBENCH_ARC_BRIEF
  delete env.STORYBENCH_GLANCE
  delete env.STORYBENCH_ITERATION_STAGE
  delete env.STORYBENCH_ITERATION
  delete env.STORYBENCH_TURN
  return env
}

// Global npm puts command shims on PATH. Resolve known native package layouts
// so arguments and cancellation go directly to the client without cmd.exe.
function windowsClient(dir, id, arch) {
  const native = path.win32.join(dir, id + '.exe')
  if (executable(native)) return native
  const modules = path.win32.join(dir, 'node_modules')
  let candidates
  if (id === 'codex') {
    const triple = (arch === 'arm64' ? 'aarch64' : 'x86_64') + '-pc-windows-msvc'
    const packageName = '@openai/codex-win32-' + arch
    candidates = [
      packageName + '/vendor',
      '@openai/codex/node_modules/' + packageName + '/vendor',
      '@openai/codex/vendor'
    ].flatMap((base) =>
      ['bin', 'codex'].map((folder) => path.win32.join(base, triple, folder, 'codex.exe'))
    )
  } else if (id === 'claude') {
    const packageName = '@anthropic-ai/claude-code-win32-' + arch
    candidates = [
      '@anthropic-ai/claude-code/bin/claude.exe',
      packageName + '/claude.exe',
      '@anthropic-ai/claude-code/node_modules/' + packageName + '/claude.exe'
    ]
  } else {
    const packageName = 'opencode-windows-' + arch
    candidates = [
      packageName + '/bin/opencode.exe',
      'opencode-ai/node_modules/' + packageName + '/bin/opencode.exe'
    ]
  }
  return candidates.map((file) => path.win32.join(modules, file)).find(executable)
}

export function discover(env = agentEnv()) {
  return Object.entries(providers).map(([id, { name }]) => {
    const searchPath = process.platform === 'win32' ? windowsEnvValue(env, 'PATH') : env.PATH
    for (const entry of (searchPath || '').split(path.delimiter)) {
      const dir = process.platform === 'win32' ? entry.trim().replace(/^"(.*)"$/, '$1') : entry
      if (!path.isAbsolute(dir)) continue
      const file =
        process.platform === 'win32'
          ? windowsClient(dir, id, process.arch)
          : [path.join(dir, id)].find(executable)
      if (file) return { id, name, executable: file }
    }
    return { id, name }
  })
}

function openHistory(home) {
  const folder = path.join(home, '.local/state/storybench-next')
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  check(lstatSync(folder).isDirectory(), 'Invalid chat directory')
  const file = path.join(folder, 'chats.sqlite')
  const stat = lstatSync(file, { throwIfNoEntry: false })
  check(!stat || (stat.isFile() && stat.nlink === 1), 'Invalid chat history')
  const db = new DatabaseSync(file)
  db.exec(`PRAGMA busy_timeout=3000;
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS chats (
      id TEXT PRIMARY KEY, library TEXT NOT NULL, project TEXT NOT NULL, folder TEXT NOT NULL,
      provider TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL DEFAULT '', title TEXT NOT NULL, session TEXT, updated INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS recent ON chats(library,project,updated DESC);
    CREATE TABLE IF NOT EXISTS turns(
      id TEXT PRIMARY KEY, chat TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      message TEXT NOT NULL, context TEXT NOT NULL, model TEXT NOT NULL DEFAULT '', effort TEXT NOT NULL DEFAULT '', reply TEXT NOT NULL DEFAULT '', error TEXT
    );
    CREATE INDEX IF NOT EXISTS thread ON turns(chat);
    CREATE TABLE IF NOT EXISTS observation_context (
      id TEXT PRIMARY KEY, production TEXT NOT NULL,
      turn TEXT UNIQUE NOT NULL REFERENCES turns(id) ON DELETE CASCADE, evidence TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS observations ON observation_context(production);
    CREATE TABLE IF NOT EXISTS followups (
      id TEXT PRIMARY KEY, chat TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      text TEXT NOT NULL, context TEXT NOT NULL, surface TEXT NOT NULL, issue TEXT
    );
    CREATE INDEX IF NOT EXISTS followups_chat ON followups(chat);
    CREATE TABLE IF NOT EXISTS exchanges (
      turn TEXT PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE, questions TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS work_reports (
      turn TEXT PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE, workers TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS turn_arcs (
      turn TEXT PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE, arcRound TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS turn_usage (
      turn TEXT PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE, usage TEXT, revision INTEGER, started INTEGER
    );
    CREATE TABLE IF NOT EXISTS turn_presets (
      turn TEXT PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE, preset TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS accepted_cuts (
      chat TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
      turn TEXT UNIQUE NOT NULL REFERENCES turns(id) ON DELETE CASCADE, totals TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chat_routes (
      chat TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE, selection TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chat_overrides (
      chat TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE, choice TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chat_preferences (
      library TEXT PRIMARY KEY, tool_permissions TEXT NOT NULL CHECK (tool_permissions IN ('allow', 'ask'))
    );
    CREATE TABLE IF NOT EXISTS chat_context (
      chat TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE, tokens INTEGER, idle INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS turn_compactions (
      turn TEXT PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE, compaction TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS turn_steers (
      turn TEXT PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE, steers TEXT NOT NULL
    );`)
  db.exec(costTables)
  return db
}
const send = z.strictObject({
  action: z.literal('send'),
  id: z.string().uuid().optional(),
  last: z.string().uuid().optional(),
  // The delegation service validates the exact selector against the chosen CLI.
  override: z.unknown().optional(),
  allowOverQuota: z.literal(true).optional(),
  expected: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  text: z.string().trim().min(1).max(24000),
  surface: z.unknown()
})
const steering = z.strictObject({
  action: z.literal('steer'),
  id: z.string().uuid(),
  turn: z.string().uuid(),
  text: z.string().trim().min(1).max(24000),
  surface: z.unknown()
})
const permissions = z.strictObject({
  action: z.literal('set-permissions'),
  toolPermissions: z.enum(['allow', 'ask'])
})

// The provider's own mid-turn channel carries these words. They also open the
// next pass when the client finished before it could receive them.
const steerPrompt = (brief, text) =>
  'The creator sent this message while you are working. Follow it now. It takes priority over the earlier request where they conflict. Keep finished work that still applies and continue the rest.\n' +
  (brief ? '\nThe creator is now looking at a different view:\n' + brief + '\n' : '') +
  '\nCreator request:\n' +
  text
// The chat's tools are fixed when a turn starts. Work that needs another set
// waits for the next turn.
const toolScope = ({ mode, page, arc, propose, storyFormat }) =>
  JSON.stringify([mode, !!(arc || propose || page === 'arcs'), storyFormat === 'short'])

function isQuestion(text) {
  return /(?:^|\n)\s*(?:\*\*)?Question for you:/i.test(text) || /[?？]\s*$/.test(text)
}
function stop(run) {
  run.controller.abort()
  for (const approval of [...run.pending]) approval.answer(false)
}

function request(run, input, { signal = run.controller.signal, tool = false, label = '' } = {}) {
  const { title, detail } = input ?? {}
  if (
    run.controller.signal.aborted ||
    signal.aborted ||
    typeof title !== 'string' ||
    typeof detail !== 'string' ||
    !title.trim() ||
    detail.length > 24000
  )
    return Promise.resolve(false)
  const displayTitle = label ? label + ' · ' + title : title
  if (displayTitle.length > 240) return Promise.resolve(false)
  if (tool && run.toolPermissions === 'allow') return Promise.resolve(true)
  if (run.pending.length >= 12) return Promise.resolve(false)
  return new Promise((resolve) => {
    const item = {
      id: randomUUID(),
      title: displayTitle,
      detail,
      answer(allow) {
        signal.removeEventListener('abort', cancel)
        clearTimeout(timer)
        run.pending = run.pending.filter((x) => x !== item)
        run.version++
        resolve(allow)
      }
    }
    const cancel = () => item.answer(false)
    signal.addEventListener('abort', cancel, { once: true })
    const timer = setTimeout(cancel, 5 * 60 * 1000)
    run.pending.push(item)
    run.version++
  })
}

export function chatService(
  store,
  {
    home = homedir(),
    env = agentEnv(),
    runAgent,
    listModels,
    readQuota,
    readDevice,
    readRates,
    workerQuietMs,
    canva
  } = {}
) {
  const clients = clientManager({ home, env, listModels })
  const active = new Map()
  const available = () => discover(env)
  const quota = providerQuota({
    home,
    env,
    read: readQuota ?? (runAgent ? async () => ({}) : undefined)
  })
  const routing = { home, discover: available, inspect: clients.inspect }
  const policy = delegationService({
    ...routing,
    quota,
    onChange: (event) => costs.routing(event)
  })
  // Bypass only the quota filter, never the active preset, sign-in or model checks.
  const unmetered = delegationService(routing)
  const fingerprint = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
  // A damaged settings file must not take library sync or history offline.
  // Actual model selection and preset editing still report the read error.
  function presetState() {
    try {
      return policy.state()
    } catch {
      return { revision: 'unavailable' }
    }
  }
  async function selectedLead(refresh, override) {
    const state = policy.state()
    let lead,
      overQuota = false
    try {
      lead = await policy.lead(refresh, override)
    } catch (error) {
      if (error.status !== 429) throw error
      lead = await unmetered.lead(false, override)
      overQuota = true
    }
    const client = available().find((c) => c.id === lead.provider)
    check(client?.executable, 'CLI not found. Check the installation and reopen chat.')
    const info = await clients.inspect(client)
    check(!info.signInRequired, 'Sign in to ' + client.name + ' and refresh.', 409)
    const current = info.models.find((m) => (lead.model ? m.id === lead.model : m.default))
    // Another window may have refreshed this catalog during lead selection.
    check(
      (!lead.model || current) && (!lead.effort || current?.efforts.includes(lead.effort)),
      'The available models changed. Refresh and check your selection.',
      409
    )
    const preview = {
      model: lead.model || current?.id || '',
      effort: lead.effort || current?.defaultEffort || ''
    }
    check(
      policy.state().revision === state.revision,
      'The preset changed. Check the new selection and send again.',
      409
    )
    return {
      lead,
      overQuota,
      choice: { provider: lead.provider, model: lead.model, effort: lead.effort },
      state,
      info,
      client,
      preview,
      selection: fingerprint([state, lead, preview, info.stamp, !!override])
    }
  }
  let db,
    closing = false
  const root = store.root
  const history = () => {
    if (!db) {
      db = openHistory(home)
      costs.open(db)
    }
    return db
  }
  function closeHistory() {
    costs.stop()
    db?.close()
  }
  // Scripted agents never reach the public price lists.
  const costs = costLedger({
    history,
    root,
    rates: rateBook({ home, read: readRates ?? (runAgent ? null : undefined) })
  })
  let port,
    pluginChange = false
  const invoke = (id, input) => costs.measure(id, input, runAgent || providers[id].run)
  const compactSession = (id, input) =>
    costs.measure(id, input, (metered) =>
      runAgent ? runAgent({ ...metered, compact: true }) : providers[id].compact(metered)
    )
  async function guardedInvoke(id, input) {
    const rows = await quota({ id, executable: input.executable })
    const model = input.model || 'default'
    let name = model
    if (rows.some((row) => row.model && row.used >= threshold)) {
      const client = available().find((c) => c.id === id)
      const info = await clients.inspect(client)
      name += ' ' + (info.models.find((m) => (input.model ? m.id === model : m.default))?.name || '')
    }
    check(
      !quotaBlock(rows, name),
      id + ' usage has reached the ' + threshold + '% cutoff. Check Usage for reset times.',
      409
    )
    input.signal?.throwIfAborted()
    return invoke(id, input)
  }
  const learning = chatLearning({ store, clients, invoke: guardedInvoke, env, history })
  const pool = workerPool({
    observe: learning.observe,
    store,
    env,
    policy,
    unmetered,
    clients,
    active,
    discover: available,
    invoke: (id, input, allowed) => (allowed ? invoke(id, input) : guardedInvoke(id, input)),
    request,
    getPort: () => port,
    priorDirection,
    workerQuietMs,
    // Scripted agents put no load on the device. Keep their runs repeatable.
    readDevice:
      readDevice ??
      (runAgent
        ? async () => ({ cores: 8, busy: 0.6, load: 0.6, available: 16e9, total: 32e9 })
        : undefined),
    closing: () => closing || pluginChange,
    external: { start: startExternal, done: finishExternal }
  })
  async function setup(op, data) {
    if (op === 'quota') {
      const monitored = available().filter((c) => ['codex', 'claude'].includes(c.id))
      return {
        threshold,
        providers: await Promise.all(
          monitored.map(async (client) => ({
            name: client.name,
            installed: !!client.executable,
            windows: await quota(client, data.refresh === true)
          }))
        )
      }
    }
    if (op === 'delegation') return policy.action(data)
    const changes = data.action !== 'status'
    check(
      !pluginChange && (!changes || (!active.size && !clients.busy.size && !learning.busy())),
      'Finish active work before changing plugins.',
      409
    )
    if (changes) pluginChange = true
    try {
      const { pluginSetup, refreshInstalledPlugins } = await import('./plugin-setup.js')
      const options = { root, home, env, clients: available() }
      return op === 'refresh-plugins'
        ? await refreshInstalledPlugins(options)
        : await pluginSetup(options, data)
    } finally {
      if (changes) pluginChange = false
    }
  }
  const toolPermissions = () =>
    history().prepare('SELECT tool_permissions FROM chat_preferences WHERE library=?').get(root)
      ?.tool_permissions ?? 'allow'
  function newRun(id, chat, cwd, provider) {
    return {
      id,
      chat,
      cwd,
      provider,
      controller: new AbortController(),
      pending: [],
      version: 0,
      started: Date.now(),
      questions: [],
      status: 'Thinking',
      reply: '',
      workers: [],
      // Messages sent during the turn, then those the lead has yet to receive.
      steers: [],
      inbox: [],
      sending: new Set(),
      wakers: new Set()
    }
  }
  function saveSteers(run) {
    db.prepare('INSERT OR REPLACE INTO turn_steers(turn,steers) VALUES(?,?)').run(
      run.id,
      JSON.stringify(run.steers.map(visibleSteer))
    )
  }
  const visibleSteer = ({ id, text, context, at }) => ({ id, text, context, at })
  function received(run, entry) {
    entry.at = run.reply.length
    run.inbox = run.inbox.filter((x) => x !== entry)
    run.version++
    saveSteers(run)
  }
  // Send through the running client. Anything it does not confirm stays in the
  // inbox for the next pass, so a message is neither lost nor repeated.
  function deliver(run) {
    for (const entry of run.inbox) {
      if (!run.steer || entry.sent === run.steer) continue
      entry.sent = run.steer
      const request = run
        .steer(entry.prompt, entry.id)
        .then((ok) => ok && received(run, entry))
        .catch((e) => console.error('Could not steer the agent:', e.message))
        .finally(() => run.sending.delete(request))
      run.sending.add(request)
    }
  }
  function enqueue(chat, text, context, surface) {
    db.prepare('INSERT INTO followups(id,chat,text,context,surface) VALUES(?,?,?,?,?)').run(
      randomUUID(),
      chat,
      text,
      context,
      JSON.stringify(surface)
    )
  }
  function startExternal(project, cwd, session, task) {
    const chat = randomUUID(),
      id = randomUUID(),
      run = newRun(id, chat, cwd, 'external')
    run.preset = presetState().preset
    run.external = session
    history().exec('BEGIN IMMEDIATE')
    try {
      db.prepare(
        'INSERT INTO chats(id,library,project,folder,provider,model,title,updated) VALUES(?,?,?,?,?,?,?,?)'
      ).run(chat, root, project, cwd, 'external', '', 'External · ' + task.slice(0, 65), Date.now())
      db.prepare(
        'INSERT INTO turns(id,chat,message,context,model,reply,error) VALUES(?,?,?,?,?,?,?)'
      ).run(
        id,
        chat,
        'Delegated work',
        'External MCP',
        '',
        '',
        'Interrupted. Check your CLI before retrying.'
      )
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    active.set(project, run)
    return run
  }
  function finishExternal(project, run) {
    run.ending = true
    run.reply = 'External request finished. Review each worker’s report above.'
    const stopped = run.controller.signal.aborted
    costs.external(run, project, stopped ? 'stopped' : 'completed')
    complete(project, run, stopped ? 'Stopped' : null)
  }
  function complete(project, run, error) {
    try {
      db.exec('BEGIN IMMEDIATE')
      if (run.inbox.length) {
        // The turn ended first. Keep the words as follow-ups.
        for (const { text, context, surface } of run.inbox) enqueue(run.chat, text, context, surface)
        run.steers = run.steers.filter((entry) => !run.inbox.includes(entry))
        saveSteers(run)
      }
      if (run.questions.length)
        db.prepare('INSERT INTO exchanges(turn,questions) VALUES(?,?)').run(
          run.id,
          JSON.stringify(run.questions)
        )
      if (run.revisedArcs)
        db.prepare('INSERT INTO turn_arcs(turn,arcRound) VALUES(?,?)').run(run.id, run.revisedArcs)
      if (run.workers.length)
        db.prepare('INSERT INTO work_reports(turn,workers) VALUES(?,?)').run(
          run.id,
          JSON.stringify(pool.workers(run))
        )
      if (run.preset)
        db.prepare('INSERT INTO turn_presets(turn,preset) VALUES(?,?)').run(run.id, run.preset)
      db.prepare('INSERT INTO turn_usage(turn,usage,revision,started) VALUES(?,?,?,?)').run(
        run.id,
        run.usage ? JSON.stringify(run.usage) : null,
        run.revision ?? null,
        run.started
      )
      db.prepare('UPDATE turns SET reply=?,error=? WHERE id=?').run(run.reply, error, run.id)
      if (run.compaction)
        db.prepare('INSERT INTO turn_compactions(turn,compaction) VALUES(?,?)').run(
          run.id,
          JSON.stringify(run.compaction)
        )
      const touched = run.invoked || run.compaction?.status === 'done'
      if (touched && (run.provider === 'claude' || run.provider === 'codex')) {
        // Idle time starts when a turn that reached the session ends. Keep the last known size
        // unless this turn measured or compacted the conversation.
        const known = db.prepare('SELECT tokens FROM chat_context WHERE chat=?').get(run.chat)
        const tokens =
          run.context ??
          (run.compaction?.status === 'done' ? (run.compaction.after ?? null) : known?.tokens)
        db.prepare('INSERT OR REPLACE INTO chat_context(chat,tokens,idle) VALUES(?,?,?)').run(
          run.chat,
          tokens ?? null,
          Date.now()
        )
      }
      db.exec('COMMIT')
    } catch (e) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw e
    } finally {
      active.delete(project)
      if (closing && !active.size) closeHistory()
    }
  }
  function reports(row) {
    if (!row.arcRound) delete row.arcRound
    if (row.questions) row.questions = JSON.parse(row.questions)
    else delete row.questions
    if (row.workers) row.workers = JSON.parse(row.workers)
    else delete row.workers
    if (row.usage) row.usage = JSON.parse(row.usage)
    else delete row.usage
    if (row.compaction) row.compaction = JSON.parse(row.compaction)
    else delete row.compaction
    if (row.steers) row.steers = JSON.parse(row.steers)
    else delete row.steers
    return row
  }
  function workerUsage(workers = []) {
    return workers
      .filter((worker) => worker.usage || (worker.started ?? worker.status !== 'Denied'))
      .map((worker) => worker.usage)
  }
  function turnTotals(row, external) {
    row.usageTotals = summarizeUsage(external ? [] : [row.usage], workerUsage(row.workers))
    return row
  }
  function chatTotals(chat, activeTurn, external) {
    const lead = [],
      workers = []
    const rows = db
      .prepare(
        `SELECT usage,workers FROM turns LEFT JOIN turn_usage ON turn_usage.turn=id
        LEFT JOIN work_reports ON work_reports.turn=id WHERE chat=? AND id IS NOT ?`
      )
      .iterate(chat, activeTurn?.id ?? null)
    for (const row of rows) {
      if (!external) lead.push(row.usage ? JSON.parse(row.usage) : null)
      if (row.workers) workers.push(...workerUsage(JSON.parse(row.workers)))
    }
    if (activeTurn) {
      if (!external) lead.push(activeTurn.usage)
      workers.push(...workerUsage(activeTurn.workers))
    }
    return summarizeUsage(lead, workers)
  }
  // Read only on explicit export. Never include chat messages, reports, CLI
  // session IDs or local paths in the portable comparison data.
  function productionUsage(project) {
    const rows = history()
      .prepare(
        `
      SELECT t.id,t.chat,c.provider,t.model,t.effort,t.error IS NOT NULL AS failed,
             u.revision,u.started,u.usage,w.workers,p.preset,a.totals AS accepted
      FROM turns t JOIN chats c ON c.id=t.chat
      LEFT JOIN turn_usage u ON u.turn=t.id LEFT JOIN work_reports w ON w.turn=t.id
      LEFT JOIN turn_presets p ON p.turn=t.id LEFT JOIN accepted_cuts a ON a.turn=t.id
      WHERE c.library=? AND c.project=? AND t.id IS NOT ? ORDER BY t.rowid
    `
      )
      .iterate(root, project, active.get(project)?.id ?? null)
    const turns = [],
      lead = [],
      workers = []
    for (const { usage, workers: reports, accepted, ...turn } of rows) {
      const jobs = reports ? JSON.parse(reports) : []
      const counts = usage ? JSON.parse(usage) : null
      if (turn.provider !== 'external') lead.push(counts)
      workers.push(...workerUsage(jobs))
      turns.push({
        ...turn,
        ...(accepted && { acceptedCutTotals: JSON.parse(accepted) }),
        usage: counts,
        workers: jobs.map(
          ({
            workerId,
            role,
            provider,
            model,
            effort,
            status,
            usage,
            iterationId,
            briefReused,
            scope,
            reuse,
            reviewFrames
          }) => ({
            iterationId,
            briefReused,
            scope,
            reuse,
            reviewFrames,
            workerId,
            role,
            provider,
            model,
            effort,
            status,
            usage: usage ?? null
          })
        )
      })
    }
    return { project, totals: summarizeUsage(lead, workers), turns }
  }
  // Recover the designer's original report only from this production, for
  // this exact edit lineage. Avoid duplicating creative text in the project
  // or in the portable usage export. Deleting its chat forgets the report.
  function priorDirection(project, manifest) {
    const reports = history().prepare(`
      SELECT w.workers FROM work_reports w
      JOIN turns t ON t.id=w.turn JOIN chats c ON c.id=t.chat
      WHERE c.library=? AND c.project=? AND instr(w.workers,?)>0
      ORDER BY t.rowid DESC`)
    const find = (token, predicate) => {
      for (const row of reports.iterate(root, project, token)) {
        const job = JSON.parse(row.workers).find(predicate)
        if (job) return job
      }
    }
    const parent = find(
      manifest.sha256,
      (job) =>
        job.role === 'bulk' &&
        job.status === 'Completed' &&
        job.render === manifest.settings.name &&
        job.outputHash === manifest.sha256
    )
    if (!parent?.designId) return
    const design = find(
      parent.designId,
      (job) => job.role === 'design' && job.iterationId === parent.designId && job.status === 'Completed'
    )
    if (design?.report) return { id: parent.designId, direction: design.report }
  }
  function find(project, id) {
    const row = history()
      .prepare('SELECT * FROM chats WHERE library=? AND project=? AND id=?')
      .get(root, project, id)
    check(row, 'Chat not found for this production.', 404)
    return row
  }
  // Historical model and effort values describe past turns, never future choices.
  function savedRoute(id) {
    const row = db
      .prepare(
        'SELECT selection,choice FROM chat_routes LEFT JOIN chat_overrides USING(chat) WHERE chat=?'
      )
      .get(id)
    if (row)
      return { expected: row.selection, override: row.choice ? JSON.parse(row.choice) : undefined }
  }
  // Follow-ups survive restarts and can be paused in another conversation.
  // Return only release IDs from other chats, never their messages or context.
  function publishingQueue(project) {
    const ids = new Set()
    const rows = history()
      .prepare(
        `SELECT f.surface FROM followups f JOIN chats c ON c.id=f.chat
         WHERE c.library=? AND c.project=? ORDER BY f.rowid`
      )
      .iterate(root, project)
    for (const row of rows) {
      const view = JSON.parse(row.surface)
      if (view.publishing) for (const id of view.files) ids.add(id)
    }
    return ids
  }
  function checkPublishing(project, view) {
    if (!view.publishing) return
    const pending = publishingQueue(project)
    const running = active.get(project)?.publishing
    check(
      !view.files.some((id) => pending.has(id) || running?.includes(id)),
      'Publish info is already in progress or queued for this release. Open the chat in History to resume or remove a queued request.',
      409
    )
  }
  const steerable = (run) =>
    !run.external && !run.ending && !run.settled && !run.controller.signal.aborted
  function read(project, id, since) {
    const run = active.get(project)
    const threads = history()
      .prepare(
        'SELECT id,provider,model,effort,title,updated FROM chats WHERE library=? AND project=? ORDER BY updated DESC'
      )
      .all(root, project)
    // Older conversations remain available in History. Never reopen an old
    // client session automatically on the first launch after upgrading.
    const recent = threads[0]
    const current =
      id !== undefined
        ? id
        : (run?.chat ??
          (recent &&
          (recent.provider === 'external' ||
            db.prepare('SELECT 1 FROM chat_routes WHERE chat=?').get(recent.id))
            ? recent.id
            : undefined))
    if (current) find(project, current)
    const live = run && {
      chat: run.chat,
      id: run.id,
      ...(run.revisedArcs && { arcRound: run.revisedArcs }),
      ...(run.publishing && { publishing: run.publishing }),
      status: run.status,
      ...(run.compaction?.status === 'running' && { compacting: true }),
      started: run.started,
      ...(steerable(run) && { steerable: true }),
      ...(run.pending[0]?.type === 'question'
        ? { question: run.pending[0] }
        : { approval: run.pending[0] }),
      version: run.version
    }
    const queue = current
      ? db
          .prepare('SELECT id,text,context,issue,surface FROM followups WHERE chat=? ORDER BY rowid')
          .all(current)
          .map(({ surface, ...item }) => {
            const view = JSON.parse(surface)
            if (view.publishing) item.publishing = view.files
            return item
          })
      : []
    const result = {
      threads,
      current,
      live,
      queue,
      publishingQueue: [...publishingQueue(project)],
      queueIssue: queue[0]?.issue,
      toolPermissions: toolPermissions()
    }
    if (!live && queue.length) {
      const last = db
        .prepare('SELECT reply,error FROM turns WHERE chat=? ORDER BY rowid DESC LIMIT 1')
        .get(current)
      result.question = !last.error && isQuestion(last.reply)
    }
    if (!current) return result
    const override = savedRoute(current)?.override
    if (override) result.override = override
    const lastId = db
      .prepare('SELECT id FROM turns WHERE chat=? ORDER BY rowid DESC LIMIT 1')
      .get(current)?.id
    const cut = db.prepare('SELECT turn,totals FROM accepted_cuts WHERE chat=?').get(current)
    if (cut) result.acceptedCut = JSON.parse(cut.totals)
    const base = current + '/' + lastId + '/' + (cut?.turn || '') + '/'
    result.key = base + [run?.id, run?.version].join('/')
    if (since === result.key) return result
    const delta = typeof since === 'string' && since.startsWith(base)
    const external = threads.find((chat) => chat.id === current)?.provider === 'external'
    if (delta)
      result.turns = db
        .prepare(
          `SELECT id,reply,error,workers,questions,usage,arcRound,compaction,steers FROM turns LEFT JOIN turn_arcs ON turn_arcs.turn=id LEFT JOIN work_reports ON work_reports.turn=id
          LEFT JOIN turn_steers ON turn_steers.turn=id
          LEFT JOIN exchanges ON exchanges.turn=id LEFT JOIN turn_usage ON turn_usage.turn=id
          LEFT JOIN turn_compactions ON turn_compactions.turn=id WHERE chat=? AND id=?`
        )
        .all(current, lastId)
    else Object.assign(result, messages(current, null, external))
    const last = result.turns.at(-1)
    const activeTurn = run?.chat === current && last?.id === run.id ? last : null
    if (activeTurn) {
      if (run.revisedArcs) last.arcRound = run.revisedArcs
      last.questions = run.questions.slice()
      last.workers = pool.workers(run)
      last.reply = run.reply
      last.error = null
      last.usage = run.usage
      if (run.steers.length) last.steers = run.steers.map(visibleSteer)
      else delete last.steers
      if (run.compaction) last.compaction = run.compaction
      else delete last.compaction
    } else if (delta && last) reports(last)
    if (last && (activeTurn || delta)) turnTotals(last, external)
    result.usageTotals = chatTotals(current, activeTurn, external)
    if (delta) result.delta = result.turns.pop()
    if (delta) delete result.turns
    return result
  }

  function messages(chat, before, external) {
    const turns = db
      .prepare(
        `SELECT id,message,context,model,effort,reply,error,workers,questions,usage,arcRound,compaction,steers FROM turns LEFT JOIN turn_arcs ON turn_arcs.turn=id LEFT JOIN work_reports ON work_reports.turn=id
        LEFT JOIN turn_steers ON turn_steers.turn=id
        LEFT JOIN exchanges ON exchanges.turn=id LEFT JOIN turn_usage ON turn_usage.turn=id
        LEFT JOIN turn_compactions ON turn_compactions.turn=id WHERE chat=?
      AND (? IS NULL OR turns.rowid < (SELECT rowid FROM turns WHERE id=? AND chat=?))
      ORDER BY turns.rowid DESC LIMIT 41`
      )
      .all(chat, before, before, chat)
    return {
      turns: turns
        .slice(0, 40)
        .reverse()
        .map((row) => turnTotals(reports(row), external)),
      older: turns.length > 40
    }
  }
  // After a long idle the prompt cache is cold, so the next message would
  // resend the entire context. Compact a large lead session first. A failed
  // compaction never blocks the message; Stop still cancels the whole turn.
  function compactionDue(run, chat) {
    if (!run.sessionId) return
    const state = history().prepare('SELECT tokens,idle FROM chat_context WHERE chat=?').get(chat.id)
    return idleCompaction(chat.provider, state)
  }
  async function compactIdle(run, chat, input, due) {
    const { signal } = run.controller
    run.compaction = { ...due, status: 'running' }
    // A stalled compaction must not hold the message indefinitely.
    const limit = AbortSignal.any([signal, AbortSignal.timeout(compactTimeoutMs)])
    run.status = 'Compacting conversation'
    run.version++
    try {
      const result = await compactSession(chat.provider, {
        executable: input.executable,
        cwd: input.cwd,
        env: input.env,
        signal: limit,
        sessionId: run.sessionId,
        meter: { role: 'compaction', project: chat.project, turn: run.id, preset: run.preset }
      })
      const after = result?.after
      run.compaction = {
        ...due,
        status: 'done',
        ...(Number.isSafeInteger(after) && after >= 0 && { after })
      }
    } catch (e) {
      if (signal.aborted) {
        run.compaction = undefined
        throw e
      }
      run.compaction = { ...due, status: 'failed' }
    } finally {
      if (!signal.aborted) run.status = 'Thinking'
      run.version++
    }
  }
  async function execute(run, chat, input) {
    const { signal } = run.controller
    let error = null
    try {
      const snapshots = []
      run.sessionId = chat.session || undefined
      // Start an ordinary turn synchronously, as before.
      const due = compactionDue(run, chat)
      if (due) await compactIdle(run, chat, input, due)
      let prompt = input.prompt
      while (true) {
        const previous = run.reply.length
        const index = snapshots.push(undefined) - 1
        if (index) run.usage = combineUsage(snapshots)
        // A provider can give up on a tool before its transport closes. Retire
        // outstanding reads as soon as the lead yields, leaving workers alive.
        run.toolReads = new AbortController()
        run.invoked = true
        await invoke(chat.provider, {
          ...input,
          meter: { role: 'lead', project: chat.project, turn: run.id, preset: run.preset },
          prompt,
          signal,
          sessionId: run.sessionId,
          model: chat.model,
          effort: chat.effort,
          onText(delta) {
            if (signal.aborted || !delta) return
            run.reply += delta
            run.version++
            if (run.reply.length > 512000) {
              error = 'Reply too long. Ask for a shorter answer.'
              stop(run)
            }
          },
          // A client retrying a failed step retracts the text it already
          // streamed in this invocation, never earlier output.
          onDiscard(count) {
            if (signal.aborted || !Number.isSafeInteger(count) || count <= 0) return
            run.reply = run.reply.slice(0, Math.max(previous, run.reply.length - count))
            run.version++
          },
          onSession(id) {
            if (!signal.aborted && typeof id === 'string' && id.length <= 512 && id.length) {
              run.sessionId = id
              db.prepare('UPDATE chats SET session=? WHERE id=?').run(id, chat.id)
            }
          },
          onStatus(status) {
            run.status = String(status).slice(0, 200)
            run.version++
          },
          onUsage(usage) {
            snapshots[index] = usage
            run.usage = index ? combineUsage(snapshots) : usage
            run.version++
          },
          onContext(tokens) {
            if (!signal.aborted && Number.isSafeInteger(tokens) && tokens >= 0) run.context = tokens
          },
          ask: (question) => ask(run, question),
          approve: (question) => request(run, question, { tool: true }),
          onSteerable(steer) {
            if (signal.aborted) return
            run.steer = steer
            deliver(run)
          }
        })
        run.toolReads.abort()
        run.steer = undefined
        if (run.sending.size) await Promise.all(run.sending)
        const reply = run.reply.slice(previous).trim()
        // A new message from the creator outranks a question or a finished answer.
        const steered = run.sessionId && run.inbox.length && !signal.aborted
        if (!steered && (isQuestion(reply) || signal.aborted || !pool.needsReports(run))) {
          run.settled = true
          if (!reply) error = 'The agent returned no text. Check its login and model in Terminal.'
          break
        }
        const reports = pool.needsReports(run) ? await pool.resume(run) : ''
        if (reply) run.reply += '\n\n'
        const messages = run.inbox.slice()
        for (const entry of messages) received(run, entry)
        if (messages.length) run.status = 'Thinking'
        prompt = [reports, ...messages.map((entry) => entry.prompt)].filter(Boolean).join('\n\n')
      }
      if (!error && run.canva && run.publishing && !isQuestion(run.reply) && !signal.aborted) {
        const { files } = await store.get(chat.project)
        const pending = []
        for (const id of run.publishing) {
          const release = files.find((file) => file.id === id)
          const missing = []
          if (!release?.canvaUrl) missing.push('editable Canva link')
          if (release?.thumbnailIds?.length !== 3) missing.push('thumbnail previews')
          if (release?.titles?.length !== 3) missing.push('title options')
          if (!release?.description?.trim()) missing.push('description')
          if (missing.length) pending.push((release?.name ?? id) + ' — missing ' + missing.join(', '))
        }
        if (pending.length)
          run.reply += '\n\nStorybench checked the release. Still incomplete\n' + pending.join('\n')
      }
    } catch (e) {
      error = String(e.message || 'The agent stopped unexpectedly.').slice(0, 1500)
    } finally {
      run.toolReads?.abort()
      run.steer = undefined
      run.settled = true
      if (run.workers.length) await pool.finish(run, !!error || signal.aborted)
      if (signal.aborted && run.reply.length <= 512000) error = 'Stopped'
      stop(run)
      complete(chat.project, run, error)
      if (!closing && !error && !['library', 'project'].includes(run.mode)) {
        void learning
          .afterTurn(run, chat.project, { id: chat.provider, executable: input.executable })
          .catch(() => {
            // A missing or disconnected production must not block follow-ups.
          })
      }
      if (
        !closing &&
        !error &&
        !isQuestion(run.reply) &&
        !run.revisedArcs &&
        !run.workers.some((j) => j.info.scope === 'arcs')
      ) {
        const queued = first(chat.id)
        if (!queued) return
        // Hold the production while revalidating the queued selection. Stop
        // must also work during a slow CLI lookup between consecutive turns.
        const transition = {
          ...run,
          ending: true,
          publishing: undefined,
          controller: new AbortController(),
          status: 'Preparing follow-up',
          version: run.version + 1
        }
        active.set(chat.project, transition)
        try {
          // Unattended follow-ups must match the last accepted preview.
          const route = savedRoute(chat.id)
          check(route, 'Check the selection before resuming the queue.', 409)
          await resume(chat.project, chat.id, queued, { ...route, last: run.id }, transition)
        } catch (e) {
          if (!closing && !transition.controller.signal.aborted)
            db.prepare('UPDATE followups SET issue=? WHERE chat=? AND id=?').run(
              e.message.slice(0, 512),
              chat.id,
              queued.id
            )
        } finally {
          if (active.get(chat.project) === transition) {
            active.delete(chat.project)
            if (closing && !active.size) closeHistory()
          }
        }
      }
    }
  }

  function first(id) {
    return history().prepare('SELECT * FROM followups WHERE chat=? ORDER BY rowid LIMIT 1').get(id)
  }
  async function resume(project, id, queued, { expected, override, last, allowOverQuota }, transition) {
    // Use the turn the caller saw. A second window may have resumed the queue
    // with a different choice and paused again on a new question.
    return action(
      project,
      {
        action: 'send',
        id,
        last,
        expected,
        override,
        allowOverQuota,
        text: queued.text,
        surface: JSON.parse(queued.surface)
      },
      queued.id,
      transition
    )
  }
  async function catalog({ provider, refresh, discoverLead, override }) {
    if (discoverLead !== true) {
      check(override === undefined, 'Preview the Main chat selection before sending.')
      const client = available().find((c) => c.id === provider)
      check(client?.executable, 'CLI not found. Check the installation and reopen chat.')
      return clients.inspect(client, refresh === true)
    }
    const { state, selection, info, client, preview, choice, overQuota } = await selectedLead(
      refresh === true,
      override
    )
    return {
      id: info.id,
      overQuota,
      executable: info.executable,
      name: client.name,
      version: info.version,
      stamp: info.stamp,
      update: info.update,
      models: info.models,
      choice,
      state,
      selection,
      ...preview
    }
  }
  async function action(project, data, queuedId, transition) {
    check(typeof project === 'string' && !!project, 'Choose a production.')
    const run = active.get(project)
    if (data.action === 'dequeue' || data.action === 'resume-queue') {
      find(project, data.id)
      if (data.action === 'dequeue') {
        check(
          typeof data.queueId === 'string' &&
            db.prepare('DELETE FROM followups WHERE chat=? AND id=?').run(data.id, data.queueId).changes,
          'This follow-up already started or was removed.',
          409
        )
        return read(project, data.id)
      }
      const queued = first(data.id)
      check(queued, 'There are no queued messages.')
      check(
        Object.keys(data).every((key) =>
          ['action', 'id', 'last', 'expected', 'override', 'allowOverQuota'].includes(key)
        ),
        'Use Chat settings or Edit presets to choose models.'
      )
      return resume(project, data.id, queued, data)
    }
    if (data.action === 'catalog') return catalog(data)
    if (data.action === 'update-client') {
      const client = discover(env).find((x) => x.id === data.provider)
      check(client?.executable, 'CLI not found. Check the installation and reopen chat.')
      check(
        data.confirm === true &&
          !pluginChange &&
          !pool.busy(client.id) &&
          !learning.busy(client.id) &&
          ![...active.values()].some((t) => t.provider === client.id),
        'Finish active chats for this client before updating.',
        409
      )
      return clients.update(client, data.stamp)
    }
    if (data.action === 'mark-cut' || data.action === 'clear-cut') {
      const chat = find(project, data.id)
      const last = db
        .prepare('SELECT id FROM turns WHERE chat=? ORDER BY rowid DESC LIMIT 1')
        .get(chat.id)
      check(
        !run && last && last.id === data.last,
        'Wait for the latest turn and refresh chat usage.',
        409
      )
      if (data.action === 'clear-cut') db.prepare('DELETE FROM accepted_cuts WHERE chat=?').run(chat.id)
      else {
        const totals = chatTotals(chat.id, null, chat.provider === 'external')
        db.prepare('INSERT OR REPLACE INTO accepted_cuts(chat,turn,totals) VALUES(?,?,?)').run(
          chat.id,
          last.id,
          JSON.stringify(totals)
        )
      }
      return { ok: true }
    }
    if (data.action === 'usage-report') return productionUsage(project)
    if (data.action === 'read')
      return {
        ...read(project, data.id, data.since),
        providers: discover(env),
        presetState: presetState()
      }
    if (data.action === 'set-permissions') {
      const parsed = permissions.safeParse(data)
      check(parsed.success, 'Choose Allow or Ask for tool permissions.')
      if (project !== 'library') await store.get(project)
      check(!closing, 'Storybench is shutting down.')
      history()
        .prepare(
          'INSERT INTO chat_preferences(library,tool_permissions) VALUES(?,?) ON CONFLICT(library) DO UPDATE SET tool_permissions=excluded.tool_permissions'
        )
        .run(root, parsed.data.toolPermissions)
      return { toolPermissions: parsed.data.toolPermissions }
    }
    if (data.action === 'older') {
      const chat = find(project, data.id)
      return messages(data.id, data.before ?? null, chat.provider === 'external')
    }
    if (data.action === 'delete') {
      find(project, data.id)
      check(run?.chat !== data.id, 'Stop the agent before deleting this chat.', 409)
      db.prepare('DELETE FROM chats WHERE id=?').run(data.id)
      return read(project)
    }
    if (data.action === 'keep-waiting') {
      check(run && data.turn === run.id, 'This turn has ended.', 409)
      pool.keepWaiting(run, data.workerId)
      return { ok: true }
    }
    if (data.action === 'cancel-worker') {
      check(run && data.turn === run.id, 'This turn has ended.', 409)
      pool.cancel(run, data.workerId)
      return { ok: true }
    }
    if (data.action === 'answer') {
      const item = run?.pending[0]
      check(
        item?.type === 'question' && item.id === data.request && data.turn === run.id,
        'This question has expired.',
        409
      )
      answer(item, data.answers)
      return { ok: true }
    }
    if (['stop', 'approve'].includes(data.action)) {
      check(run && data.turn === run.id, 'This turn has ended.', 409)
      if (data.action === 'stop') {
        run.status = 'Stopping…'
        run.version++
        stop(run)
      } else {
        const approval = run.pending[0]
        check(
          approval && approval.type !== 'question' && approval.id === data.request,
          'This request has expired.',
          409
        )
        approval.answer(data.allow === true)
      }
      return { ok: true }
    }
    const library = project === 'library'
    const p = library ? { id: project, name: 'Library' } : await store.get(project)
    check(!closing, 'Storybench is shutting down.')
    check(!p.retired, 'Restore the project before starting a chat.', 409)
    const admin = library || p.projectOnly
    const cwd = library ? root : checkedPath(root, p.folder)
    const { brief, label, review } = admin
      ? adminHandoff(p, data.surface)
      : handoff(p, cwd, data.surface)
    const instructions = admin ? brief : brief + routingPrompt(policy.summary(), data.surface.mode)
    if (!queuedId && ['send', 'queue'].includes(data.action)) checkPublishing(project, data.surface)
    if (data.action === 'queue') {
      check(
        Object.keys(data).every((key) => ['action', 'id', 'text', 'surface'].includes(key)),
        'Queued messages use the active chat selection. Choose models in Chat settings or Edit presets.'
      )
      const { id, text } = data
      const chat = find(project, id)
      check(
        chat.provider !== 'external' && chat.folder === cwd,
        'Choose a sidebar chat to queue a message.'
      )
      check(!active.has(project) || active.get(project).chat === id, 'Another chat is active.')
      check(
        typeof text === 'string' && text.trim() && text.trim().length <= 24000,
        'Enter up to 24,000 characters.'
      )
      check(
        db.prepare('SELECT COUNT(*) AS n FROM followups WHERE chat=?').get(id).n < 12,
        'Queue full. Remove a message or wait for a turn to finish.'
      )
      enqueue(id, text.trim(), label, data.surface)
      return read(project, id)
    }
    if (data.action === 'steer') {
      const parsed = steering.safeParse(data)
      check(parsed.success, 'Enter up to 24,000 characters.')
      const { id, turn, text, surface } = parsed.data
      // The production was read above. Use the turn as it is now.
      const run = active.get(project)
      check(
        run?.id === turn && run.chat === id && !run.external && !run.controller.signal.aborted,
        'The agent just finished. Send again to start the next turn.',
        409
      )
      check(run.steers.length < 40, 'This turn has many new messages. Queue this one instead.', 409)
      if (!steerable(run) || surface.publishing || toolScope(surface) !== toolScope(run.surface)) {
        checkPublishing(project, surface)
        enqueue(id, text, label, surface)
        return read(project, id)
      }
      const moved = JSON.stringify(surface) !== JSON.stringify(run.surface)
      const entry = {
        id: randomUUID(),
        text,
        context: label,
        surface,
        prompt: steerPrompt(
          moved &&
            brief +
              (review && JSON.stringify(review) !== JSON.stringify(run.review)
                ? '\nsurface_frame still shows the selection from the start of this turn. Use another tool for this one.'
                : ''),
          text
        )
      }
      run.steers.push(entry)
      run.inbox.push(entry)
      run.version++
      saveSteers(run)
      deliver(run)
      for (const wake of run.wakers) wake()
      return read(project, id)
    }
    if (data.action === 'brief') return { brief: instructions }
    const parsed = send.safeParse(data)
    check(
      parsed.success,
      'Check the agent and message. Use Chat settings or Edit presets for models and effort.'
    )
    const { text, id, last, expected, override } = parsed.data
    check(override === undefined || expected, 'Preview the Main chat selection before sending.')
    // Check an explicit choice against a fresh CLI catalog before starting the turn.
    const { lead, client, selection, preview, choice, overQuota } = await selectedLead(
      override !== undefined,
      override
    )
    if (!library)
      check(!(await store.get(project)).retired, 'Restore the project before starting a chat.', 409)
    const { provider, effort, automatic } = lead
    // OpenCode can reuse the previous session model if the message omits it.
    // Send the chosen desktop default explicitly whenever it reports one.
    const model = provider === 'opencode' ? preview.model : lead.model
    check(
      !expected || expected === selection,
      'The preset or client changed. Check the new selection and send again.',
      409
    )
    const allowOverQuota = overQuota && parsed.data.allowOverQuota && !!expected
    check(
      !overQuota || allowOverQuota,
      'Every eligible choice has reached the ' +
        threshold +
        '% usage cutoff. Continue with ' +
        [client.name, preview.model].filter(Boolean).join(' · ') +
        '?',
      429
    )
    const { executable } = client
    check(!pluginChange, 'Finish plugin setup first.', 409)
    check(!clients.busy.has(provider), 'The CLI is updating. Wait until it finishes.', 409)
    check(
      !closing && active.get(project) === transition && !transition?.controller.signal.aborted,
      'An agent is already running here.',
      409
    )
    const now = Date.now()
    const chatId = id || randomUUID(),
      turn = randomUUID()
    history().exec('BEGIN IMMEDIATE')
    let chat, turnPermissions
    try {
      if (!id)
        db.prepare(
          'INSERT INTO chats(id,library,project,folder,provider,model,title,updated) VALUES(?,?,?,?,?,?,?,?)'
        ).run(chatId, root, project, cwd, provider, model, text.replace(/\s+/g, ' ').slice(0, 80), now)
      chat = find(project, chatId)
      check(
        chat.folder === cwd && chat.provider === provider,
        'This selection uses a different client or folder. Start a new chat.',
        409
      )
      const previous = db
        .prepare('SELECT id FROM turns WHERE chat=? ORDER BY rowid DESC LIMIT 1')
        .get(chatId)
      if (queuedId) {
        check(first(chatId)?.id === queuedId, 'The next queued message changed.', 409)
        db.prepare('DELETE FROM followups WHERE chat=? AND id=?').run(chatId, queuedId)
      }
      // Another tab can enqueue while the CLI catalog is loading. Check again
      // under the write lock, excluding the follow-up being resumed.
      checkPublishing(project, data.surface)
      check(previous?.id === last, 'Chat changed. Reopen it before sending.', 409)
      db.prepare(
        'INSERT INTO turns(id,chat,message,context,model,effort,error) VALUES(?,?,?,?,?,?,?)'
      ).run(turn, chatId, text, label, model, effort, 'Interrupted. Check your CLI before retrying.')
      db.prepare('UPDATE chats SET updated=?,model=?,effort=? WHERE id=?').run(
        now,
        model,
        effort,
        chatId
      )
      db.prepare('INSERT OR REPLACE INTO chat_routes(chat,selection) VALUES(?,?)').run(chatId, selection)
      if (override)
        db.prepare('INSERT OR REPLACE INTO chat_overrides(chat,choice) VALUES(?,?)').run(
          chatId,
          JSON.stringify(choice)
        )
      else db.prepare('DELETE FROM chat_overrides WHERE chat=?').run(chatId)
      Object.assign(chat, { model, effort })
      turnPermissions = toolPermissions()
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    const next = newRun(turn, chatId, cwd, provider)
    next.allowOverQuota = allowOverQuota
    next.preset = lead.preset
    next.toolPermissions = turnPermissions
    next.token = randomUUID()
    next.review = review
    next.output = project
    if (review && data.surface.noteId)
      next.feedback = p.notes.find(
        (n) => n.id === data.surface.noteId && n.fileId === review.fileId
      )?.text
    next.mode = data.surface.mode
    next.surface = data.surface
    next.storyFormat = data.surface.storyFormat
    next.episode = data.surface.episode
    if (data.surface.publishing) next.publishing = data.surface.files
    next.model = model
    next.revision = p.revision
    active.set(project, next)
    const mcp = mcpConfig(root, project, review)
    if (port && !admin && !data.surface.arc && !data.surface.propose && data.surface.page !== 'arcs')
      next.canva = canva?.forTurn()
    if (port || admin)
      mcp.env = {
        ...mcp.env,
        ...(port && { STORYBENCH_PORT: String(port) }),
        STORYBENCH_TURN: next.token,
        ...(next.canva && { STORYBENCH_CANVA: '1' }),
        STORYBENCH_CHAT_MODE: next.mode,
        ...(next.storyFormat === 'short' && { STORYBENCH_STORY_FORMAT: 'short' }),
        STORYBENCH_CHAT_PAGE: data.surface.arc || data.surface.propose ? 'arcs' : data.surface.page,
        ...(next.mode === 'video' && { STORYBENCH_ITERATION: '1' })
      }
    const prompt =
      instructions +
      '\n' +
      sidebarSupport +
      '\n' +
      thumbnailInstructions(next.canva, next.publishing) +
      (port && !admin ? '\n' + observationInstructions : '') +
      (review ? '\nCall surface_frame for a PNG of this exact selection if useful.' : '') +
      '\n\nCreator request:\n' +
      text
    execute(next, chat, {
      executable,
      cwd,
      env: { ...env, PWD: cwd },
      automatic,
      prompt,
      mcp
    }).catch((e) => console.error('Could not save chat:', e.message))
    return read(project, chatId)
  }
  function close() {
    if (closing) return
    closing = true
    learning.cancel()
    for (const run of active.values()) stop(run)
    if (!active.size) closeHistory()
  }
  return {
    action,
    close,
    setup,
    async refreshPlugins() {
      try {
        return await setup('refresh-plugins', {})
      } catch (error) {
        return [error.message]
      }
    },
    presetState,
    dispatch: pool.dispatch,
    usingArc(project, storyFormat = 'long') {
      return !!active
        .get(project)
        ?.workers.some(
          (job) =>
            job.plan?.arc?.chosen &&
            !job.finished &&
            (job.plan.context.storyFormat ?? 'long') === storyFormat
        )
    },
    busy: () => active.size > 0 || pluginChange || clients.busy.size > 0,
    canPurge: () => !active.size && !learning.busy(),
    purgeProjects(ids) {
      history()
        .prepare(
          "DELETE FROM chats WHERE library=? AND project <> 'library' AND project IN (SELECT value FROM json_each(?))"
        )
        .run(root, JSON.stringify(ids))
    },
    // Save finished work before its files or its project are deleted. Skip a
    // library that has not finished anything.
    async rememberOutputs(changed = false) {
      try {
        const { projects } = await store.list()
        if (changed || projects.some((project) => project.files.some((file) => file.consumed)))
          costs.syncOutputs(projects)
      } catch (error) {
        console.warn('Finished work was not recorded for costs:', error.message)
      }
    },
    async costs({ range = 0, wait } = {}) {
      check([0, 90, 365].includes(range), 'Choose a listed range.')
      if (wait === true) await costs.settled()
      costs.syncOutputs((await store.list()).projects)
      if (wait !== true) costs.refresh()
      return costs.report({ range })
    },
    activity() {
      const running = [...active.keys()]
      return {
        running,
        questions: running.filter((id) => active.get(id).pending[0]?.type === 'question'),
        approvals: running.filter((id) => active.get(id).pending.length)
      }
    },
    connect(value) {
      port = value
    }
  }
}
