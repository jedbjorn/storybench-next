import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { request } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { collectAnswers } from './chat-questions.js'
import { administrative } from './chat-tool-scope.js'
import { runInBackground } from './device-load.js'
import { addTokens, combineUsage, tokenCount, usageSnapshot } from './chat-usage.js'

// Native tools an editorial chat must not use, in OpenCode 2 names. A deny
// rule also removes the tool from OpenCode 2's code mode.
const nativeTools = [
  'shell',
  'edit',
  'read',
  'glob',
  'grep',
  'list',
  'webfetch',
  'websearch',
  'codesearch',
  'browser',
  'skill',
  'external_directory',
  'classify',
  'generate_*',
  'opencode_*'
]
// The older configuration format names some of these differently.
const legacyNames = {
  shell: ['bash', 'shell'],
  edit: ['edit', 'write', 'apply_patch'],
  subagent: ['task']
}

// Actions this launch denies. Worker routing belongs to the desktop preset.
function deniedActions(mcp, ask) {
  return [
    ...(!ask ? ['question'] : []),
    // Automations run later, outside this launch and its approvals.
    ...(mcp ? ['subagent', 'automation_*'] : []),
    ...(administrative(mcp) ? nativeTools : [])
  ]
}

// OpenCode applies session rules after configuration and agent rules, so an
// agent's own allow rule cannot reopen a tool this launch denies.
function sessionRules(mcp, ask) {
  return deniedActions(mcp, ask).map((action) => ({ action, resource: '*', effect: 'deny' }))
}

function configuration(env, cwd, mcp, ask) {
  let current
  try {
    current = JSON.parse(env.OPENCODE_CONFIG_CONTENT || '{}')
    if (!current || typeof current !== 'object' || Array.isArray(current)) throw Error()
  } catch {
    throw Error('Expected JSON in OPENCODE_CONFIG_CONTENT. Check your OpenCode configuration.')
  }
  // Apply the workspace MCP only to this launch. Leave native plugins, accounts,
  // approvals and every other server under the user's control.
  delete current.server
  // OpenCode 2 reads its own format and migrates the older one. It places
  // migrated rules first, so follow the format the user already chose, for
  // permissions and servers separately. Never mix formats within one key.
  const servers = current.mcp?.servers && typeof current.mcp.servers === 'object'
  // `timeout` is valid in both formats and says nothing about the choice.
  const legacyServers = Object.keys(current.mcp ?? {}).some(
    (key) => key !== 'servers' && key !== 'timeout'
  )
  const nativeRules =
    Array.isArray(current.permissions) || (current.permission === undefined && !!servers)
  const nativeServers = !!servers || (!legacyServers && Array.isArray(current.permissions))
  // OpenCode evaluates permission rules in order and the last match wins.
  // Preserve existing rules, including wildcard denials.
  const denied = deniedActions(mcp, ask)
  if (nativeRules) {
    const rules = Array.isArray(current.permissions) ? current.permissions : []
    current.permissions = [
      ...rules.filter((rule) => !denied.includes(rule?.action)),
      ...sessionRules(mcp, ask)
    ]
  } else if (denied.length) {
    const rules =
      typeof current.permission === 'string' ? { '*': current.permission } : { ...current.permission }
    for (const tool of denied.flatMap((action) => legacyNames[action] ?? [action])) {
      delete rules[tool]
      rules[tool] = 'deny'
    }
    current.permission = rules
  }
  if (mcp) {
    const { command, args = [], env: environment = {} } = mcp
    const server = { type: 'local', command: [command, ...args], environment, cwd }
    if (nativeServers) {
      const timeout = { startup: 3600000, catalog: 3600000, execution: 3600000 }
      const servers = { ...current.mcp?.servers, storybench: { ...server, disabled: false, timeout } }
      current.mcp = { ...current.mcp, servers }
    } else
      current.mcp = {
        ...current.mcp,
        storybench: { ...server, enabled: true, timeout: 3600000 }
      }
  }
  return JSON.stringify(current)
}

// The visible message of an expected failure. Model listing reports it to the
// user instead of an empty catalog. Never include provider responses here.
function notice(message) {
  return Object.assign(Error(message), { expose: true })
}

const outdated = () => notice('Update OpenCode to 2.x to use it in Storybench.')

