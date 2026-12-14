// The CLI owns its conversation. Only the visible messages, provider's resume
// token and the current production binding belong in our local history.
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { check, checkedPath } from './storage-files.js'
import { executable, runtimeEnv, windowsEnvValue } from './platform.js'
import { mcpConfig } from './agents.js'
import { clientManager, validModel, validEffort } from './chat-clients.js'
import { ask, answer, sidebarSupport } from './questions.js'
import { workerPool, routingPrompt } from './workers.js'
import { delegationService } from './delegation.js'
import { handoff } from './chat-context.js'

const providers = {
  codex: { name: 'Codex', run: async (input) => (await import('./chat-codex.js')).runCodex(input) },
  claude: {
    name: 'Claude Code',
    run: async (input) => (await import('./chat-claude.js')).runClaude(input)
  },
  opencode: {
    name: 'OpenCode',
    run: async (input) => (await import('./chat-opencode.js')).runOpenCode(input)
  }
}

function agentEnv() {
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
    CREATE TABLE IF NOT EXISTS chat_preferences (
      library TEXT PRIMARY KEY, tool_permissions TEXT NOT NULL CHECK (tool_permissions IN ('allow', 'ask'))
    );`)
  return db
}
const send = z.strictObject({
  action: z.literal('send'),
  id: z.string().uuid().optional(),
  last: z.string().uuid().optional(),
  provider: z.enum(['claude', 'codex', 'opencode']),
  model: z.string().trim().refine(validModel).default(''),
  effort: z.string().trim().refine(validEffort).default(''),
  text: z.string().trim().min(1).max(24000),
  surface: z.unknown()
})
const permissions = z.strictObject({
  action: z.literal('set-permissions'),
  toolPermissions: z.enum(['allow', 'ask'])
})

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

export function chatService(store, { home = homedir(), env = agentEnv(), runAgent, listModels } = {}) {
  const clients = clientManager({ home, env, listModels })
  const active = new Map()
  const available = () => discover(env)
  const policy = delegationService({ store, home, discover: available, inspect: clients.inspect })
  let port,
    pluginChange = false
  const invoke = (id, input) => (runAgent || providers[id].run)(input)
  const pool = workerPool({
    store,
    env,
    policy,
    clients,
    active,
    discover: available,
    invoke,
    request,
    getPort: () => port,
    closing: () => closing || pluginChange,
    external: { start: startExternal, done: finishExternal }
  })
  async function setup(op, data) {
    if (op === 'delegation') return policy.action(data)
    const changes = data.action !== 'status'
    check(
      !pluginChange && (!changes || (!active.size && !clients.busy.size)),
      'Finish active work before changing plugins.',
      409
    )
    if (changes) pluginChange = true
    try {
      const { pluginSetup } = await import('./plugin-setup.js')
      return await pluginSetup({ root, home, env, clients: available() }, data)
    } finally {
      if (changes) pluginChange = false
    }
  }
  let db,
    closing = false
  const root = store.root
  const history = () => (db ??= openHistory(home))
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
      workers: []
    }
  }
  function startExternal(project, cwd, session, task) {
    const chat = randomUUID(),
      id = randomUUID(),
      run = newRun(id, chat, cwd, 'external')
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
    complete(project, run, run.controller.signal.aborted ? 'Stopped' : null)
  }
  function complete(project, run, error) {
    try {
      if (run.questions.length)
        db.prepare('INSERT INTO exchanges(turn,questions) VALUES(?,?)').run(
          run.id,
          JSON.stringify(run.questions)
        )
      if (run.workers.length)
        db.prepare('INSERT INTO work_reports(turn,workers) VALUES(?,?)').run(
          run.id,
          JSON.stringify(pool.workers(run))
        )
      db.prepare('UPDATE turns SET reply=?,error=? WHERE id=?').run(run.reply, error, run.id)
    } finally {
      active.delete(project)
      if (closing && !active.size) db.close()
    }
  }
  function reports(row) {
    if (row.questions) row.questions = JSON.parse(row.questions)
    else delete row.questions
    if (row.workers) row.workers = JSON.parse(row.workers)
    else delete row.workers
    return row
  }
  function find(project, id) {
    const row = history()
      .prepare('SELECT * FROM chats WHERE library=? AND project=? AND id=?')
      .get(root, project, id)
    check(row, 'Chat not found for this production.', 404)
    return row
  }
  function read(project, id, since) {
    const run = active.get(project)
    const threads = history()
      .prepare(
        'SELECT id,provider,model,effort,title,updated FROM chats WHERE library=? AND project=? ORDER BY updated DESC'
      )
      .all(root, project)
    const current = id === undefined ? (run?.chat ?? threads[0]?.id) : id
    if (current) find(project, current)
    const live = run && {
      chat: run.chat,
      id: run.id,
      status: run.status,
      started: run.started,
      ...(run.pending[0]?.type === 'question'
        ? { question: run.pending[0] }
        : { approval: run.pending[0] }),
      version: run.version
    }
    const queue = current
      ? db
          .prepare('SELECT id,text,context,issue FROM followups WHERE chat=? ORDER BY rowid')
          .all(current)
      : []
    const result = {
      threads,
      current,
      live,
      queue,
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
    const lastId = db
      .prepare('SELECT id FROM turns WHERE chat=? ORDER BY rowid DESC LIMIT 1')
      .get(current)?.id
    const base = current + '/' + lastId + '/'
    result.key = base + [run?.id, run?.version].join('/')
    if (since === result.key) return result
    const delta = typeof since === 'string' && since.startsWith(base)
    if (delta)
      result.turns = db
        .prepare(
          'SELECT id,reply,error,workers,questions FROM turns LEFT JOIN work_reports ON work_reports.turn=id LEFT JOIN exchanges ON exchanges.turn=id WHERE chat=? AND id=?'
        )
        .all(current, lastId)
    else Object.assign(result, messages(current))
    const last = result.turns.at(-1)
    if (run?.chat === current && last?.id === run.id) {
      last.questions = run.questions.slice()
      last.workers = pool.workers(run)
      last.reply = run.reply
      last.error = null
    } else if (delta && last) reports(last)
    if (delta) result.delta = result.turns.pop()
    if (delta) delete result.turns
    return result
  }

  function messages(chat, before = null) {
    const turns = db
      .prepare(
        `SELECT id,message,context,model,effort,reply,error,workers,questions FROM turns LEFT JOIN work_reports ON work_reports.turn=id LEFT JOIN exchanges ON exchanges.turn=id WHERE chat=?
      AND (? IS NULL OR turns.rowid < (SELECT rowid FROM turns WHERE id=? AND chat=?))
      ORDER BY turns.rowid DESC LIMIT 41`
      )
      .all(chat, before, before, chat)
    return { turns: turns.slice(0, 40).reverse().map(reports), older: turns.length > 40 }
  }
  async function execute(run, chat, input) {
    const { signal } = run.controller
    let error = null
    try {
      await invoke(chat.provider, {
        ...input,
        signal,
        sessionId: chat.session || undefined,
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
        onSession(id) {
          if (!signal.aborted && typeof id === 'string' && id.length <= 512 && id.length)
            db.prepare('UPDATE chats SET session=? WHERE id=?').run(id, chat.id)
        },
        onStatus(status) {
          run.status = String(status).slice(0, 200)
          run.version++
        },
        ask: (question) => ask(run, question),
        approve: (question) => request(run, question, { tool: true })
      })
      if (!run.reply.trim()) error = 'The agent returned no text. Check its login and model in Terminal.'
    } catch (e) {
      error = String(e.message || 'The agent stopped unexpectedly.').slice(0, 1500)
    } finally {
      if (run.workers.length) await pool.finish(run, !!error || signal.aborted)
      if (signal.aborted && run.reply.length <= 512000) error = 'Stopped'
      stop(run)
      complete(chat.project, run, error)
      if (!closing && !error && !isQuestion(run.reply)) {
        const queued = first(chat.id)
        if (!queued) return
        // Hold the production while revalidating the queued selection. Stop
        // must also work during a slow CLI lookup between consecutive turns.
        const transition = {
          ...run,
          ending: true,
          controller: new AbortController(),
          status: 'Preparing follow-up',
          version: run.version + 1
        }
        active.set(chat.project, transition)
        try {
          await resume(chat.project, chat.id, queued, {}, transition)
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
            if (closing && !active.size) db.close()
          }
        }
      }
    }
  }

  function first(id) {
    return history().prepare('SELECT * FROM followups WHERE chat=? ORDER BY rowid LIMIT 1').get(id)
  }
  async function resume(project, id, queued, overrides = {}, transition) {
    const chat = find(project, id)
    const last = db.prepare('SELECT id FROM turns WHERE chat=? ORDER BY rowid DESC LIMIT 1').get(id).id
    return action(
      project,
      {
        action: 'send',
        id,
        last,
        provider: chat.provider,
        model: overrides.model ?? chat.model,
        effort: overrides.effort ?? chat.effort,
        text: queued.text,
        surface: JSON.parse(queued.surface)
      },
      queued.id,
      transition
    )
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
      return resume(project, data.id, queued, data)
    }
    if (data.action === 'catalog' || data.action === 'update-client') {
      const client = discover(env).find((x) => x.id === data.provider)
      check(client?.executable, 'CLI not found. Check the installation and reopen chat.')
      if (data.action === 'catalog') return clients.inspect(client, data.refresh === true)
      check(
        data.confirm === true &&
          !pluginChange &&
          !pool.busy(client.id) &&
          ![...active.values()].some((t) => t.provider === client.id),
        'Finish active chats for this client before updating.',
        409
      )
      return clients.update(client, data.stamp)
    }
    if (data.action === 'read')
      return { ...read(project, data.id, data.since), providers: discover(env) }
    if (data.action === 'set-permissions') {
      const parsed = permissions.safeParse(data)
      check(parsed.success, 'Choose Allow or Ask for tool permissions.')
      await store.get(project)
      check(!closing, 'Storybench is shutting down.')
      history()
        .prepare(
          'INSERT INTO chat_preferences(library,tool_permissions) VALUES(?,?) ON CONFLICT(library) DO UPDATE SET tool_permissions=excluded.tool_permissions'
        )
        .run(root, parsed.data.toolPermissions)
      return { toolPermissions: parsed.data.toolPermissions }
    }
    if (data.action === 'older') {
      find(project, data.id)
      return messages(data.id, data.before)
    }
    if (data.action === 'delete') {
      find(project, data.id)
      check(run?.chat !== data.id, 'Stop the agent before deleting this chat.', 409)
      db.prepare('DELETE FROM chats WHERE id=?').run(data.id)
      return read(project)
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
    const p = await store.get(project)
    check(!closing, 'Storybench is shutting down.')
    const cwd = checkedPath(root, p.folder)
    const { brief, label, review } = handoff(p, cwd, data.surface)
    if (data.action === 'queue') {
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
      db.prepare('INSERT INTO followups(id,chat,text,context,surface) VALUES(?,?,?,?,?)').run(
        randomUUID(),
        id,
        text.trim(),
        label,
        JSON.stringify(data.surface)
      )
      return read(project, id)
    }
    const settings = await policy.read(project)
    const routing =
      settings.configured && settings.policy.mode !== 'off' ? await policy.plan(project) : settings
    const instructions = brief + routingPrompt(routing)
    if (data.action === 'brief') return { brief: instructions }
    const parsed = send.safeParse(data)
    check(parsed.success, 'Check the agent, model and message. Use up to 24,000 characters.')
    const { provider, model, effort, text, id, last } = parsed.data
    const client = discover(env).find((x) => x.id === provider)
    const { executable } = client
    check(executable, 'Install this CLI and restart Storybench, or copy context for an external agent.')
    if (effort) {
      const info = await clients.inspect(client)
      const current = info.models.find((x) => (model ? x.id === model : x.default))
      check(
        current?.efforts.includes(effort),
        'That effort is unavailable. Refresh model settings and choose a current option.',
        409
      )
    }
    check(!pluginChange, 'Finish plugin setup first.', 409)
    check(!clients.busy.has(provider), 'The CLI is updating. Wait until it finishes.', 409)
    check(
      !closing && active.get(project) === transition && !transition?.controller.signal.aborted,
      'This production already has a running agent.',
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
        'Start a new chat for this agent or folder.'
      )
      const previous = db
        .prepare('SELECT id FROM turns WHERE chat=? ORDER BY rowid DESC LIMIT 1')
        .get(chatId)
      if (queuedId) {
        check(first(chatId)?.id === queuedId, 'The next queued message changed.', 409)
        db.prepare('DELETE FROM followups WHERE chat=? AND id=?').run(chatId, queuedId)
      }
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
      Object.assign(chat, { model, effort })
      turnPermissions = toolPermissions()
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    const next = newRun(turn, chatId, cwd, provider)
    next.toolPermissions = turnPermissions
    next.token = randomUUID()
    next.review = review
    active.set(project, next)
    const mcp = mcpConfig(root, project, review)
    if (port) mcp.env = { ...mcp.env, STORYBENCH_PORT: String(port), STORYBENCH_TURN: next.token }
    const prompt =
      instructions +
      '\n' +
      sidebarSupport +
      (review ? '\nCall surface_frame for a PNG of this exact selection if useful.' : '') +
      '\n\nCreator request:\n' +
      text
    execute(next, chat, {
      executable,
      cwd,
      env: { ...env, PWD: cwd },
      prompt,
      mcp
    }).catch((e) => console.error('Could not save chat:', e.message))
    return read(project, chatId)
  }
  function close() {
    if (closing) return
    closing = true
    for (const run of active.values()) stop(run)
    if (!active.size) db?.close()
  }
  return {
    action,
    close,
    setup,
    dispatch: pool.dispatch,
    busy: () => active.size > 0 || pluginChange || clients.busy.size > 0,
    questions() {
      return [...active].filter(([, run]) => run.pending[0]?.type === 'question').map(([id]) => id)
    },
    approvals() {
      return [...active].filter(([, run]) => run.pending.length).map(([id]) => id)
    },
    connect(value) {
      port = value
    },
    async configured() {
      try {
        return (await policy.read()).configured
      } catch {
        return false
      }
    }
  }
}
