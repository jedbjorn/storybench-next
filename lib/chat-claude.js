import { execFile, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { collectAnswers } from './chat-questions.js'
import { addTokens, combineUsage, tokenCount, usageSnapshot } from './chat-usage.js'
import { claudeToolSettings, evidenceTools } from './chat-tool-scope.js'
import { claudeCompactWindow, contextTokens } from './chat-compaction.js'
import { runInBackground } from './device-load.js'

// Only read capabilities. No user message, workspace customizations, MCP
// connections or saved conversation. Never return account details from init.
export async function claudeModels({ executable, env, cwd, signal, onSignInRequired }) {
  signal?.throwIfAborted()
  const args = [
    '--print',
    '--verbose',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--safe-mode',
    '--strict-mcp-config',
    '--no-session-persistence'
  ]
  const request = {
    type: 'control_request',
    request_id: 'models',
    request: { subtype: 'initialize', hooks: {} }
  }
  const output = await new Promise((resolve, reject) => {
    const child = execFile(
      executable,
      args,
      {
        cwd,
        env,
        signal,
        windowsHide: true,
        timeout: 10000,
        killSignal: 'SIGKILL',
        maxBuffer: 4 * 1024 * 1024
      },
      (error, stdout) => {
        if (error) reject(signal?.reason || Error('Could not read the Claude Code model list.'))
        else resolve(stdout)
      }
    )
    // The CLI can exit before it reads stdin if it does not support these flags.
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(request) + '\n')
  })
  for (const line of output.split('\n')) {
    if (!line.trim()) continue
    let frame
    try {
      frame = JSON.parse(line)
    } catch {
      continue
    }
    const answer = frame?.response
    if (frame?.type !== 'control_response' || answer?.request_id !== request.request_id) continue
    const models = answer.response?.models
    if (answer.subtype !== 'success' || !Array.isArray(models)) break
    const account = answer.response.account
    if (
      account?.apiProvider === 'firstParty' &&
      account.tokenSource === 'none' &&
      !account.email &&
      !account.apiKeySource &&
      !env?.ANTHROPIC_BASE_URL
    )
      onSignInRequired?.()
    const catalog = []
    for (const model of models) {
      const id = model?.value
      if (typeof id !== 'string' || !id || id.startsWith('-') || /[\s\0]/.test(id)) continue
      const title = (typeof model.displayName === 'string' && model.displayName) || id
      const resolved = typeof model.resolvedModel === 'string' && model.resolvedModel
      const name = resolved && id !== resolved ? title + ' · ' + resolved : title
      const levels = model.supportedEffortLevels
      const efforts = new Set()
      if (model.supportsEffort !== false && Array.isArray(levels)) {
        for (const level of levels) {
          if (typeof level === 'string' && /^[a-z0-9][a-z0-9_-]*$/i.test(level)) efforts.add(level)
        }
      }
      const entry = { id, name, efforts: [...efforts] }
      if (id === 'default' || model.isDefault === true) entry.default = true
      if (efforts.has(model.defaultEffort)) entry.defaultEffort = model.defaultEffort
      catalog.push(entry)
    }
    return catalog
  }
  throw Error('Claude Code did not report its available models.')
}

