import { spawn } from 'node:child_process'
import { relative, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { z } from 'zod'
import { questionShape } from './questions.js'
import { addTokens, subtractTokens, tokenCount, usageSnapshot } from './chat-usage.js'
import { administrative, evidenceTools } from './chat-tool-scope.js'
import { contextTokens } from './chat-compaction.js'
import { runInBackground } from './device-load.js'

function threadTools(config, mcp, cwd) {
  // Config tables merge across layers. Disable other effective server names
  // before the thread opens, without reusing any of their configuration values.
  const mcp_servers = Object.fromEntries(
    Object.keys(config.mcp_servers ?? {}).map((name) => [name, { enabled: false }])
  )
  if (!mcp) return { mcp_servers }
  const { command, args, env = {} } = mcp
  // A fresh name also avoids inheriting a prior Storybench registration's
  // transport, environment or tool allowlist when the tables merge.
  let name = 'storybench'
  for (let suffix = 0; Object.hasOwn(mcp_servers, name); suffix++)
    name = 'storybench_sidebar' + (suffix || '')
  mcp_servers[name] = {
    enabled: true,
    required: true,
    tool_timeout_sec: 3600,
    command,
    args,
    cwd,
    env
  }
  return { mcp_servers }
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

export function codexLimits(options) {
  return codexApp(options, { listing: true, limits: true })
}

export async function codexModels({ executable, env, cwd, signal, onSignInRequired }) {
  return codexApp({ executable, env, cwd, signal, onSignInRequired }, { listing: true })
}

export async function runCodex(options) {
  return codexApp(options)
}

// Compact a saved thread through the app-server. Resolves once the
// compaction turn completes, or rejects when Codex did not compact it.
export async function compactCodex(options) {
  const { executable, env, cwd, signal, sessionId, onUsage, onRequest } = options
  if (!sessionId) throw new Error('Codex has no thread to compact.')
  const result = await codexApp(
    {
      executable,
      env,
      cwd,
      signal,
      sessionId,
      onUsage,
      onRequest,
      onSession: () => {},
      onText: () => {},
      onStatus: () => {}
    },
    { compact: true }
  )
  if (!result?.compacted) throw new Error('Codex did not compact the conversation.')
  return {}
}

// Only this separate, ephemeral thread can use hosted apps. It never starts
// a model turn, registers a local MCP server or accepts app-server requests.
export async function codexConnector({ executable, env, cwd, signal }, connector) {
  return codexApp({ executable, env, cwd, signal }, { connector })
}

function codexUsage() {
  const keys = [
    'inputTokens',
    'cachedInputTokens',
    'cacheWriteInputTokens',
    'outputTokens',
    'reasoningOutputTokens'
  ]
  const previous = {},
    counts = {}
  let baselineMissing = false
  return {
    // Returns what this update added, usually a single model request.
    update({ total, last } = {}) {
      const added = {}
      for (const key of keys) {
        const absolute = tokenCount(total?.[key])
        if (absolute === undefined) continue
        // The first update's latest increment excludes any restored usage.
        // After it, difference the snapshots to ignore repeat notifications.
        const delta = subtractTokens(absolute, previous[key]) ?? tokenCount(last?.[key])
        if (delta !== undefined) {
          counts[key] = (counts[key] ?? 0) + delta
          added[key] = delta
        } else if (key === 'inputTokens' || key === 'outputTokens') baselineMissing = true
        previous[key] = absolute
      }
      return added
    },
    snapshot(model, complete) {
      const { inputTokens: input, cachedInputTokens: cachedInput, outputTokens: output } = counts
      return usageSnapshot(
        {
          input,
          uncachedInput: subtractTokens(input, cachedInput),
          cachedInput,
          cacheWrite: counts.cacheWriteInputTokens,
          output,
          reasoning: counts.reasoningOutputTokens,
          total: addTokens(input, output)
        },
        { model, complete: complete && !baselineMissing }
      )
    }
  }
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
    onSignInRequired,
    onUsage,
    onRequest,
    onActivity,
    onContext,
    onSteerable,
    background,
    approve,
    ask,
    mcp,
    stage
  },
  { listing, connector, compact, limits } = {}
) {
  if (signal?.aborted) throw abortError()
  const args = ['app-server', '--stdio']
  if (!listing) {
    const overrides = [
      'features.plugins=false',
      ...(connector ? [] : ['features.apps=false']),
      'features.multi_agent=false',
      'features.multi_agent_v2=false',
      'skills.bundled.enabled=false',
      'skills.include_instructions=false',
      'web_search="disabled"',
      ...(stage === 'distill' || evidenceTools({ stage, mcp }) ? ['features.shell_tool=false'] : []),
      ...(mcp?.env?.STORYBENCH_ARC ? ['features.default_mode_request_user_input=false'] : [])
    ]
    for (const setting of overrides) args.push('-c', setting)
  }
  const child = spawn(executable, args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  })
  if (background) runInBackground(child)
  const input = createInterface({ input: child.stdout, crlfDelay: Infinity })
  let threadId,
    toolConfig,
    sandbox,
    turnId,
    compacted = false,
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
  const completedActivity = new Set()
  const steers = new Map()
  const usage = codexUsage()
  let reportedModel, speed
  let requests = 0
  function reportRequest(added) {
    const cached = added.cachedInputTokens ?? 0
    const write = added.cacheWriteInputTokens ?? 0
    onRequest?.({
      key: ++requests,
      model: reportedModel,
      at: Date.now(),
      input: Math.max(0, (added.inputTokens ?? 0) - cached - write),
      cached,
      write,
      write1h: 0,
      output: added.outputTokens ?? 0,
      ...(speed && { speed })
    })
  }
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
      for (const { resolve } of steers.values()) resolve(false)
      steers.clear()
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
    // Codex adds the message to the running turn before its next model request.
    // The echoed user message confirms that the model has it.
    function steer(text, id) {
      if (finished || stopping || !turnId) return Promise.resolve(false)
      const { promise, resolve } = Promise.withResolvers()
      steers.set(id, { request: ++sequence, text, resolve })
      send({
        id: sequence,
        method: 'turn/steer',
        params: {
          threadId,
          expectedTurnId: turnId,
          clientUserMessageId: id,
          input: [{ type: 'text', text, text_elements: [] }]
        }
      })
      return promise
    }
    function settleSteer(match, delivered) {
      for (const [id, entry] of steers) {
        if (!match(id, entry)) continue
        steers.delete(id)
        entry.resolve(delivered)
        return true
      }
    }
    function request(method, params, done) {
      if (finished) return
      clearTimeout(timeout)
      timeout = setTimeout(
        () => finish(new Error('Codex timed out during ' + method)),
        method === 'mcpServer/tool/call' ? 100000 : 60000
      )
      pending = { id: ++sequence, method, done }
      send({ id: pending.id, method, params })
    }
    function ready(result) {
      threadId = result?.thread?.id
      if (!isId(threadId) || (sessionId && sessionId !== threadId))
        throw new Error('Codex did not open the requested thread.')
      onSession(threadId)
      reportedModel = result?.model || model
      const tier = result?.serviceTier
      if (typeof tier === 'string' && tier !== 'default') speed = tier
      // The compaction turn reports its ID through turn/started.
      if (compact) return request('thread/compact/start', { threadId }, () => {})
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
          if (!finished) onSteerable?.(steer)
        }
      )
    }
    function configure(settings) {
      const { config } = settings
      toolConfig = threadTools(config, mcp, cwd)
      if (connector) {
        const call = (method, params) => new Promise((ok) => request(method, params, ok))
        return request(
          'thread/start',
          { cwd, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never', config: toolConfig },
          (result) => {
            const id = result?.thread?.id
            if (!isId(id)) throw new Error('Codex returned no connector thread.')
            connector(call, id).then((value) => finish(null, value), finish)
          }
        )
      }
      function proceed() {
        if ((sessionId && model === '') || ((sessionId || model) && effort === ''))
          return listModels(request, cwd, resetDefaults, settings)
        openThread()
      }
      if (stage === 'distill') return proceed()
      // The compaction turn runs no tools. Leave the thread's sandbox as is.
      if (compact) return proceed()
      if (administrative(mcp)) {
        sandbox = 'read-only'
        return proceed()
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
          config: toolConfig,
          ...(stage === 'distill' && { ephemeral: true, sandbox: 'read-only' }),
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
        // A refused message never ends the turn. The caller sends it again.
        const steered = (_, entry) => entry.request === id
        if ([...steers].some(([key, entry]) => steered(key, entry))) {
          if (message.error) settleSteer(steered, false)
          return
        }
        if (!pending || pending.id !== id || stopping) return
        const current = pending
        pending = null
        clearTimeout(timeout)
        // Older app-servers may not report managed constraints. Use their
        // native policy instead of assuming workspace writes are permitted.
        if (message.error && ['configRequirements/read', 'account/read'].includes(current.method))
          return current.done({})
        if (message.error && (current.method === 'config/read' || current.method === 'model/list'))
          throw new Error('Could not read the current Codex model settings.')
        if (message.error)
          throw new Error('Codex ' + current.method + ' failed. ' + message.error.message)
        return current.done(message.result)
      }
      if (compact && !turnId && method === 'turn/started' && p.threadId === threadId) {
        turnId = p.turn?.id
        if (!isId(turnId)) throw new Error('Codex returned no compaction turn ID.')
        return
      }
      // The server can emit turn/started and item notifications before its
      // turn/start reply. Do not mix them with a resumed thread's older turns.
      if (!turnId && pending?.method === 'turn/start' && p.threadId === threadId) {
        early.push(message)
        return
      }
      const current = turnId && p.threadId === threadId && (p.turnId ?? p.turn?.id) === turnId
      if (id != null) {
        if (connector) return send({ id, error: { code: -32601, message: 'Unsupported' } })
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
                ? await questions(p, interactive && !mcp?.env?.STORYBENCH_ARC ? ask : null, signal)
                : await decision(method, p, item, interactive ? approve : null)
            if (!stopping)
              send(result ? { id, result } : { id, error: { code: -32601, message: unsupported } })
          })
          .catch(finish)
        return
      }
      if (!current) return
      if (method === 'thread/tokenUsage/updated') {
        // The latest request approximates the thread's context. Compaction
        // notifications report no input, so they never replace a measurement.
        const last = p.tokenUsage?.last
        const input = contextTokens(last?.inputTokens)
        if (onContext && input) {
          const size = contextTokens(last.totalTokens) ?? input + (contextTokens(last.outputTokens) ?? 0)
          onContext(size)
        }
        if (onUsage && p.tokenUsage) {
          const added = usage.update(p.tokenUsage)
          if (Object.values(added).some(Boolean)) reportRequest(added)
          const snapshot = usage.snapshot(reportedModel, false)
          if (snapshot) onUsage(snapshot)
        }
        return
      }
      if (stopping && method !== 'turn/completed') return
      switch (method) {
        case 'item/agentMessage/delta':
          text(p.itemId, p.delta)
          break
        case 'item/reasoning/textDelta':
        case 'item/reasoning/summaryTextDelta':
        case 'item/commandExecution/outputDelta':
        case 'item/fileChange/outputDelta':
        case 'item/plan/delta':
          if (typeof p.delta === 'string' && p.delta.length) onActivity?.()
          break
        case 'item/started': {
          const item = p.item
          if (item.type === 'userMessage')
            settleSteer(
              (id, { text }) =>
                item.clientId === id || item.content?.some((part) => part?.text === text),
              true
            )
          if (item.type === 'commandExecution' || item.type === 'fileChange') items.set(item.id, item)
          if (item.type === 'commandExecution') onStatus('Running a command')
          if (item.type === 'fileChange') onStatus('Editing files')
          if (item.type === 'mcpToolCall') onStatus('Using ' + item.server + ' · ' + item.tool)
          if (item.type === 'webSearch') onStatus('Searching the web')
          break
        }
        case 'item/completed': {
          const item = p.item
          if (item?.type === 'contextCompaction') compacted = true
          complete(item)
          items.delete(item.id)
          if (
            onActivity &&
            isId(item.id) &&
            [
              'reasoning',
              'plan',
              'commandExecution',
              'fileChange',
              'mcpToolCall',
              'dynamicToolCall',
              'webSearch',
              'imageView',
              'imageGeneration'
            ].includes(item.type) &&
            !completedActivity.has(item.id)
          ) {
            if (completedActivity.size === 512)
              completedActivity.delete(completedActivity.values().next().value)
            completedActivity.add(item.id)
            onActivity()
          }
          break
        }
        case 'error':
          if (p.willRetry) onStatus('Codex is retrying')
          else lastError = p.error?.message
          break
        case 'turn/completed':
          if (onUsage) {
            const snapshot = usage.snapshot(reportedModel, !stopping && p.turn.status === 'completed')
            if (snapshot) onUsage(snapshot)
          }
          if (p.turn.status === 'completed') {
            if (p.turn.items?.some((item) => item?.type === 'contextCompaction')) compacted = true
            if (!stopping) for (const item of p.turn.items || []) complete(item)
            finish(null, compact ? { compacted } : undefined)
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
        capabilities: { experimentalApi: !!connector }
      },
      () => {
        send({ method: 'initialized', params: {} })
        if (limits) return request('account/rateLimits/read', {}, (result) => finish(null, result))
        if (listing) {
          const list = () => listModels(request, cwd, (models) => finish(null, models))
          if (!onSignInRequired) return list()
          // A signed-out installation also reports the bundled models. Keep
          // only a definitive sign-in requirement, never the account itself.
          return request('account/read', { refreshToken: false }, (result) => {
            if (result?.requiresOpenaiAuth === true && result.account === null) onSignInRequired()
            list()
          })
        }
        request('config/read', { cwd, includeLayers: false }, configure)
      }
    )
  }).finally(() => closed)
}
