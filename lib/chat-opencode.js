import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { request } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { collectAnswers } from './chat-questions.js'
import { administrative } from './chat-tool-scope.js'
import { addTokens, combineUsage, tokenCount, usageSnapshot } from './chat-usage.js'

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
  current.server = { ...current.server, mdns: false, hostname: '127.0.0.1' }
  // OpenCode evaluates permission rules in order. Preserve existing rules,
  // including wildcard denials. Worker routing belongs to the desktop preset.
  if (mcp || !ask) {
    const rules =
      typeof current.permission === 'string' ? { '*': current.permission } : { ...current.permission }
    if (!ask) delete rules.question
    if (mcp) delete rules.task
    current.permission = { ...rules, ...(!ask && { question: 'deny' }), ...(mcp && { task: 'deny' }) }
    if (administrative(mcp)) {
      for (const tool of [
        'bash',
        'edit',
        'write',
        'apply_patch',
        'read',
        'glob',
        'grep',
        'list',
        'webfetch',
        'websearch',
        'codesearch',
        'skill',
        'external_directory'
      ]) {
        delete current.permission[tool]
        current.permission[tool] = 'deny'
      }
    }
  }
  if (mcp) {
    const { command, args = [], env: environment = {} } = mcp
    current.mcp = {
      ...current.mcp,
      storybench: {
        type: 'local',
        enabled: true,
        timeout: 3600000,
        command: [command, ...args],
        environment,
        cwd
      }
    }
  }
  return JSON.stringify(current)
}

function ready(child, signal) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    let buffer = ''
    function read(chunk) {
      buffer += chunk
      const match = /^opencode server listening on http:\/\/127\.0\.0\.1:(\d{1,5})\r?\n/m.exec(buffer)
      if (!match) {
        buffer = buffer.slice(-4096)
        return
      }
      signal.removeEventListener('abort', cancel)
      child.stdout.off('data', read)
      resolve(Number(match[1]))
    }
    child.stdout.setEncoding('utf8').on('data', read)
  })
}

// Use direct loopback requests, with no redirects, proxy or long-turn fetch timeout.
function client(port, password, cwd, signal) {
  const authorization = 'Basic ' + Buffer.from('opencode:' + password).toString('base64')
  return async function api(path, body, stop = signal) {
    const response = await new Promise((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          agent: false,
          port,
          signal: stop,
          method: body === undefined ? 'GET' : 'POST',
          path: path + '?directory=' + encodeURIComponent(cwd),
          headers: { authorization, 'content-type': 'application/json' }
        },
        resolve
      )
      req.on('error', reject)
      req.end(JSON.stringify(body))
    })
    if (response.statusCode < 200 || response.statusCode >= 300) {
      response.destroy()
      throw Error(
        'OpenCode request failed (HTTP ' +
          response.statusCode +
          '). Check the session and OpenCode configuration.'
      )
    }
    response.setEncoding('utf8')
    if (path === '/event') return response
    let result = ''
    for await (const chunk of response) result += chunk
    if (!result.trim()) return
    try {
      return JSON.parse(result)
    } catch {
      throw Error('Invalid response from OpenCode.')
    }
  }
}