function argumentsFor({ mcp, model, effort, sessionId, cwd, env, stage, compact }, ask, evidenceOnly) {
  if (compact) {
    // Built-in /compact needs slash commands. Offer no tools or MCP servers:
    // the run only summarizes the saved session.
    if (
      typeof sessionId !== 'string' ||
      !sessionId ||
      sessionId.startsWith('-') ||
      /[\s\0]/.test(sessionId)
    )
      throw Error('Invalid Claude Code session value.')
    return [
      '--print',
      '--verbose',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--permission-mode',
      'manual',
      '--permission-prompt-tool',
      'stdio',
      '--strict-mcp-config',
      '--no-chrome',
      '--tools',
      '',
      // Keep the lead's isolation: no plugins, connectors or their hooks.
      '--settings',
      JSON.stringify(claudeToolSettings(cwd, env)),
      '--resume',
      sessionId
    ]
  }
  const args = [
    '--print',
    '--verbose',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--include-partial-messages',
    // Confirms when the model receives a message sent during the turn.
    '--replay-user-messages',
    '--permission-mode',
    'manual',
    '--permission-prompt-tool',
    'stdio'
  ]
  if (stage === 'distill') {
    args.push(
      '--safe-mode',
      '--no-session-persistence',
      '--strict-mcp-config',
      '--disable-slash-commands',
      '--tools',
      '',
      '--settings',
      JSON.stringify(claudeToolSettings(cwd, env))
    )
  }
  if (mcp) {
    const tools = evidenceOnly ? [] : ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash', 'ToolSearch']
    if (!evidenceOnly && process.platform === 'win32') tools.push('PowerShell')
    if (ask) tools.push('AskUserQuestion')
    args.push(
      '--strict-mcp-config',
      '--disable-slash-commands',
      '--no-chrome',
      '--tools',
      tools.join(','),
      '--settings',
      JSON.stringify(claudeToolSettings(cwd, env))
    )
  }
  if (!ask) args.push('--disallowedTools', 'AskUserQuestion', 'Skill(question)')
  for (const [flag, value] of [
    // On --resume, omitting --model keeps the last override. Effort resets on its own.
    ['--model', model || (sessionId ? 'default' : undefined)],
    ['--effort', effort],
    ['--resume', sessionId]
  ]) {
    if (!value) continue
    if (typeof value !== 'string' || value.startsWith('-') || /[\s\0]/.test(value)) {
      throw Error(`Invalid Claude Code ${flag.slice(2)} value.`)
    }
    args.push(flag, value)
  }
  if (mcp) args.push('--mcp-config', JSON.stringify({ mcpServers: { storybench: mcp } }))
  return args
}

// Never echo permission_suggestions. They can grant access for an entire session.
async function permission(request, approve, ask, active) {
  const { tool_name: tool, input } = request
  const deny = (message) => ({ behavior: 'deny', message })
  if (tool === 'AskUserQuestion' || (tool === 'Skill' && input?.skill === 'question')) {
    if (
      tool === 'AskUserQuestion' &&
      Array.isArray(input?.questions) &&
      new Set(input.questions.map((q) => q?.question)).size === input.questions.length
    ) {
      const responses = await collectAnswers(input.questions, ask, active)
      if (responses) {
        const answers = Object.fromEntries(
          input.questions.map((q, i) => [q.question, responses[i].join(', ')])
        )
        return { behavior: 'allow', updatedInput: { questions: input.questions, answers } }
      }
    }
    return deny(
      'Question skipped or unsupported. Do not retry a skipped question. For unsupported prompts use Storybench ask_creator or ask in plain text and finish this turn.'
    )
  }
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    typeof tool !== 'string' ||
    !/^[\w.:-]{1,200}$/.test(tool)
  ) {
    return deny('Storybench cannot answer this kind of request.')
  }
  const detail = JSON.stringify(input, null, 2)
  if (detail.length > 24000)
    return deny('This action is too large to review. Break it into smaller steps.')
  try {
    if ((await approve?.({ title: `Allow Claude to use ${tool}?`, detail })) === true) {
      return { behavior: 'allow', updatedInput: input }
    }
  } catch {
    // A disconnected or unavailable reviewer cannot grant access.
  }
  return deny('This action was not approved.')
}

const usageFields = [
  'input_tokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
  'output_tokens'
]

function claudeCounts(tokens, model, complete = false) {
  const {
    input_tokens: directInput,
    cache_read_input_tokens: cachedInput,
    cache_creation_input_tokens: cacheWrite,
    output_tokens: output
  } = tokens ?? {}
  const uncachedInput = addTokens(directInput, cacheWrite)
  const input = addTokens(uncachedInput, cachedInput)
  return usageSnapshot(
    {
      directInput,
      uncachedInput,
      input,
      cachedInput,
      cacheWrite,
      output,
      total: addTokens(input, output)
    },
    { model, complete }
  )
}