function ready(child, signal) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    let buffer = ''
    function read(chunk) {
      // Some terminals and versions color the line. Match the plain text.
      buffer += chunk.replace(/\x1b\[[0-9;]*m/g, '')
      const match = /^(opencode )?server listening on http:\/\/127\.0\.0\.1:(\d{1,5})\/?\r?\n/m.exec(
        buffer
      )
      if (!match) {
        buffer = buffer.slice(-4096)
        return
      }
      signal.removeEventListener('abort', cancel)
      child.stdout.off('data', read)
      // OpenCode 1.x prefixes the line with its name and speaks another protocol.
      if (match[1]) reject(outdated())
      else resolve(Number(match[2]))
    }
    child.stdout.setEncoding('utf8').on('data', read)
  })
}

// Use direct loopback requests, with no redirects, proxy or long-turn fetch timeout.
function client(port, password, cwd, signal) {
  const authorization = 'Basic ' + Buffer.from('opencode:' + password).toString('base64')
  const location = 'location%5Bdirectory%5D=' + encodeURIComponent(cwd)
  return async function api(path, body, stop = signal, method = body === undefined ? 'GET' : 'POST') {
    // Catalog routes resolve configuration for this production. Sessions keep
    // the directory they were created in.
    const scoped = /^\/api\/(model|agent|provider|location)\b/.test(path)
    const response = await new Promise((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          agent: false,
          port,
          signal: stop,
          method,
          path: path + (scoped ? (path.includes('?') ? '&' : '?') + location : ''),
          headers: {
            authorization,
            accept: path === '/api/event' ? 'text/event-stream' : 'application/json',
            ...(body !== undefined && { 'content-type': 'application/json' })
          }
        },
        resolve
      )
      req.on('error', reject)
      req.end(body === undefined ? undefined : JSON.stringify(body))
    })
    const type = String(response.headers['content-type'] || '')
    response.setEncoding('utf8')
    const stream = path === '/api/event' && response.statusCode === 200
    // Other paths serve the web app. An HTML reply means an older server.
    if (stream ? !/^text\/event-stream\b/i.test(type) : /^text\/html\b/i.test(type)) {
      response.destroy()
      throw outdated()
    }
    if (stream) return response
    let result = ''
    for await (const chunk of response) result += chunk
    let parsed
    if (result.trim() && /\bjson\b/i.test(type))
      try {
        parsed = JSON.parse(result)
      } catch {
        /* reported below */
      }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      // Report only the error class, never its message or provider detail.
      const tag = parsed?._tag
      const error = notice(
        'OpenCode request failed (HTTP ' +
          response.statusCode +
          (/^[\w-]{1,80}$/.test(tag || '') ? ' ' + tag : '') +
          '). Check the session and OpenCode configuration.'
      )
      throw Object.assign(error, { status: response.statusCode })
    }
    if (!result.trim()) return
    if (parsed === undefined) throw Error('Invalid response from OpenCode.')
    return parsed
  }
}

function failure(error) {
  const name = error?.type || error?.name || error?._tag
  return Error(
    'OpenCode could not complete this turn' +
      (/^[\w-]{1,80}$/.test(name || '') ? ' (' + name + ')' : '') +
      '. Check your model and sign-in in OpenCode.'
  )
}

function identifier(id) {
  if (typeof id !== 'string' || !/^[\w-]{1,200}$/.test(id))
    throw Error('Invalid OpenCode session or request ID.')
  return id
}

// OpenCode 2 asks native questions through forms. Offer choice and short text
// fields as questions. Cancel anything else, including external sign-in links.
function formQuestions(form) {
  const fields = form?.fields
  if (!Array.isArray(fields) || !fields.length || fields.length > 20) return
  const questions = []
  for (const field of fields) {
    if (!field || typeof field.key !== 'string' || field.hidden || field.when?.length) return
    const multiple = field.type === 'multiselect'
    if (!multiple && field.type !== 'string') return
    if (!multiple && (field.format || field.pattern || field.minLength || field.maxLength)) return
    const options = field.options ?? []
    if (!Array.isArray(options) || (multiple && !options.length)) return
    if (!options.every((o) => typeof o?.label === 'string' && typeof o.value === 'string')) return
    // Typed answers need explicit permission when a field offers choices.
    const custom = field.custom === true || (!options.length && field.custom !== false)
    const min = multiple ? (field.minItems ?? 1) : 1
    const max = multiple ? (field.maxItems ?? Infinity) : 1
    if (!(min <= max && max >= 1) || (!custom && min > options.length)) return
    // State selection limits up front, so an out-of-range choice is never a surprise.
    const limit =
      multiple && (min > 1 || Number.isFinite(max))
        ? min === max
          ? ' (choose ' + min + ')'
          : Number.isFinite(max)
            ? ' (choose ' + min + '–' + max + ')'
            : ' (choose at least ' + min + ')'
        : ''
    questions.push({
      key: field.key,
      header: field.title || form.title,
      question: (field.description || field.title || '') + limit,
      options,
      multiple,
      min,
      max,
      ...(!custom && { custom: false })
    })
  }
  return questions
}