function failure(error) {
  const name = error?.name || error?._tag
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

async function permission(type, props, api, approve, signal, ask) {
  const v2 = type.includes('.v2.')
  const base = v2 ? '/api/session/' + identifier(props.sessionID) : ''
  const id = identifier(props.id)
  if (type.startsWith('question.')) {
    const answers = await collectAnswers(props.questions, ask, () => !signal.aborted)
    signal.throwIfAborted()
    // Both protocol versions accept only an empty body on rejection.
    const path = base + '/question/' + id
    if (answers) await api(path + '/reply', { answers })
    else await api(path + '/reject', {})
    return
  }
  const action = props.permission ?? props.action
  const resources = props.patterns ?? props.resources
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
  await api(base + '/permission/' + id + '/reply', { reply: allow ? 'once' : 'reject' })
}

function openCodeCounts(tokens, model) {
  if (!tokens) return
  const { input: directInput, reasoning, cache } = tokens
  const cachedInput = cache?.read,
    cacheWrite = cache?.write
  const uncachedInput = addTokens(directInput, cacheWrite)
  const input = addTokens(uncachedInput, cachedInput)
  const total = tokenCount(tokens.total)
  const combinedOutput = addTokens(tokens.output, reasoning)
  // Versions of OpenCode have reported output both with and without reasoning.
  // A reported total can identify the latter without counting reasoning twice.
  const excludesReasoning = total !== undefined && total === addTokens(input, combinedOutput)
  const output = excludesReasoning ? combinedOutput : tokens.output
  const uncertainOutput =
    !excludesReasoning && reasoning > 0 && (total === undefined || total !== addTokens(input, output))
  const counts = { directInput, input, uncachedInput, cachedInput, cacheWrite, output, reasoning }
  if (!Object.values(counts).some((value) => tokenCount(value) > 0) && !total) return
  return {
    ...usageSnapshot({ ...counts, total: total ?? addTokens(input, output) }, { model, complete: true }),
    ...(uncertainOutput && { partial: total === undefined ? ['output', 'total'] : ['output'] })
  }
}

function openCodeUsage(onUsage, selectedModel) {
  const messages = new Map()
  const started = Date.now()
  function emit(complete) {
    const snapshot = combineUsage(
      [...messages.values()].flatMap(({ info, steps }) => {
        const model =
          info.providerID && info.modelID ? info.providerID + '/' + info.modelID : selectedModel
        if (steps.size) return [...steps.values()].map((tokens) => openCodeCounts(tokens, model))
        return [openCodeCounts(info.tokens, model)]
      })
    )
    if (snapshot) onUsage({ ...snapshot, complete: complete && snapshot.complete })
  }
  return {
    message(info) {
      if (info.role !== 'assistant' || !info.id || info.time?.created < started) return
      const current = messages.get(info.id) ?? { steps: new Map() }
      current.info = info
      messages.set(info.id, current)
    },
    part(part) {
      const message = messages.get(part.messageID)
      if (message && part.type === 'step-finish' && part.id) {
        // The same native part can appear in both SSE and the final reply.
        message.steps.set(part.id, part.tokens)
        emit(false)
      }
    },
    emit
  }
}

function receiver(session, api, approve, signal, onText, onStatus, ask, usage, onActivity) {
  const sessions = new Set([session])
  const assistants = new Set()
  const parts = new Map()
  const progress = new Map()
  const asked = new Set()
  let retrying = false
  function remember(id, state) {
    if (!progress.has(id) && progress.size === 512) progress.delete(progress.keys().next().value)
    progress.set(id, state)
  }
  function update(part, live) {
    if (!assistants.has(part.messageID)) return
    if (part.type === 'reasoning' && onActivity && live) {
      const previous = progress.get(part.id)?.length ?? 0
      const length = typeof part.text === 'string' ? part.text.length : 0
      remember(part.id, { kind: 'reasoning', length: Math.max(length, previous) })
      if (length > previous) onActivity()
      return
    }
    if (part.type === 'tool' && live) {
      const state = part.state
      const status = state?.status
      const previous = progress.get(part.id)
      const done = status === 'completed' || status === 'error'
      if (!status || previous?.done || (previous?.status === 'running' && status === 'pending')) return
      const content = status === 'pending' ? state.raw : state.metadata?.output
      const length = typeof content === 'string' ? content.length : 0
      const changed = status !== previous?.status
      const before = changed ? 0 : previous.length
      remember(part.id, { status, done, length: Math.max(length, before) })
      if (status === 'running' && changed) onStatus('Using ' + String(part.tool).slice(0, 100))
      else if (done || length > before) onActivity?.()
      return
    }
    if (part.type !== 'text' || part.synthetic || part.ignored) return
    const text = part.text ?? ''
    const sent = parts.get(part.id) ?? ''
    if (!text.startsWith(sent)) {
      if (sent.startsWith(text)) return
      throw Error('OpenCode replaced an earlier part of the reply.')
    }
    parts.set(part.id, text)
    if (text.length > sent.length) onText(text.slice(sent.length))
  }
  return async ({ type, properties, data }, live = true) => {
    signal.throwIfAborted()
    const p = properties ?? data
    if (!p) return
    if ((type === 'session.created' || type === 'session.updated') && sessions.has(p.info?.parentID))
      sessions.add(p.info.id)
    const sid = p.sessionID ?? p.info?.sessionID ?? p.part?.sessionID
    if (!sessions.has(sid)) return
    if (/^(permission|question)(\.v2)?\.asked$/.test(type)) {
      if (asked.has(p.id)) return
      asked.add(p.id)
      await permission(type, p, api, approve, signal, ask)
      return
    }
    if (sid !== session) return
    switch (type) {
      case 'session.idle':
        return true
      case 'session.error':
        throw failure(p.error)
      case 'message.updated':
        usage?.message(p.info)
        if (p.info.role === 'assistant' && !p.info.summary) {
          if (p.info.error) throw failure(p.info.error)
          assistants.add(p.info.id)
        }
        break
      case 'message.part.updated':
        usage?.part(p.part)
        update(p.part, live)
        break
      case 'message.part.delta':
        if (
          p.field === 'text' &&
          typeof p.delta === 'string' &&
          p.delta.length &&
          assistants.has(p.messageID)
        ) {
          if (parts.has(p.partID)) {
            parts.set(p.partID, parts.get(p.partID) + p.delta)
            onText(p.delta)
          } else if (live && onActivity && progress.get(p.partID)?.kind === 'reasoning') {
            progress.get(p.partID).length += p.delta.length
            onActivity()
          }
        }
        break
      case 'session.status':
        if (p.status?.type === 'retry' && !retrying) onStatus('OpenCode is retrying')
        retrying = p.status?.type === 'retry'
        break
    }
  }
}

async function watch(stream, receive) {
  let buffer = ''
  for await (const chunk of stream) {
    const lines = (buffer + chunk).split('\n')
    buffer = lines.pop()
    for (const line of lines) {
      if (!line.startsWith('data:')) continue
      const data = JSON.parse(line.slice(5))
      if (await receive(data.payload ?? data)) return
    }
  }
  throw Error('OpenCode disconnected before the turn finished.')
}

async function withOpenCode({ executable, cwd, env = process.env, signal, mcp, ask }, run) {
  signal?.throwIfAborted()
  const password = randomBytes(32).toString('hex')
  const lifetime = new AbortController()
  const stop = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
  const child = spawn(executable, ['serve', '--hostname=127.0.0.1', '--port=0', '--mdns=false'], {
    cwd,
    env: {
      ...env,
      OPENCODE_SERVER_USERNAME: 'opencode',
      OPENCODE_SERVER_PASSWORD: password,
      OPENCODE_CONFIG_CONTENT: configuration(env, cwd, mcp, ask)
    },
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    detached: process.platform !== 'win32'
  })
  const closed = new Promise((resolve) => {
    child.once('error', (error) => {
      lifetime.abort(error)
      resolve()
    })
    child.once('exit', () => {
      lifetime.abort(Error('OpenCode stopped unexpectedly.'))
      resolve()
    })
  })
  function kill(how = 'SIGTERM') {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
    try {
      if (process.platform === 'win32') child.kill(how)
      else process.kill(-child.pid, how)
    } catch {
      /* process exited */
    }
  }
  const cleanup = () => kill()
  process.once('exit', cleanup)
  try {
    const port = await ready(child, AbortSignal.any([stop, AbortSignal.timeout(20000)]))
    return await run(client(port, password, cwd, stop), stop)
  } catch (error) {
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

function configuredModel(config) {
  const agent = config?.agent?.[config.default_agent || 'build']
  return agent?.model || config?.model
}

// Only the public selector fields can cross the boundary. Provider options,
// API keys, model headers and the contents of variants must stay private.
function catalog({ all, connected }, config) {
  if (!Array.isArray(all) || !Array.isArray(connected)) throw Error('Invalid OpenCode provider list.')
  const enabled = new Set(connected)
  const agent = config?.agent?.[config.default_agent || 'build']
  const preferred = configuredModel(config)
  const models = []
  for (const provider of all) {
    if (!enabled.has(provider?.id)) continue
    for (const [key, model] of Object.entries(provider.models || {})) {
      if (!model || model.status === 'deprecated' || model.disabled) continue
      const id = provider.id + '/' + key
      const efforts = Object.keys(model.variants || {}).filter((id) => !model.variants[id]?.disabled)
      models.push({
        id,
        name: (typeof model.name === 'string' && model.name) || key,
        efforts,
        ...(preferred === id && { default: true }),
        ...(preferred === id && efforts.includes(agent?.variant) && { defaultEffort: agent.variant })
      })
    }
  }
  return models
}

export async function openCodeModels({ executable, env, cwd, signal }) {
  const timeout = AbortSignal.timeout(25000)
  return withOpenCode(
    { executable, env, cwd, signal: signal ? AbortSignal.any([signal, timeout]) : timeout },
    async (api) => {
      const [providers, config] = await Promise.all([api('/provider'), api('/config')])
      return catalog(providers, config)
    }
  )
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
    onActivity
  } = options
  signal?.throwIfAborted()
  const selected = model && /^([^/\s]+)\/(\S+)$/.exec(model)
  if (model && !selected) throw Error('Use provider/model for an OpenCode model.')
  const variant = effort ? { variant: effort } : {}
  onStatus('Starting OpenCode')
  return withOpenCode(options, async (api, stop) => {
    let active, usage
    try {
      if (options.automatic && selected) {
        // The picker inspects the home profile. A production can have a
        // different OpenCode account. Check before creating the session.
        const [providers, config] = await Promise.all([api('/provider'), api('/config')])
        const models = catalog(providers, config)
        const preferred = configuredModel(config)
        const sameProvider = preferred
          ? preferred.startsWith(selected[1] + '/')
          : models.every((m) => m.id.startsWith(selected[1] + '/'))
        if (!sameProvider || !models.some((m) => m.id === model))
          throw Error(
            'OpenCode has different models or providers in this production. Check Main chat in Edit presets before sending.'
          )
      }
      const session = sessionId
        ? await api('/session/' + identifier(sessionId))
        : await api('/session', {
            title: 'Storybench',
            ...(selected ? { model: { providerID: selected[1], id: selected[2], ...variant } } : {})
          })
      const id = identifier(session.id)
      if ((sessionId && sessionId !== id) || realpathSync(session.directory) !== realpathSync(cwd))
        throw Error('OpenCode session belongs to a different project.')
      onSession(id)
      if (onUsage) usage = openCodeUsage(onUsage, model)
      const receive = receiver(id, api, approve, stop, onText, onStatus, options.ask, usage, onActivity)
      // /event has no replay. Subscribe first. The blocking message endpoint
      // also returns the final assistant snapshot even if SSE batches the tail.
      const stream = await api('/event')
      const events = watch(stream, receive)
      onStatus('Thinking')
      active = '/session/' + id
      const message = api(active + '/message', {
        parts: [{ type: 'text', text: prompt }],
        ...variant,
        ...(selected ? { model: { providerID: selected[1], modelID: selected[2] } } : {})
      })
      const answer = await Promise.race([message, events.then(() => message)])
      await Promise.race([events, delay(250, undefined, { ref: false })])
      if (answer?.info?.role !== 'assistant' || answer.info.sessionID !== id)
        throw failure(answer?.info?.error)
      await receive({ type: 'message.updated', properties: { info: answer.info } })
      for (const part of answer.parts ?? [])
        await receive({ type: 'message.part.updated', properties: { part } }, false)
      usage?.emit(true)
      active = null
    } catch (error) {
      usage?.emit(false)
      if (active) await api(active + '/abort', {}, AbortSignal.timeout(1200)).catch(() => {})
      throw error
    }
  })
}
