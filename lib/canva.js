import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  exchangeAuthorization,
  refreshAuthorization,
  registerClient,
  startAuthorization
} from '@modelcontextprotocol/sdk/client/auth.js'
import { z } from 'zod'
import { attachBoard } from './canva-board.js'
import { saveCanvaPage, uploadArtwork } from './canva-page.js'
import { agentEnv, discover } from './chat.js'
import { check, readJSON, writeText } from './storage-files.js'

// Both connector paths expose generation alongside editing. Review new operations
// before exposing them, including direct calls that skip tool discovery.
const editingTools = new Set(
  `search fetch search-designs search-folders list-folder-items list-comments
   create-folder move-item-to-folder resolve-shortlink get-assets list-brand-kits
   read-design get-design-pages get-design-thumbnails get-design-edit-link
   upload-asset-from-url export-design
   copy-design merge-designs edit-design start-editing-transaction
   perform-editing-operations commit-editing-transaction cancel-editing-transaction
   request-edit-review search-brand-templates get-brand-template-dataset
   get-design-dataset create-design-from-brand-template autofill-design get-design-tool-job`.split(/\s+/)
)

// Canva's public MCP host advertises dynamic registration. Apps provisioned
// in the Developer Portal use a different issuer, token endpoint and resource.
const automatic = 'https://mcp.canva.com'
const registered = 'https://www.canva.com'
const scope = 'design:meta:read design:content:read design:content:write asset:read asset:write'
const setup = z.discriminatedUnion('action', [
  z.strictObject({ action: z.enum(['status', 'disconnect', 'check']) }),
  z.strictObject({
    action: z.literal('connect'),
    credentials: z
      .strictObject({
        client_id: z.string().trim().min(1).max(256),
        client_secret: z.string().trim().min(1).max(1024)
      })
      .optional()
  })
])

function oauth({ custom, clientInformation }, fetchFn) {
  return {
    clientInformation,
    fetchFn,
    resource: custom ? 'https://api.canva.com/connect/v1/mcp' : automatic + '/mcp',
    ...(custom && {
      metadata: {
        authorization_endpoint: registered + '/api/oauth/authorize',
        token_endpoint: 'https://api.canva.com/auth/v1/oauth/token',
        response_types_supported: ['code']
      }
    })
  }
}

// Give the model short, turn-local references instead of asking it to
// reproduce signed Canva download URLs in tool calls and chat history.
function pageReferences(result, pages) {
  function replace(value) {
    if (typeof value === 'string') {
      if (/^https:\/\/(?:media|download|export-download)\.canva\.com\//i.test(value)) {
        const key = 'canva-page-' + (pages.size + 1)
        pages.set(key, value)
        return key
      }
      return value
    }
    if (Array.isArray(value)) return value.map(replace)
    if (!value || typeof value !== 'object') return value
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replace(item)]))
  }
  const output = replace(result)
  for (const item of output.content || []) {
    if (item.type !== 'text') continue
    try {
      item.text = JSON.stringify(replace(JSON.parse(item.text)))
    } catch {
      /* Plain text */
    }
  }
  return output
}