const skipped = 'The user skipped this question.'

// A form or request can settle elsewhere, for example when it expires.
const settled = (error) => error?.status === 404 || error?.status === 409

async function answerForm(form, api, signal, ask) {
  const base = '/api/session/' + identifier(form?.sessionID) + '/form/' + identifier(form?.id)
  const questions = formQuestions(form)
  let answers = questions && (await collectAnswers(questions, ask, () => !signal.aborted))
  signal.throwIfAborted()
  if (
    answers?.some(
      (values, index) => values.length < questions[index].min || values.length > questions[index].max
    )
  )
    answers = null
  if (answers) {
    const answer = {}
    questions.forEach(({ key, options, multiple }, index) => {
      // Send the native value of a chosen option. Typed answers stay as text.
      const values = answers[index].map(
        (label) => options.find((o) => o.label === label)?.value ?? label
      )
      answer[key] = multiple ? values : values[0]
    })
    try {
      return await api(base + '/reply', { answer })
    } catch (error) {
      // OpenCode rejected the answer, or the form already settled. Cancel it
      // where possible and continue the turn.
      if (error?.status !== 400 && !settled(error)) throw error
    }
  }
  // As with permissions, a message lets the model continue without an answer.
  await api(base + '?message=' + encodeURIComponent(skipped), undefined, signal, 'DELETE').catch(
    (error) => {
      if (!settled(error)) throw error
    }
  )
}

async function permission(props, api, approve, signal, ask) {
  const base = '/api/session/' + identifier(props.sessionID)
  const id = identifier(props.id)
  const action = props.action
  const resources = props.resources
  const title = 'Allow OpenCode to use ' + action + ' once?'
  const detail = JSON.stringify({ resources, metadata: props.metadata, source: props.source }, null, 2)
  let allow = false
  if (
    typeof action === 'string' &&
    action.trim() &&
    (action !== 'question' || !!ask) &&
    !(action === 'skill' && resources?.includes?.('question')) &&
    title.length <= 240 &&
    detail.length <= 24000 &&
    Array.isArray(resources) &&
    resources.every((r) => typeof r === 'string') &&
    approve
  ) {
    try {
      allow = (await approve({ title, detail })) === true
    } catch {
      /* fail closed */
    }
  }
  signal.throwIfAborted()
  // A bare rejection ends the whole turn in OpenCode 2. A message lets the
  // model continue without the action and answer the user.
  await api(
    base + '/permission/' + id + '/reply',
    allow ? { decision: 'once' } : { decision: 'reject', message: 'Storybench declined this request.' }
  ).catch((error) => {
    if (!settled(error)) throw error
  })
}

// OpenCode 2 reports uncached input without cache writes, and visible output
// without reasoning. Storybench input includes the cache and output includes
// reasoning.
function openCodeCounts(tokens, model) {
  if (!tokens) return
  const { input: directInput, reasoning, cache } = tokens
  const cachedInput = cache?.read,
    cacheWrite = cache?.write
  const uncachedInput = addTokens(directInput, cacheWrite)
  const input = addTokens(uncachedInput, cachedInput)
  const output = addTokens(tokens.output, reasoning ?? 0)
  const counts = { directInput, input, uncachedInput, cachedInput, cacheWrite, output, reasoning }
  if (!Object.values(counts).some((value) => tokenCount(value) > 0)) return
  return usageSnapshot({ ...counts, total: addTokens(input, output) }, { model, complete: true })
}

