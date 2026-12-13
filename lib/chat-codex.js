import { spawn } from 'node:child_process'
import { relative, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { z } from 'zod'
import { questionShape } from './questions.js'

// Codex parses -c values as TOML. Keep the override local to this process,
// including on resume, without replacing the user's other MCP registrations.
function storybenchOverride({ command, args, env = {} }, cwd) {
  const q = JSON.stringify
  const vars = Object.entries(env).map(([name, value]) => q(name) + ' = ' + q(value))
  return (
    'mcp_servers.storybench = {enabled = true, required = true, command = ' +
    q(command) +
    ', args = ' +
    q(args) +
    ', cwd = ' +
    q(cwd) +
    ', env = {' +
    vars.join(', ') +
    '}}'
  )
}

const abortError = () => new DOMException('Codex stopped.', 'AbortError')
const isId = (value) => typeof value === 'string' && value.length > 0

const unsupported =
  'No user answer or approval was provided. For ordinary questions use Storybench ask_creator or ask in plain text starting with "Question for you:" and end this turn. Never request secrets or substitute a reply for tool approval.'
const skipped =
  'No user answer or approval was provided. If the answer is necessary, ask in a final message beginning "Question for you:" and end this turn.'
const question = z.object(questionShape)
async function questions(params, ask, signal) {
  const answers = Object.create(null)
  for (const q of Array.isArray(params.questions) ? params.questions : []) {
    if (!isId(q?.id) || Object.hasOwn(answers, q.id)) continue
    // Native replies are keyed by question ID. No answer is inferred from
    // the suggested choices. A skipped question is not a permission grant.
    answers[q.id] = { answers: [unsupported] }
    if (q.isSecret) {
      answers[q.id] = {
        answers: [
          'Do not ask for secrets here. No user answer or approval was provided. If setup is required, ask the creator to complete it in the CLI and end this turn.'
        ]
      }
      continue
    }
    if (!ask || signal?.aborted) continue
    const input = question.safeParse({
      title: q.header || 'Question from Codex',
      prompt: q.question,
      choices: q.options ?? [],
      multiple: false
    })
    if (!input.success) continue
    answers[q.id] = { answers: [skipped] }
    try {
      const result = await ask(input.data)
      if (Array.isArray(result) && result.length === 1 && isId(result[0]))
        answers[q.id] = { answers: result }
    } catch {
      /* a disconnected reviewer did not answer */
    }
  }
  return { answers }
}

// App-server defaults to read-only outside a trusted checkout. Scope normal
// production edits to cwd without changing trust, approval policy or profiles.
function useWorkspace(config, cwd) {
  if (
    config.sandbox_mode !== null ||
    config.default_permissions ||
    config.permissions ||
    config.profile ||
    config.approval_policy === 'never' ||
    config.sandbox_workspace_write
  )
    return false
  return !Object.entries(config.projects || {}).some(([folder, project]) => {
    const child = relative(folder, cwd)
    return project?.trust_level === 'untrusted' && child !== '..' && !child.startsWith('..' + sep)
  })
}

// Approval decisions never grant session access or change policy. Only show
// requests we can represent in full, with no truncation of commands or diffs.
async function decision(method, params, item, confirm) {
  const ask = async (title, lines) => {
    const detail = lines.filter(Boolean).join('\n')
    if (!confirm || title.length > 240 || !detail || detail.length > 24000) return false
    try {
      return (await confirm({ title, detail })) === true
    } catch {
      return false
    }
  }
  const once = async (title, lines) => ({ decision: (await ask(title, lines)) ? 'accept' : 'decline' })
  const declined = { decision: 'decline' }
  const p = params
  switch (method) {
    case 'item/commandExecution/requestApproval': {
      if (
        (p.availableDecisions != null &&
          (!Array.isArray(p.availableDecisions) || !p.availableDecisions.includes('accept'))) ||
        (p.kind && !['command', 'humanCommand'].includes(p.kind))
      )
        return declined
      const network = p.networkApprovalContext
      if (network) {
        if (!isId(network.host) || !isId(network.protocol)) return declined
        return once('Allow this network destination?', [
          JSON.stringify(network),
          p.reason,
          'Codex may group pending requests to the same destination.'
        ])
      }
      const command = p.command ?? item?.command
      if (!isId(command)) return declined
      return once('Run this command once?', [
        command,
        p.cwd || item?.cwd,
        p.reason,
        p.additionalPermissions && JSON.stringify(p.additionalPermissions)
      ])
    }
    case 'item/fileChange/requestApproval':
      if (
        item?.type !== 'fileChange' ||
        !Array.isArray(item.changes) ||
        !item.changes.length ||
        p.grantRoot != null
      )
        return declined
      return once('Apply these file changes once?', [
        ...item.changes.map((change) =>
          [JSON.stringify(change.kind), change.path, change.diff].join('\n')
        ),
        p.reason
      ])
    case 'mcpServer/elicitation/request': {
      const schema = p.requestedSchema
      const supported =
        p.mode === 'form' &&
        isId(p.serverName) &&
        isId(p.message) &&
        schema?.type === 'object' &&
        schema.properties &&
        typeof schema.properties === 'object' &&
        !Array.isArray(schema.properties) &&
        !Object.keys(schema.properties).length &&
        !schema.required?.length
      const ok = supported && (await ask('Allow one MCP request?', [p.serverName, p.message]))
      return {
        action: ok ? 'accept' : 'decline',
        content: ok ? {} : null,
        _meta: supported ? null : { message: unsupported }
      }
    }
    case 'item/permissions/requestApproval':
      return { permissions: {}, scope: 'turn' }
    case 'execCommandApproval':
    case 'applyPatchApproval':
      return { decision: 'abort' }
    default:
      return null
  }
}

// The app-server owns the model catalog. Its reasoning effort identifiers
// are extensible strings, and the available set can differ for each model.
function listModels(request, cwd, done, settings) {
  // config/read contains other settings, including MCP environment variables.
  // Pick only these three strings, never pass the raw response to a caller.
  let configured, preferredEffort, provider
  const models = new Map()
  const cursors = new Set()
  function page(cursor) {
    if (cursors.has(cursor)) throw new Error('Codex repeated its model list cursor.')
    cursors.add(cursor)
    request(
      'model/list',
      { cursor, limit: 100, includeHidden: false, ...(provider && { modelProvider: provider }) },
      (result) => {
        if (!Array.isArray(result?.data)) throw new Error('Invalid Codex model list.')
        for (const entry of result.data) {
          const id = entry?.model || entry?.id
          if (!isId(id) || entry.hidden) continue
          const options = entry.supportedReasoningEfforts || []
          const efforts = [
            ...new Set(options.map((option) => option?.reasoningEffort ?? option).filter(isId))
          ]
          models.set(id, {
            id,
            name: isId(entry.displayName) ? entry.displayName : id,
            efforts,
            ...(isId(entry.defaultReasoningEffort) && { defaultEffort: entry.defaultReasoningEffort }),
            ...((configured ? configured === id : entry.isDefault) && { default: true })
          })
        }
        if (isId(result.nextCursor)) return page(result.nextCursor)
        // Private providers and aliases need not appear in the visible catalog.
        if (configured && !models.has(configured)) {
          models.set(configured, { id: configured, name: configured, efforts: [], default: true })
        }
        const entries = [...models.values()]
        const active = entries.find((m) => m.default)
        // A configured preference is a default, not a list of supported choices.
        if (active && preferredEffort) active.defaultEffort = preferredEffort
        done(entries)
      }
    )
  }
  function read({ config }) {
    if (isId(config.model)) configured = config.model
    if (isId(config.model_provider)) provider = config.model_provider
    if (isId(config.model_reasoning_effort)) preferredEffort = config.model_reasoning_effort
    page(null)
  }
  if (settings) read(settings)
  else request('config/read', { cwd, includeLayers: false }, read)
}

export async function codexModels({ executable, env, cwd, signal }) {
  return codexApp({ executable, env, cwd, signal }, true)
}

export async function runCodex(options) {
  return codexApp(options, false)
}

async function codexApp(
  {
    executable,
    cwd,
    env,
    model,
    effort,
    sessionId,
    prompt,
    signal,
    onText,
    onSession,
    onStatus,
    approve,
    ask,
    mcp
  },
  listing
) {
  if (signal?.aborted) throw abortError()
  const args = ['app-server', '--stdio']
  if (!listing) args.push('-c', storybenchOverride(mcp, cwd))
  const child = spawn(executable, args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  })
  const input = createInterface({ input: child.stdout, crlfDelay: Infinity })
  let threadId,
    sandbox,
    turnId,
    lastError,
    stopping = false,
    finished = false,
    timeout
  let sequence = 0,
    pending,
    stderr = '',
    approvals = Promise.resolve()
  const early = []
  const items = new Map()
  const streamed = new Map()
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-2000)
  })

  // The next turn can arrive as soon as this one resolves. Keep the writer
  // lock on the native thread until the previous process has actually exited.
  const closed = new Promise((resolve) => child.once('close', resolve))
  return new Promise((resolve, reject) => {
    const send = (data) => {
      if (!finished && child.stdin.writable) child.stdin.write(JSON.stringify(data) + '\n')
    }
    function finish(error, value) {
      if (finished) return
      finished = true
      clearTimeout(timeout)
      signal?.removeEventListener('abort', stop)
      input.close()
      child.stdin.end()
      // Closing stdin lets Codex commit its rollout and stop its MCP children.
      if (child.exitCode === null && !child.signalCode) {
        const force = setTimeout(() => child.kill('SIGKILL'), 3000)
        force.unref()
        child.once('close', () => clearTimeout(force))
      }
      if (stopping) reject(abortError())
      else if (error) reject(error)
      else resolve(value)
    }
    function stop() {
      if (finished || stopping) return
      stopping = true
      if (!turnId) return finish()
      send({ id: ++sequence, method: 'turn/interrupt', params: { threadId, turnId } })
      clearTimeout(timeout)
      timeout = setTimeout(() => finish(), 1500)
    }
    function request(method, params, done) {
      if (finished) return
      clearTimeout(timeout)
      timeout = setTimeout(() => finish(new Error('Codex timed out during ' + method)), 60000)
      pending = { id: ++sequence, method, done }
      send({ id: pending.id, method, params })
    }
    function ready(result) {
      threadId = result?.thread?.id
      if (!isId(threadId) || (sessionId && sessionId !== threadId))
        throw new Error('Codex did not open the requested thread.')
      onSession(threadId)
      request(
        'turn/start',
        {
          threadId,
          cwd,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          input: [{ type: 'text', text: prompt, text_elements: [] }]
        },
        (result) => {
          turnId = result?.turn?.id
          if (!isId(turnId)) throw new Error('Codex returned no turn ID.')
          for (const message of early.splice(0)) receive(message)
        }
      )
    }
    function configure(settings) {
      const { config } = settings
      function proceed() {
        if ((sessionId && model === '') || ((sessionId || model) && effort === ''))
          return listModels(request, cwd, resetDefaults, settings)
        openThread()
      }
      if (!useWorkspace(config, cwd)) return proceed()
      request('configRequirements/read', {}, ({ requirements }) => {
        if (
          requirements === null ||
          (requirements &&
            !requirements.defaultPermissions &&
            !requirements.allowedPermissionProfiles &&
            (requirements.allowedSandboxModes == null ||
              (Array.isArray(requirements.allowedSandboxModes) &&
                requirements.allowedSandboxModes.includes('workspace-write'))))
        )
          sandbox = 'workspace-write'
        proceed()
      })
    }
    function openThread() {
      request(
        sessionId ? 'thread/resume' : 'thread/start',
        {
          cwd,
          ...(model ? { model } : {}),
          ...(sandbox ? { sandbox } : {}),
          ...(sessionId ? { threadId: sessionId } : {})
        },
        ready
      )
    }
    // Omitting a setting during resume keeps the native thread's last value.
    // An explicit empty selection restores the current profile or picker default.
    function resetDefaults(models) {
      const entry = model ? models.find((m) => m.id === model) : models.find((m) => m.default)
      if (model === '') {
        if (!entry) throw new Error('Codex did not report a default model. Choose a model to continue.')
        model = entry.id
      }
      if (effort === '') effort = entry?.defaultEffort
      openThread()
    }
    function text(id, delta) {
      if (!delta || typeof delta !== 'string') return
      if (!streamed.has(id) && streamed.size) onText('\n\n')
      streamed.set(id, (streamed.get(id) || '') + delta)
      onText(delta)
    }
    function complete(item) {
      if (item?.type !== 'agentMessage' || typeof item.text !== 'string') return
      const seen = streamed.get(item.id) || ''
      if (item.text.startsWith(seen)) text(item.id, item.text.slice(seen.length))
    }
    function receive(message) {
      if (finished) return
      const { id, method, params: p = {} } = message
      if (!method) {
        if (!pending || pending.id !== id || stopping) return
        const current = pending
        pending = null
        clearTimeout(timeout)
        // Older app-servers may not report managed constraints. Use their
        // native policy instead of assuming workspace writes are permitted.
        if (message.error && current.method === 'configRequirements/read') return current.done({})
        if (message.error && (current.method === 'config/read' || current.method === 'model/list'))
          throw new Error('Could not read the current Codex model settings.')
        if (message.error)
          throw new Error('Codex ' + current.method + ' failed. ' + message.error.message)
        return current.done(message.result)
      }
      // The server can emit turn/started and item notifications before its
      // turn/start reply. Do not mix them with a resumed thread's older turns.
      if (!turnId && pending?.method === 'turn/start' && p.threadId === threadId) {
        early.push(message)
        return
      }
      const current = turnId && p.threadId === threadId && (p.turnId ?? p.turn?.id) === turnId
      if (id != null) {
        if (method === 'item/tool/call')
          return send({
            id,
            result: { success: false, contentItems: [{ type: 'inputText', text: unsupported }] }
          })
        const item = items.get(p.itemId)
        approvals = approvals
          .then(async () => {
            if (finished) return
            const interactive = current && !stopping
            const result =
              method === 'item/tool/requestUserInput'
                ? await questions(p, interactive ? ask : null, signal)
                : await decision(method, p, item, interactive ? approve : null)
            if (!stopping)
              send(result ? { id, result } : { id, error: { code: -32601, message: unsupported } })
          })
          .catch(finish)
        return
      }
      if (!current || (stopping && method !== 'turn/completed')) return
      switch (method) {
        case 'item/agentMessage/delta':
          text(p.itemId, p.delta)
          break
        case 'item/started': {
          const item = p.item
          if (item.type === 'commandExecution' || item.type === 'fileChange') items.set(item.id, item)
          if (item.type === 'commandExecution') onStatus('Running a command')
          if (item.type === 'fileChange') onStatus('Editing files')
          if (item.type === 'mcpToolCall') onStatus('Using ' + item.server + ' · ' + item.tool)
          if (item.type === 'webSearch') onStatus('Searching the web')
          break
        }
        case 'item/completed':
          complete(p.item)
          items.delete(p.item.id)
          break
        case 'error':
          if (p.willRetry) onStatus('Codex is retrying')
          else lastError = p.error?.message
          break
        case 'turn/completed':
          if (p.turn.status === 'completed') {
            if (!stopping) for (const item of p.turn.items || []) complete(item)
            finish()
          } else finish(new Error(p.turn.error?.message || lastError || 'Codex turn ' + p.turn.status))
          break
      }
    }
    child.once('error', finish)
    child.stdin.on('error', finish)
    input.on('error', finish)
    child.once('close', (code) => {
      const settings =
        listing || ['config/read', 'model/list', 'configRequirements/read'].includes(pending?.method)
      finish(
        new Error(
          settings
            ? 'Codex exited while reading model settings.'
            : 'Codex exited before the turn completed (' + code + '). ' + stderr.trim()
        )
      )
    })
    input.on('line', (line) => {
      if (finished || !line.trim()) return
      let message
      try {
        message = JSON.parse(line)
      } catch {
        // JSON.parse errors can include a preview of a private config value.
        return finish(new Error('Invalid response from the Codex app-server.'))
      }
      try {
        receive(message)
      } catch (error) {
        finish(error)
      }
    })
    signal?.addEventListener('abort', stop, { once: true })
    request(
      'initialize',
      {
        clientInfo: { name: 'storybench', title: 'Storybench', version: '2' },
        capabilities: { experimentalApi: false }
      },
      () => {
        send({ method: 'initialized', params: {} })
        if (listing) return listModels(request, cwd, (models) => finish(null, models))
        request('config/read', { cwd, includeLayers: false }, configure)
      }
    )
  }).finally(() => closed)
}