export function canvaService(store, { home = homedir(), env = agentEnv(), canvaFetch = fetch } = {}) {
  const { root } = store
  async function local(input, signal) {
    const executable = discover(env).find((c) => c.id === 'codex')?.executable
    check(executable, 'Install Codex to use this connection.')
    const { codexCanva } = await import('./canva-codex.js')
    return codexCanva({ executable, env, cwd: home }, input, signal)
  }
  const folder = join(home, '.local/state/storybench-next')
  const file = join(folder, 'canva-' + createHash('sha256').update(root).digest('hex') + '.json')
  const fetchFn = (url, options) =>
    canvaFetch(url, {
      ...options,
      redirect: 'error',
      signal: AbortSignal.any([options.signal, AbortSignal.timeout(15000)].filter(Boolean))
    })
  let pending, message, session
  function save(data) {
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    check(lstatSync(folder).isDirectory(), 'Invalid settings folder.')
    writeText(file, JSON.stringify(data), 0o600)
  }
  function load() {
    if (!session && existsSync(file)) {
      let data
      try {
        data = readJSON(file)
      } catch {
        throw Error('Could not read the saved Canva connection.')
      }
      check(
        data?.codex === true || (data?.tokens?.access_token && data.clientInformation?.client_id),
        'Invalid Canva settings.'
      )
      session = { data, controller: new AbortController() }
    }
    return session
  }

  function connected(data) {
    save(data)
    session?.controller.abort()
    session = { data, controller: new AbortController() }
    message = ''
    pending = null
  }

  async function begin(redirectUrl, credentials) {
    const attempt = { state: randomUUID(), redirectUrl, custom: !!credentials }
    pending = attempt
    message = ''
    if (!credentials) {
      // Only probe the local account on explicit Connect, never on page load.
      const tools = await local({}, AbortSignal.timeout(20000)).catch(() => null)
      check(pending === attempt, 'Sign-in superseded.')
      if (tools?.length) {
        connected({ codex: true })
        return { connected: true, codex: true, redirectUrl }
      }
    }
    try {
      attempt.clientInformation =
        credentials ??
        (await registerClient(automatic, {
          clientMetadata: {
            client_name: 'Storybench',
            redirect_uris: [redirectUrl],
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none'
          },
          scope,
          fetchFn
        }))
      const { authorizationUrl, codeVerifier } = await startAuthorization(
        credentials ? registered : automatic,
        { ...oauth(attempt, fetchFn), redirectUrl, scope, state: attempt.state }
      )
      check(pending === attempt, 'Sign-in superseded.')
      attempt.codeVerifier = codeVerifier
      attempt.expires = Date.now() + 10 * 60 * 1000
      return { authorizationUrl: authorizationUrl.href }
    } catch {
      if (pending === attempt) pending = null
      throw Error(
        'Could not start Canva sign-in. Check your connection or use a Canva developer app below.'
      )
    }
  }

  async function callback(query) {
    const attempt = pending
    check(
      attempt?.codeVerifier &&
        !attempt.used &&
        attempt.state === query.get('state') &&
        attempt.expires > Date.now(),
      'Invalid or expired Canva sign-in. Return to MCP setup and try again.',
      403
    )
    attempt.used = true
    try {
      const authorizationCode = query.get('code')
      if (!authorizationCode || query.has('error')) {
        message = 'Canva sign-in was cancelled or denied.'
        return
      }
      const { custom, clientInformation, codeVerifier, redirectUrl } = attempt
      const tokens = await exchangeAuthorization(custom ? registered : automatic, {
        ...oauth(attempt, fetchFn),
        authorizationCode,
        codeVerifier,
        redirectUri: redirectUrl
      })
      const data = { custom, clientInformation, tokens }
      await remote(data, {}, AbortSignal.timeout(20000))
      if (pending !== attempt) return
      connected(data)
    } catch {
      if (pending === attempt)
        message =
          'Could not verify access to Canva tools. Check your account and app permissions, then reconnect.'
    } finally {
      if (pending === attempt) pending = null
    }
  }

  async function remote(data, { operation, parameters }, signal) {
    const client = new Client({ name: 'Storybench', version: '1' })
    const transport = new StreamableHTTPClientTransport(new URL(oauth(data).resource), {
      requestInit: { headers: { Authorization: 'Bearer ' + data.tokens.access_token } },
      fetch: (url, options) =>
        canvaFetch(url, {
          ...options,
          redirect: 'error',
          signal: AbortSignal.any([signal, options.signal].filter(Boolean))
        })
    })
    try {
      await client.connect(transport, { signal })
      const tools = []
      let cursor
      do {
        const page = await client.listTools({ cursor }, { signal })
        tools.push(...page.tools)
        cursor = page.nextCursor
      } while (cursor && tools.length < 500)
      check(tools.length, 'Canva tools unavailable.')
      if (!operation) return tools.map((tool) => tool.name)
      const tool = tools.find((item) => item.name === operation)
      if (!tool) return { error: 'Unknown Canva operation. List the available operations first.' }
      if (!parameters) return { description: tool.description, inputSchema: tool.inputSchema }
      signal.throwIfAborted()
      return await client.callTool({ name: operation, arguments: parameters }, undefined, {
        signal,
        timeout: 90000
      })
    } finally {
      await client.close()
    }
  }

  async function refresh(current, data) {
    const tokens = await refreshAuthorization(data.custom ? registered : automatic, {
      ...oauth(data, fetchFn),
      refreshToken: data.tokens.refresh_token
    })
    current.controller.signal.throwIfAborted()
    const updated = { ...data, tokens }
    save(updated)
    current.data = updated
  }

  // Bind each lead to the connection active at turn start. Disconnect or
  // reconnect invalidates outstanding calls, including a token refresh.
  function forTurn() {
    let current
    try {
      current = load()
    } catch {
      return
    }
    if (!current) return
    const pages = new Map()
    return async function call(input, channel) {
      const signal = AbortSignal.any([channel, current.controller.signal, AbortSignal.timeout(100000)])
      signal.throwIfAborted()
      if (input.operation === 'attach-thumbnail-board') return attachBoard(store, input, call, signal)
      if (input.operation === 'save-page') {
        if (!input.parameters)
          return {
            description:
              'Save one returned Canva image in Assets. Supply url (canva-page-... from this turn) and a fresh name.',
            inputSchema: {
              type: 'object',
              properties: { url: { type: 'string' }, name: { type: 'string' } },
              required: ['url', 'name']
            }
          }
        const url = pages.get(input.parameters.url)
        check(url, 'Choose a page returned by Canva in this turn.')
        return saveCanvaPage(
          store,
          { projectId: input.projectId, parameters: { url, name: input.parameters.name } },
          signal,
          canvaFetch
        )
      }
      const artwork = input.operation === 'upload-artwork'
      if (!artwork && input.operation && !editingTools.has(input.operation))
        return {
          error:
            'Unsupported Canva operation. Use copy-design and native edits without Canva AI or document imports.'
        }
      if (artwork)
        return uploadArtwork(
          store,
          input,
          () =>
            execute({
              operation: 'create-upload-url',
              parameters: { user_intent: 'Upload an approved image layer for native Canva editing.' }
            }),
          signal,
          canvaFetch
        )
      return execute(input)

      async function execute(input) {
        const { data } = current
        try {
          let result
          try {
            result = data.codex ? await local(input, signal) : await remote(data, input, signal)
          } catch (error) {
            if (error.code !== 401 || !data.tokens?.refresh_token) throw error
            if (data === current.data) {
              current.refresh ??= refresh(current, data).finally(() => {
                current.refresh = null
              })
              await current.refresh
            }
            signal.throwIfAborted()
            result = await remote(current.data, input, signal)
          }
          if (!input.operation)
            return [
              ...result.filter((name) => editingTools.has(name)),
              ...(result.includes('create-upload-url') ? ['upload-artwork'] : []),
              ...(result.includes('read-design') ? ['attach-thumbnail-board'] : []),
              'save-page'
            ]
          return input.parameters ? pageReferences(result, pages) : result
        } catch {
          if (input.parameters)
            throw Error(
              'Could not confirm the Canva result. Check Canva before retrying to avoid duplicate changes.'
            )
          throw Error('Canva request failed. Check the connection in Connect agents → MCP setup.')
        }
      }
    }
  }

  async function action(input, base) {
    const parsed = setup.safeParse(input)
    check(parsed.success, 'Invalid Canva setup request.')
    const { action, credentials } = parsed.data
    const redirectUrl = base + '/oauth/callback'
    if (action === 'connect') return begin(redirectUrl, credentials)
    if (action === 'disconnect') {
      rmSync(file, { force: true })
      pending = null
      session?.controller.abort()
      session = null
      message = ''
    }
    if (action === 'check') {
      const call = forTurn()
      check(call, 'Connect Canva first.')
      await call({}, AbortSignal.timeout(20000))
      message = ''
    }
    try {
      const account = load()
      return { connected: !!account, ...(account?.data.codex && { codex: true }), redirectUrl, message }
    } catch {
      return {
        connected: false,
        invalid: true,
        redirectUrl,
        message: 'Cannot read the saved Canva connection. Disconnect and try again.'
      }
    }
  }
  return { action, callback, forTurn }
}