function openCodeUsage(onUsage, selectedModel, onRequest) {
  const models = new Map()
  const steps = []
  function emit(complete) {
    const snapshot = combineUsage(
      steps.map(({ message, tokens }) => openCodeCounts(tokens, models.get(message) ?? selectedModel))
    )
    if (snapshot) onUsage({ ...snapshot, complete: complete && snapshot.complete })
  }
  return {
    started({ assistantMessageID, model }) {
      if (typeof model?.providerID === 'string' && typeof model.id === 'string')
        models.set(assistantMessageID, model.providerID + '/' + model.id)
    },
    // Each step reports its own tokens once. The session totals include
    // earlier turns, so they are never added.
    step({ assistantMessageID, tokens }) {
      if (!tokens) return
      steps.push({ message: assistantMessageID, tokens })
      onRequest?.({
        key: steps.length,
        model: models.get(assistantMessageID) ?? selectedModel,
        at: Date.now(),
        input: tokens.input ?? 0,
        cached: tokens.cache?.read ?? 0,
        write: tokens.cache?.write ?? 0,
        write1h: 0,
        output: (tokens.output ?? 0) + (tokens.reasoning ?? 0)
      })
      emit(false)
    },
    emit
  }
}

function receiver(session, api, signal, handlers) {
  const { approve, onText, onStatus, ask, usage, onActivity, onDiscard, accepted, steers } = handlers
  const sessions = new Set([session])
  const texts = new Map()
  const streamed = new Map()
  const tools = new Map()
  const asked = new Set()
  let retrying = false,
    running = false,
    last
  function remember(map, id, value) {
    if (!map.has(id) && map.size === 512) map.delete(map.keys().next().value)
    map.set(id, value)
  }
  function emit(message, delta) {
    const current = streamed.get(message) ?? { length: 0 }
    // Text from another message in between makes this one impossible to retract.
    if (last !== message && current.length) current.interleaved = true
    current.length += delta.length
    streamed.set(message, current)
    last = message
    onText(delta)
  }
  function text(p, full) {
    const key = p.assistantMessageID + ':' + p.ordinal
    const sent = texts.get(key) ?? ''
    if (full === undefined) {
      texts.set(key, sent + p.delta)
      emit(p.assistantMessageID, p.delta)
      return
    }
    if (!full.startsWith(sent)) {
      if (sent.startsWith(full)) return
      throw Error('OpenCode replaced an earlier part of the reply.')
    }
    texts.set(key, full)
    if (full.length > sent.length) emit(p.assistantMessageID, full.slice(sent.length))
  }
  // A failed step is retried as a new reply. Retract its partial text so the
  // saved reply holds only the final answer.
  function abandon(message) {
    for (const key of texts.keys()) if (key.startsWith(message + ':')) texts.delete(key)
    const current = streamed.get(message)
    streamed.delete(message)
    if (!current?.length) return
    if (onDiscard && last === message && !current.interleaved) onDiscard(current.length)
    else onText('\n\n')
    if (last === message) last = undefined
  }
  // Without execution events, the session record shows whether this turn ended.
  async function finished() {
    const since = accepted()
    if (since === undefined) return
    const info = (await api('/api/session/' + session))?.data
    if (!(info?.time?.idle >= since) || info.time.busy > info.time.idle) return
    if (info.outcome === 'failed') throw failure()
    if (info.outcome === 'interrupted') {
      signal.throwIfAborted()
      throw Error('OpenCode stopped this turn. Send the message again to continue.')
    }
    return true
  }
  // A message sent as the agent finished wakes the session again. Stay for it.
  async function complete() {
    if (await steers?.outstanding()) {
      running = false
      return false
    }
    return true
  }
  return async ({ type, data: p }) => {
    signal.throwIfAborted()
    if (!p || typeof p !== 'object') return
    if (type === 'session.created' && sessions.has(p.parentID) && typeof p.sessionID === 'string')
      sessions.add(p.sessionID)
    const sid = type === 'form.created' ? p.form?.sessionID : p.sessionID
    if (!sessions.has(sid)) return
    if (type === 'permission.asked' || type === 'form.created') {
      const id = type === 'form.created' ? p.form?.id : p.id
      if (asked.has(id)) return
      asked.add(id)
      if (type === 'form.created') await answerForm(p.form, api, signal, ask)
      else await permission(p, api, approve, signal, ask)
      return
    }
    if (sid !== session) return
    switch (type) {
      case 'session.execution.started':
        running = true
        break
      case 'session.inbox.delivered':
        steers?.delivered(p.inboxID)
        break
      case 'session.execution.succeeded':
        return complete()
      case 'session.idle':
        return (running || (await finished())) && complete()
      case 'session.execution.failed':
        throw failure(p.error)
      case 'session.execution.interrupted':
        signal.throwIfAborted()
        throw Error(
          'OpenCode stopped this turn' +
            (/^[\w-]{1,40}$/.test(p.reason || '') ? ' (' + p.reason + ')' : '') +
            '. Send the message again to continue.'
        )
      case 'session.step.started':
        usage?.started(p)
        if (retrying) retrying = false
        break
      case 'session.step.ended':
        usage?.step(p)
        break
      case 'session.step.failed':
        usage?.step(p)
        abandon(p.assistantMessageID)
        break
      case 'session.text.delta':
        if (typeof p.delta === 'string' && p.delta.length) text(p)
        break
      case 'session.text.ended':
        if (typeof p.text === 'string') text(p, p.text)
        break
      case 'session.reasoning.delta':
        if (typeof p.delta === 'string' && p.delta.length) onActivity?.()
        break
      case 'session.tool.input.started':
        if (typeof p.id === 'string') remember(tools, p.id, { name: p.name })
        break
      case 'session.tool.called': {
        const tool = tools.get(p.id) ?? {}
        if (!tool.called) onStatus('Using ' + String(tool.name ?? 'a tool').slice(0, 100))
        remember(tools, p.id, { ...tool, called: true })
        break
      }
      case 'session.tool.input.delta':
      case 'session.tool.progress':
      case 'session.tool.success':
      case 'session.tool.failed':
        onActivity?.()
        break
      case 'session.retry.scheduled':
        if (!retrying) onStatus('OpenCode is retrying')
        retrying = true
        break
      case 'session.status':
        if (p.status?.type === 'retry' && !retrying) onStatus('OpenCode is retrying')
        retrying = p.status?.type === 'retry'
        break
    }
  }
}