function claudeUsage(onRequest) {
  const requests = new Map()
  let streaming, defaultModel
  function remember(id, model, usage, output) {
    if (!id) return false
    const request = requests.get(id) ?? { tokens: {} }
    if (model) request.model = model
    for (const key of usageFields) {
      if (key === 'output_tokens' && !output) continue
      const count = tokenCount(usage?.[key])
      if (count !== undefined) request.tokens[key] = count
    }
    // Only the opening message splits cache writes by duration.
    if (usage?.cache_creation) request.duration = usage.cache_creation
    if (typeof usage?.speed === 'string' && usage.speed !== 'standard') request.speed = usage.speed
    request.at ??= Date.now()
    requests.set(id, request)
    if (usage) report(id, request)
    return !!usage
  }
  function report(key, { tokens, model, at, speed, duration }) {
    const write = tokens.cache_creation_input_tokens ?? 0
    // Without a duration, assume the one-hour writes of a subscription.
    const brief = Math.min(write, tokenCount(duration?.ephemeral_5m_input_tokens) ?? 0)
    onRequest?.({
      key,
      model: model || defaultModel,
      at,
      input: tokens.input_tokens ?? 0,
      cached: tokens.cache_read_input_tokens ?? 0,
      write: brief,
      write1h: write - brief,
      output: tokens.output_tokens ?? 0,
      ...(speed && { speed })
    })
  }
  return {
    update(message) {
      if (message.type === 'system' && message.subtype === 'init') defaultModel = message.model
      if (message.type === 'assistant' && !message.error) {
        const reply = message.message
        return remember(reply?.id, reply?.model, reply?.usage, false)
      }
      if (message.type !== 'stream_event') return
      const event = message.event
      if (event.type === 'message_start') {
        streaming = event.message?.id
        return remember(streaming, event.message?.model, event.message?.usage, false)
      } else if (event.type === 'message_delta') {
        return remember(streaming, undefined, event.usage, true)
      } else if (event.type === 'message_stop') streaming = undefined
    },
    snapshot(result) {
      const observed = combineUsage(
        [...requests.values()].map(({ tokens, model }) => claudeCounts(tokens, model))
      )
      // With stream-json input, result.usage covers this turn's main loop.
      // result.modelUsage is cumulative across turns and can restore older spend.
      const succeeded = result?.subtype === 'success' && !result.is_error
      const model = observed?.models ? undefined : observed?.model || defaultModel
      const counts = claudeCounts(result?.usage, model, succeeded)
      if (!counts || (!succeeded && usageFields.every((key) => !result.usage[key]))) return observed
      const partial = observed?.partial?.filter((key) => counts[key] === undefined)
      const observedCount = (key) => {
        const reported = counts[key],
          streamed = observed?.[key]
        if (!succeeded && reported !== undefined && streamed !== undefined)
          return Math.max(reported, streamed)
        return reported ?? streamed
      }
      return {
        ...claudeCounts(
          {
            input_tokens: observedCount('directInput'),
            cache_read_input_tokens: observedCount('cachedInput'),
            cache_creation_input_tokens: observedCount('cacheWrite'),
            output_tokens: observedCount('output')
          },
          model,
          succeeded
        ),
        ...(observed?.models && { models: observed.models }),
        ...(partial?.length && { partial })
      }
    }
  }
}

