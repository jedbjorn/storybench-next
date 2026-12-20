import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { canvaService } from '../lib/canva.js'
import { start } from '../lib/server.js'
import { fixtureClient } from './test-platform.js'
import { canvaFixture } from './canva-fixture.js'

async function fixture(t, runAgent) {
  const home = await mkdtemp(join(tmpdir(), 'storybench-canva-'))
  await fixtureClient(home, 'codex')
  const fake = canvaFixture()
  const options = {
    home,
    env: { PATH: home },
    listModels: async () => [{ id: 'sol', name: 'Sol', default: true }],
    runAgent,
    canvaFetch: fake.canvaFetch
  }
  const { url, store, server } = await start(join(home, 'Library'), 0, options)
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await rm(home, { recursive: true, force: true })
  })
  const post = (body, route = 'canva', origin = url) =>
    fetch(url + '/api/' + route, {
      method: 'POST',
      headers: { origin, 'x-storybench': '1' },
      body: JSON.stringify(body)
    })
  async function api(body, route) {
    const res = await post(body, route)
    const result = await res.json()
    assert.ok(res.ok, result.error)
    return result
  }
  async function begin(credentials) {
    const { authorizationUrl } = await api({ action: 'connect', credentials })
    const link = new URL(authorizationUrl)
    const q = link.searchParams
    assert.equal(q.get('code_challenge_method'), 'S256')
    assert.equal(
      q.get('resource'),
      credentials ? 'https://api.canva.com/connect/v1/mcp' : 'https://mcp.canva.com/mcp'
    )
    assert.equal(q.get('redirect_uri'), url + '/oauth/callback')
    assert.doesNotMatch(authorizationUrl, /secret/)
    const callback = (params = 'code=granted') =>
      fetch(q.get('redirect_uri') + '?state=' + q.get('state') + '&' + params, {
        headers: { 'sec-fetch-site': 'cross-site' }
      })
    return { link, callback }
  }
  return { home, store, url, post, api, begin, fake, options }
}

test('Canva OAuth is origin guarded, single-use, verified and scoped to one library', async (t) => {
  const { home, store, url, post, api, begin, fake, options } = await fixture(t)
  assert.equal((await post({ action: 'connect' }, 'canva', 'https://outside.invalid')).status, 403)
  assert.equal((await post({ action: 'connect', url: 'https://outside.invalid' })).status, 400)
  assert.equal((await api({ action: 'status' })).connected, false)
  assert.equal(fake.requests.length, 0)
  const { link, callback } = await begin()
  assert.equal(link.origin, 'https://mcp.canva.com')
  assert.equal((await fetch(url + '/oauth/callback?state=bad&code=wrong')).status, 403)
  assert.equal(fake.requests.length, 1)
  assert.equal((await callback()).status, 200)
  assert.equal((await callback()).status, 403)
  const verifier = fake.requests[1].body.get('code_verifier')
  assert.equal(
    createHash('sha256').update(verifier).digest('base64url'),
    link.searchParams.get('code_challenge')
  )
  assert.deepEqual(await api({ action: 'status' }), {
    connected: true,
    redirectUrl: url + '/oauth/callback',
    message: ''
  })
  assert.equal(fake.calls.length, 0)
  const folder = join(home, '.local/state/storybench-next')
  const saved = (await readdir(folder)).find((f) => f.startsWith('canva-'))
  assert.ok(saved)
  if (process.platform !== 'win32') assert.equal((await stat(join(folder, saved))).mode & 0o777, 0o600)
  assert.equal(canvaService({ root: 'other' }, options).forTurn(), undefined)
  assert.ok(canvaService(store, options).forTurn())
  fake.expired = true
  await Promise.all([api({ action: 'check' }), api({ action: 'check' })])
  assert.equal(
    fake.requests.filter((r) => r.body instanceof URLSearchParams && r.body.has('refresh_token')).length,
    1
  )
  assert.equal(fake.requests.at(-1).authorization, 'Bearer renewed')
  for (const { body } of fake.requests.filter((r) => r.url.endsWith('/token')))
    assert.equal(body.get('resource'), 'https://mcp.canva.com/mcp')
  assert.equal((await api({ action: 'disconnect' })).connected, false)
  assert.equal(canvaService(store, options).forTurn(), undefined)
  await writeFile(join(folder, saved), '{private-token')
  const corrupt = await api({ action: 'status' })
  assert.equal(corrupt.invalid, true)
  assert.doesNotMatch(JSON.stringify(corrupt), /private-token/)
  assert.equal((await api({ action: 'disconnect' })).connected, false)
})