// Messages sent during a turn. OpenCode holds each one in the session's inbox
// and delivers it before the next model request.
function steering() {
  const sending = new Set()
  const waiting = new Map()
  const received = new Set()
  let path,
    api,
    closed = false
  return {
    open(client, session) {
      api = client
      path = session
    },
    async send(text) {
      if (closed || !path) return false
      const { promise, resolve } = Promise.withResolvers()
      const request = api(path + '/prompt', { text, delivery: 'steer' }).then(
        (reply) => {
          const id = reply?.data?.id
          // The delivery event can arrive before this response.
          if (closed || !id) resolve(received.has(id))
          else if (received.has(id)) resolve(true)
          else waiting.set(id, resolve)
        },
        () => resolve(false)
      )
      sending.add(request)
      request.finally(() => sending.delete(request))
      return promise
    },
    delivered(id) {
      received.add(id)
      waiting.get(id)?.(true)
      waiting.delete(id)
    },
    async outstanding() {
      while (sending.size) await Promise.all(sending)
      if (!waiting.size) closed = true
      return !closed
    },
    close() {
      closed = true
      for (const resolve of waiting.values()) resolve(false)
      waiting.clear()
    }
  }
}

// Resolve once OpenCode confirms the subscription. The stream has no replay.
function watch(stream, receive) {
  let connect
  const connected = new Promise((resolve) => (connect = resolve))
  const done = (async () => {
    let buffer = ''
    for await (const chunk of stream) {
      const lines = (buffer + chunk).split('\n')
      buffer = lines.pop()
      for (const line of lines) {
        if (!line.startsWith('data:')) continue
        let event
        try {
          event = JSON.parse(line.slice(5))
        } catch {
          // Never echo the event, which can contain private content.
          throw Error('OpenCode sent an invalid event.')
        }
        if (event?.type === 'server.connected') connect()
        else if (await receive(event)) return
      }
    }
    throw Error('OpenCode disconnected before the turn finished.')
  })()
  return { connected: Promise.race([connected, done]), done }
}