export async function runClaude(options) {
  const {
    executable,
    cwd,
    env,
    prompt,
    sessionId,
    signal,
    approve,
    onSession = () => {},
    onText = () => {},
    onStatus = () => {},
    onUsage,
    onRequest,
    onActivity,
    onContext,
    onCompacted,
    onSteerable
  } = options
  signal?.throwIfAborted()
  const grouped = process.platform !== 'win32'
  const evidenceOnly = evidenceTools(options)
  const ask = options.mcp?.env?.STORYBENCH_ARC ? undefined : options.ask
  // Storybench compacts Claude sessions at 400k tokens on every model. The
  // rule is built in, so inherited switches cannot turn compaction off.
  const { DISABLE_COMPACT, DISABLE_AUTO_COMPACT, ...inherited } = env ?? process.env
  const launchEnv = {
    ...inherited,
    ...(options.mcp && evidenceOnly && { ENABLE_TOOL_SEARCH: 'false' }),
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(claudeCompactWindow)
  }
  const child = spawn(executable, argumentsFor(options, ask, evidenceOnly), {
    cwd,
    env: launchEnv,
    detached: grouped,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  })
  if (options.background) runInBackground(child)

  return new Promise((resolve, reject) => {
    let failure, timer, session, result
    let diagnostic = ''
    let streamed = false
    let hasText = false
    const pending = new Set()
    const seen = new Set()
    const finishedTools = new Set()
    let usage = claudeUsage(onRequest),
      earlier
    const steers = new Map()
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })

    function kill(signalName) {
      if (!child.pid) return
      try {
        if (grouped) process.kill(-child.pid, signalName)
        else child.kill(signalName)
      } catch {
        // Already exited.
      }
    }
    function stop(error) {
      if (failure) return
      failure = error
      pending.clear()
      dropSteers()
      child.stdin.end()
      kill('SIGINT')
      timer = setTimeout(() => kill('SIGKILL'), 2000)
      timer.unref()
    }
    const abort = () => stop(signal.reason || new DOMException('Stopped', 'AbortError'))
    const send = (message) => child.stdin.write(JSON.stringify(message) + '\n')
    const say = (content, uuid) =>
      send({
        type: 'user',
        ...(uuid && { uuid }),
        session_id: session || sessionId || '',
        parent_tool_use_id: null,
        message: { role: 'user', content }
      })
    // Claude Code reads stdin during a turn and adds the message before the
    // next model request. Resolves true once the model has it.
    function steer(content, uuid) {
      if (failure || result || !child.stdin.writable) return Promise.resolve(false)
      const { promise, resolve } = Promise.withResolvers()
      steers.set(uuid, resolve)
      say(content, uuid)
      return promise
    }
    function dropSteers() {
      for (const resolve of steers.values()) resolve(false)
      steers.clear()
    }

    async function control({ request_id: id, request }) {
      if (typeof id !== 'string' || !id || seen.has(id))
        throw Error('Invalid Claude Code permission request.')
      seen.add(id)
      pending.add(id)
      const response =
        request?.subtype === 'can_use_tool'
          ? {
              subtype: 'success',
              request_id: id,
              response: await permission(request, approve, ask, () => pending.has(id))
            }
          : { subtype: 'error', request_id: id, error: 'Unsupported Storybench control request.' }
      if (pending.delete(id)) send({ type: 'control_response', response })
    }

    function text(delta) {
      if (typeof delta !== 'string' || !delta) return
      hasText = true
      onText(delta)
    }

    function receive(message) {
      if (message.type === 'control_request') return void control(message).catch(stop)
      if (message.type === 'control_cancel_request') return pending.delete(message.request_id)
      // Permission requests may come from delegated work. Its transcript stays separate.
      if (message.parent_tool_use_id) return
      if (message.type === 'user' && steers.has(message.uuid)) {
        if (hasText) onText('\n\n')
        steers.get(message.uuid)(true)
        steers.delete(message.uuid)
        return
      }
      const init = message.type === 'system' && message.subtype === 'init'
      if (init && ['bypassPermissions', 'auto', 'acceptEdits'].includes(message.permissionMode)) {
        throw Error('Claude Code did not start in manual approval mode.')
      }
      if ((init || message.type === 'result') && message.session_id) {
        const id = message.session_id
        if (typeof id !== 'string' || (sessionId && id !== sessionId) || (session && id !== session)) {
          throw Error('Claude Code returned an unexpected session.')
        }
        if (!session) {
          session = id
          onSession(id)
        }
      }
      if (init) onSteerable?.(steer)
      if (message.type === 'system' && message.subtype === 'compact_boundary') {
        const meta = message.compact_metadata
        const after = contextTokens(meta?.post_tokens)
        if (after !== undefined) onContext?.(after)
        onCompacted?.({ before: contextTokens(meta?.pre_tokens), after, trigger: meta?.trigger })
      }
      if (onContext && message.type === 'assistant' && !message.error) {
        // The latest main-loop request approximates the session's context.
        const u = message.message?.usage
        const size = contextTokens(
          (u?.input_tokens ?? 0) +
            (u?.cache_read_input_tokens ?? 0) +
            (u?.cache_creation_input_tokens ?? 0) +
            (u?.output_tokens ?? 0)
        )
        if (size) onContext(size)
      }
      if (onUsage) {
        const fresh = usage.update(message)
        if (fresh || message.type === 'result') {
          const snapshot = usage.snapshot(message.type === 'result' ? message : undefined)
          if (snapshot) onUsage(earlier ? combineUsage([earlier, snapshot]) : snapshot)
          if (message.type === 'result' && snapshot) {
            earlier = earlier ? combineUsage([earlier, snapshot]) : snapshot
            usage = claudeUsage(onRequest)
          }
        }
      }
      if (message.type === 'user' && onActivity && Array.isArray(message.message?.content)) {
        let finished = false
        for (const block of message.message.content) {
          const id = block.tool_use_id
          if (block.type !== 'tool_result' || typeof id !== 'string' || !id || finishedTools.has(id))
            continue
          if (finishedTools.size === 512) finishedTools.delete(finishedTools.values().next().value)
          finishedTools.add(id)
          finished = true
        }
        if (finished) onActivity()
      } else if (message.type === 'stream_event') {
        const event = message.event
        if (event.type === 'message_start') streamed = false
        if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
          onStatus('Using ' + String(event.content_block.name).slice(0, 160))
        }
        if (event.type === 'content_block_delta') {
          const delta = event.delta
          if (delta?.type === 'text_delta') {
            streamed = true
            text(delta.text)
          } else if (
            (delta?.type === 'thinking_delta' &&
              typeof delta.thinking === 'string' &&
              delta.thinking.length) ||
            (delta?.type === 'input_json_delta' &&
              typeof delta.partial_json === 'string' &&
              delta.partial_json.length)
          ) {
            onActivity?.()
          }
        }
      } else if (message.type === 'assistant' && !message.error && !streamed) {
        // Claude replays complete blocks after streaming. Only use them as a fallback.
        for (const block of message.message?.content || []) {
          if (block.type === 'text') text(block.text)
        }
      } else if (message.type === 'result') {
        // A message sent as the turn ended starts the next one in this process.
        // Stay open for its answer.
        const more = steers.size && !message.is_error && message.subtype === 'success'
        pending.clear()
        if (!message.is_error && message.subtype === 'success' && !hasText) text(message.result)
        if (more) return
        result = message
        dropSteers()
        child.stdin.end()
      }
    }

    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      diagnostic = (diagnostic + chunk).slice(-2000)
    })
    child.on('error', stop)
    child.stdout.on('error', stop)
    child.stdin.on('error', (error) => {
      if (error.code !== 'EPIPE') stop(error)
    })
    lines.on('error', stop)
    lines.on('line', (line) => {
      if (failure || result || !line.trim()) return
      try {
        receive(JSON.parse(line))
      } catch (error) {
        stop(error instanceof SyntaxError ? Error('Invalid Claude Code stream.') : error)
      }
    })
    child.once('close', (code) => {
      signal?.removeEventListener('abort', abort)
      clearTimeout(timer)
      pending.clear()
      dropSteers()
      if (failure) return reject(failure)
      if (result?.is_error || result?.subtype !== 'success' || code !== 0) {
        const reason =
          result?.errors?.[0] ||
          (result?.is_error && result.result) ||
          result?.terminal_reason ||
          diagnostic.trim() ||
          result?.subtype ||
          'No final response.'
        return reject(Error('Claude Code: ' + String(reason).slice(0, 2000)))
      }
      resolve()
    })
    signal?.addEventListener('abort', abort, { once: true })
    say(prompt)
  })
}

// Summarize a saved session with Claude Code's built-in /compact. Resolves
// with the reported token counts, or rejects when no compaction happened.
export async function compactClaude(options) {
  let compacted
  await runClaude({
    ...options,
    compact: true,
    mcp: undefined,
    ask: undefined,
    approve: async () => false,
    prompt: '/compact',
    onText: () => {},
    onContext: undefined,
    onCompacted: (meta) => (compacted = meta)
  })
  if (!compacted) throw Error('Claude Code did not compact the conversation.')
  return compacted
}