test('Canva registration fallback handles denial and refuses empty tool lists', async (t) => {
  const { api, post, begin, fake } = await fixture(t)
  fake.blocked = true
  assert.equal((await post({ action: 'connect' })).status, 400)
  const credentials = { client_id: 'app', client_secret: 'secret' }
  const { link, callback } = await begin(credentials)
  assert.equal(link.href.split('?')[0], 'https://www.canva.com/api/oauth/authorize')
  await callback('error=access_denied')
  assert.match((await api({ action: 'status' })).message, /cancelled/)
  fake.empty = true
  await (await begin(credentials)).callback()
  assert.equal((await api({ action: 'status' })).connected, false)
  fake.empty = false
  await (await begin(credentials)).callback()
  assert.equal((await api({ action: 'status' })).connected, true)
  assert.equal(
    fake.requests.find((r) => r.url.endsWith('/token')).authorization,
    'Basic ' + btoa('app:secret')
  )
  assert.equal(fake.requests.at(-1).url, 'https://api.canva.com/connect/v1/mcp')
  assert.equal(
    fake.requests.find((r) => r.url.endsWith('/token')).body.get('resource'),
    'https://api.canva.com/connect/v1/mcp'
  )
})

test('production lead discovers Canva operations without credentials and denied uploads stay local', async (t) => {
  let projectId
  const { api, post, store, fake, begin } = await fixture(t, async (run) => {
    assert.match(run.prompt, /canva tool as lead for all thumbnail creation and revisions/)
    assert.match(run.prompt, /unless the creator explicitly opts out of Canva/)
    assert.doesNotMatch(JSON.stringify(run.mcp), /private-token|private-refresh/)
    const client = new Client({ name: 'fixture', version: '1' })
    try {
      await client.connect(new StdioClientTransport(run.mcp))
      const call = async (args) => client.callTool({ name: 'canva', arguments: { projectId, ...args } })
      const result = async (args) => JSON.parse((await call(args)).content[0].text)
      assert.deepEqual(await result({}), ['search-designs', 'upload-asset-from-url', 'save-page'])
      const search = { operation: 'search-designs' }
      assert.deepEqual((await result(search)).inputSchema, { type: 'object' })
      assert.equal(
        (await result({ ...search, parameters: { query: 'studio' } })).content[0].text,
        'Studio tour'
      )
      assert.equal(
        (
          await call({
            operation: 'upload-asset-from-url',
            parameters: { url: 'https://example.org/photo' }
          })
        ).isError,
        true
      )
      run.onText('Found a design.')
    } finally {
      await client.close()
    }
  })
  projectId = (await store.create({ name: 'Studio', template: 'walkthrough' })).id
  await (await begin()).callback()
  assert.equal(
    (
      await post(
        { name: 'canva', args: { projectId }, session: randomUUID(), root: store.root },
        'worker',
        ''
      )
    ).status,
    403
  )
  const chat = (body) => api(body, 'chat/' + projectId)
  let state = await chat({
    action: 'send',
    text: 'Find my Canva design',
    surface: { mode: 'video', page: 'story' }
  })
  let denied = false
  for (let i = 0; state.live && i < 120; i++) {
    const { id, approval } = state.live
    if (approval) {
      assert.match(approval.title, /upload-asset/)
      await chat({ action: 'approve', turn: id, request: approval.id, allow: false })
      denied = true
    }
    await delay(50)
    state = await chat({ action: 'read' })
  }
  assert.equal(state.live, undefined)
  assert.equal(state.turns[0].error, null)
  assert.ok(denied)
  assert.deepEqual(fake.calls, [{ name: 'search-designs', arguments: { query: 'studio' } }])
})

test('Canva download references stay in one turn and never reveal signed URLs', async (t) => {
  const { store, options, fake, begin } = await fixture(t)
  const { id: projectId } = await store.create({ name: 'Temporary project' })
  await (await begin()).callback()
  const canva = canvaService(store, options)
  const call = canva.forTurn()
  const signal = AbortSignal.timeout(10000)
  const url = 'https://media.canva.com/page.png?sig=private'
  const payload = { thumbnails: [{ page: 1, url }] }
  fake.response = {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload
  }
  const result = await call({ projectId, operation: 'search-designs', parameters: {} }, signal)
  assert.doesNotMatch(JSON.stringify(result), /sig=private/)
  const reference = JSON.parse(result.content[0].text).thumbnails[0].url
  const save = { projectId, operation: 'save-page', parameters: { name: 'example', url: reference } }
  await assert.rejects(canva.forTurn()(save, signal), /this turn/)
  const image = await call(save, signal)
  assert.equal(image.path, 'Assets/example.png')
  assert.equal(fake.requests.at(-1).authorization, null)
  await canva.action({ action: 'disconnect' }, 'http://127.0.0.1:4716')
  await assert.rejects(call(save, signal), { name: 'AbortError' })
})