async function withOpenCode({ executable, cwd, env = process.env, signal, mcp, ask, background }, run) {
  signal?.throwIfAborted()
  const password = randomBytes(32).toString('hex')
  const lifetime = new AbortController()
  const stop = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
  // Always a private server. Never attach to the background service.
  const child = spawn(executable, ['serve', '--hostname=127.0.0.1', '--port=0'], {
    cwd,
    env: {
      ...env,
      // OpenCode prefers OPENCODE_PASSWORD. Replace both with this launch's.
      OPENCODE_SERVER_USERNAME: 'opencode',
      OPENCODE_PASSWORD: password,
      OPENCODE_SERVER_PASSWORD: password,
      OPENCODE_CONFIG_CONTENT: configuration(env, cwd, mcp, ask)
    },
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    detached: process.platform !== 'win32'
  })
  if (background) runInBackground(child)
  const closed = new Promise((resolve) => {
    child.once('error', (error) => {
      lifetime.abort(error)
      resolve()
    })
    child.once('exit', () => {
      lifetime.abort(notice('OpenCode stopped unexpectedly. Check that it starts with opencode serve.'))
      resolve()
    })
  })
  function kill(how = 'SIGTERM') {
    if (!child.pid) return
    // Signal the whole group even after the leader exits. Its tools and MCP
    // servers can outlive it.
    const exited = child.exitCode !== null || child.signalCode !== null
    try {
      if (process.platform !== 'win32') process.kill(-child.pid, how)
      else if (!exited) child.kill(how)
    } catch {
      /* process group exited */
    }
  }
  const cleanup = () => kill()
  process.once('exit', cleanup)
  try {
    // The first start after an update can migrate OpenCode's data.
    const startup = AbortSignal.timeout(45000)
    const port = await ready(child, AbortSignal.any([stop, startup])).catch((error) => {
      if (startup.aborted && !stop.aborted) throw notice('OpenCode did not start in time.')
      throw error
    })
    return await run(client(port, password, cwd, stop), stop)
  } catch (error) {
    // A dying server breaks its connections before it exits. Report the exit.
    if (!stop.aborted) await Promise.race([closed, delay(300, undefined, { ref: false })])
    stop.throwIfAborted()
    throw error
  } finally {
    lifetime.abort()
    process.removeListener('exit', cleanup)
    kill()
    await Promise.race([closed, delay(1200, undefined, { ref: false })])
    kill('SIGKILL')
  }
}

// Only the public selector fields can cross the boundary. Provider settings,
// API keys, model headers and the contents of variants must stay private.
function catalog(models, preferred) {
  if (!Array.isArray(models)) throw notice('OpenCode returned an invalid model list.')
  const preferredId =
    typeof preferred?.providerID === 'string' && typeof preferred.id === 'string'
      ? preferred.providerID + '/' + preferred.id
      : undefined
  const seen = new Set()
  const result = []
  for (const model of models) {
    if (!model || model.enabled === false || model.status === 'deprecated') continue
    if (model.type !== undefined && model.type !== 'chat') continue
    // The selectable ID. modelID names the upstream model and can repeat.
    const key = model.id
    if (typeof model.providerID !== 'string' || typeof key !== 'string') continue
    const id = model.providerID + '/' + key
    if (seen.has(id)) continue
    seen.add(id)
    const efforts = (Array.isArray(model.variants) ? model.variants : [])
      .filter((variant) => typeof variant?.id === 'string' && variant.id)
      .map((variant) => variant.id)
    const fallback = model.experimental?.defaultVariant
    result.push({
      id,
      name: (typeof model.name === 'string' && model.name) || key,
      efforts,
      ...(preferredId === id && { default: true }),
      ...(efforts.includes(fallback) && { defaultEffort: fallback })
    })
  }
  return result
}

// A new server loads providers in the background, and its first catalog can be
// empty or partial. Wait for the model update that follows the initial load.
// If none arrives, accept a catalog that stays the same between two checks.
async function models(api, stop) {
  const events = watch(await api('/api/event'), ({ type }) => type === 'model.updated')
  let updated = false
  const update = events.done.then(
    () => (updated = true),
    () => {}
  )
  await connection(events)
  // The first request loads the production's configuration and providers.
  const first = await api('/api/model')
  if (!Array.isArray(first?.data)) throw outdated()
  let previous
  for (let waited = 0; !updated && waited < 8000; waited += 250) {
    await Promise.race([update, delay(250, undefined, { ref: false, signal: stop })])
    if (updated || waited % 1500 !== 1250) continue
    const count = (await api('/api/model'))?.data?.length
    if (count && count === previous) break
    previous = count
  }
  const [list, preferred] = await Promise.all([api('/api/model'), api('/api/model/default')])
  return { models: catalog(list?.data, preferred?.data), preferred: preferred?.data }
}

