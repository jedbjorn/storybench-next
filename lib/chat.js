// The CLI owns its conversation. Only the visible messages, provider's resume
// token and the current production binding belong in our local history.
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { accessSync, constants, lstatSync, mkdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { check, checkedPath } from './storage-files.js'
import { runtimeEnv } from './platform.js'
import { mcpConfig } from './agents.js'
import { clientManager, validModel, validEffort } from './chat-clients.js'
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
  const dirs = [
    ...(env.PATH || '').split(path.delimiter),
    ...[
      '.local/bin',
      '.opencode/bin',
      '.bun/bin',
      '.npm-global/bin',
      '.volta/bin',
      '.nvm/current/bin'
    ].map((x) => path.join(homedir(), x))
  ]
  env.PATH = [...new Set(dirs.filter((dir) => path.isAbsolute(dir)))].join(path.delimiter)
  return env
}

export function discover(env = agentEnv()) {
  return Object.entries(providers).map(([id, { name }]) => {
    for (const dir of env.PATH.split(path.delimiter)) {
      if (!path.isAbsolute(dir)) continue
      const executable = path.join(dir, id)
      try {
        accessSync(executable, constants.X_OK)
        if (statSync(executable).isFile()) return { id, name, executable }
      } catch {
        /* not installed here */
      }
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
    CREATE INDEX IF NOT EXISTS thread ON turns(chat);`)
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

function stop(run) {
  run.controller.abort()
  for (const approval of [...run.pending]) approval.answer(false)
}

function request(run, { title, detail }) {
  if (
    run.controller.signal.aborted ||
    typeof title !== 'string' ||
    typeof detail !== 'string' ||
    !title ||
    title.length > 240 ||
    detail.length > 24000 ||
    run.pending.length >= 12
  )
    return Promise.resolve(false)
  return new Promise((resolve) => {
    const item = {
      id: randomUUID(),
      title,
      detail,
      answer(allow) {
        clearTimeout(timer)
        run.pending = run.pending.filter((x) => x !== item)
        run.version++
        resolve(allow)
      }
    }
    const timer = setTimeout(() => item.answer(false), 5 * 60 * 1000)
    run.pending.push(item)
    run.version++
  })
}

export function chatService(store, { home = homedir(), env = agentEnv(), runAgent, listModels } = {}) {
  const clients = clientManager({ home, env, listModels })
  const active = new Map()
  let db,
    closing = false
  const root = store.root
  const history = () => (db ??= openHistory(home))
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
      approval: run.pending[0],
      version: run.version
    }
    const result = { threads, current, live }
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
        .prepare('SELECT id,reply,error FROM turns WHERE chat=? AND id=?')
        .all(current, lastId)
    else Object.assign(result, messages(current))
    const last = result.turns.at(-1)
    if (run?.chat === current && last?.id === run.id) {
      last.reply = run.reply
      last.error = null
    }
    if (delta) result.delta = result.turns.pop()
    if (delta) delete result.turns
    return result
  }

  function messages(chat, before = null) {
    const turns = db
      .prepare(
        `SELECT id,message,context,model,effort,reply,error FROM turns WHERE chat=?
      AND (? IS NULL OR rowid < (SELECT rowid FROM turns WHERE id=? AND chat=?))
      ORDER BY rowid DESC LIMIT 41`
      )
      .all(chat, before, before, chat)
    return { turns: turns.slice(0, 40).reverse(), older: turns.length > 40 }
  }
  async function execute(run, chat, input) {
    const { signal } = run.controller
    let error = null
    try {
      await (runAgent || providers[chat.provider].run)({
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
        approve: (question) => request(run, question)
      })
      if (!run.reply.trim()) error = 'The agent returned no text. Check its login and model in Terminal.'
    } catch (e) {
      error = String(e.message || 'The agent stopped unexpectedly.').slice(0, 1500)
    } finally {
      if (signal.aborted && run.reply.length <= 512000) error = 'Stopped'
      stop(run)
      try {
        db.prepare('UPDATE turns SET reply=?,error=? WHERE id=?').run(run.reply, error, run.id)
      } finally {
        active.delete(chat.project)
        if (closing && !active.size) db.close()
      }
    }
  }

  async function action(project, data) {
    check(typeof project === 'string' && !!project, 'Choose a production.')
    const run = active.get(project)
    if (data.action === 'catalog' || data.action === 'update-client') {
      const client = discover(env).find((x) => x.id === data.provider)
      check(client?.executable, 'CLI not found. Check the installation and reopen chat.')
      if (data.action === 'catalog') return clients.inspect(client, data.refresh === true)
      check(
        data.confirm === true && ![...active.values()].some((t) => t.provider === client.id),
        'Finish active chats for this client before updating.',
        409
      )
      return clients.update(client, data.stamp)
    }
    if (data.action === 'read')
      return { ...read(project, data.id, data.since), providers: discover(env) }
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
    if (['stop', 'approve'].includes(data.action)) {
      check(run && data.turn === run.id, 'This turn has ended.', 409)
      if (data.action === 'stop') {
        run.status = 'Stopping…'
        stop(run)
      } else {
        const approval = run.pending[0]
        check(approval && approval.id === data.request, 'This request has expired.', 409)
        approval.answer(data.allow === true)
      }
      return { ok: true }
    }
    const p = await store.get(project)
    const cwd = checkedPath(root, p.folder)
    const { brief, label, review } = handoff(p, cwd, data.surface)
    if (data.action === 'brief') return { brief }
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
    check(!clients.busy.has(provider), 'The CLI is updating. Wait until it finishes.', 409)
    check(!closing && !active.has(project), 'This production already has a running agent.', 409)
    const now = Date.now()
    const chatId = id || randomUUID(),
      turn = randomUUID()
    history().exec('BEGIN IMMEDIATE')
    let chat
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
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    const next = {
      id: turn,
      provider,
      chat: chatId,
      controller: new AbortController(),
      pending: [],
      version: 0,
      status: 'Working…',
      reply: ''
    }
    active.set(project, next)
    const prompt =
      brief +
      (review ? '\nCall surface_frame for a PNG of this exact selection if useful.' : '') +
      '\n\nCreator request:\n' +
      text
    execute(next, chat, {
      executable,
      cwd,
      env: { ...env, PWD: cwd },
      prompt,
      mcp: mcpConfig(root, project, review)
    }).catch((e) => console.error('Could not save chat:', e.message))
    return read(project, chatId)
  }
  function close() {
    closing = true
    for (const run of active.values()) stop(run)
    if (!active.size) db?.close()
  }
  return { action, close }
}