// The subscription confirms itself at once. A server that never does is stuck.
async function connection(events) {
  let timer
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(notice('OpenCode did not open its event stream.')), 15000)
  })
  try {
    await Promise.race([events.connected, timeout])
  } finally {
    clearTimeout(timer)
  }
}

export async function openCodeModels({ executable, env, cwd, signal }) {
  const timeout = AbortSignal.timeout(60000)
  try {
    return await withOpenCode(
      { executable, env, cwd, signal: signal ? AbortSignal.any([signal, timeout]) : timeout },
      async (api, stop) => (await models(api, stop)).models
    )
  } catch (error) {
    // A timeout is not a missing model list. A user's cancellation stays one.
    if (error?.name === 'TimeoutError')
      throw notice('OpenCode took too long to list models. Refresh to try again.')
    throw error
  }
}

// Compare resolved paths. A missing folder is a different project, and its
// path stays out of the error.
function sameDirectory(directory, cwd) {
  try {
    return typeof directory === 'string' && realpathSync(directory) === realpathSync(cwd)
  } catch {
    return false
  }
}

export async function runOpenCode(options) {
  const {
    cwd,
    model,
    effort,
    sessionId,
    prompt,
    onText,
    onSession,
    onStatus,
    approve,
    signal,
    onUsage,
    onRequest,
    onActivity
  } = options
  signal?.throwIfAborted()
  const selected = model && /^([^/\s]+)\/(\S+)$/.exec(model)
  if (model && !selected) throw Error('Use provider/model for an OpenCode model.')
  // Without a variant, OpenCode returns to the model's native default.
  const choice = selected && {
    providerID: selected[1],
    id: selected[2],
    ...(effort && { variant: effort })
  }
  onStatus('Starting OpenCode')
  return withOpenCode(options, async (api, stop) => {
    let active, usage, events
    const steers = steering()
    try {
      if (options.automatic && selected) {
        // The picker inspects the home profile. A production can have a
        // different OpenCode account. Check before creating the session.
        const { models: available, preferred } = await models(api, stop)
        const sameProvider = preferred?.providerID
          ? preferred.providerID === selected[1]
          : available.every((m) => m.id.startsWith(selected[1] + '/'))
        if (!sameProvider || !available.some((m) => m.id === model))
          throw Error(
            'OpenCode has different models or providers in this production. Check Main chat in Edit presets before sending.'
          )
      }
      // Session rules carry this launch's denials past agent-level allow rules.
      // The chat mode can change between turns, so resumed sessions get them again.
      const permissions = sessionRules(options.mcp, options.ask)
      const session = (
        sessionId
          ? await api('/api/session/' + identifier(sessionId))
          : await api('/api/session', {
              title: 'Storybench',
              location: { directory: cwd },
              permissions,
              ...(choice && { model: choice })
            })
      )?.data
      const id = identifier(session?.id)
      if (!sameDirectory(session.location?.directory, cwd) || (sessionId && sessionId !== id))
        throw Error('OpenCode session belongs to a different project.')
      if (sessionId) await api('/api/session/' + id, { permissions }, stop, 'PATCH')
      onSession(id)
      // A resumed session keeps its last model unless this turn chooses one.
      if (sessionId && choice) await api('/api/session/' + id + '/model', { model: choice })
      if (onUsage) usage = openCodeUsage(onUsage, model, onRequest)
      let accepted
      const receive = receiver(id, api, stop, {
        approve,
        onText,
        onStatus,
        ask: options.ask,
        usage,
        onActivity,
        onDiscard: options.onDiscard,
        steers,
        accepted: () => accepted
      })
      // The event stream has no replay. Subscribe before sending the prompt.
      events = watch(await api('/api/event'), receive)
      await connection(events)
      onStatus('Thinking')
      active = '/api/session/' + id
      // OpenCode runs on this machine and stamps the session with the same clock.
      accepted = Date.now()
      await Promise.race([api(active + '/prompt', { text: prompt }), events.done])
      steers.open(api, active)
      options.onSteerable?.(steers.send)
      await events.done
      usage?.emit(true)
      active = null
    } catch (error) {
      usage?.emit(false)
      if (active) await api(active + '/interrupt', {}, AbortSignal.timeout(1200)).catch(() => {})
      throw error
    } finally {
      steers.close()
    }
  })
}
