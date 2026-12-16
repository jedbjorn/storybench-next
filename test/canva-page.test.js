import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../lib/store.js'
import { saveCanvaPage } from '../lib/canva-page.js'

const preview = 'https://media.canva.com/page?signature=private'
const exported = 'https://export-download.canva.com/page?signature=private'
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'storybench-canva-page-'))
  const store = new Store(root)
  t.after(async () => {
    store.close()
    await rm(root, { force: true, recursive: true })
  })
  const { id: projectId } = await store.create({ name: 'Film', template: 'walkthrough' })
  const save = (fetch, { url = preview, name = 'Page.jpg', signal } = {}) =>
    saveCanvaPage(store, { projectId, parameters: { url, name } }, signal, fetch)
  return { store, projectId, save }
}

test('Canva exports follow approved redirects without credentials and register distinct image assets', async (t) => {
  const { store, projectId, save } = await fixture(t)
  const requests = []
  const fetch = async (url, init) => {
    requests.push({ url, init })
    if (url === exported) return Response.redirect('https://download.canva.com/page')
    return new Response(png, { headers: { 'content-type': 'application/octet-stream' } })
  }
  const first = await save(fetch, { url: exported })
  const second = await save(fetch)
  assert.deepEqual(
    requests.map((r) => r.url),
    [exported, 'https://download.canva.com/page', preview]
  )
  for (const { init } of requests) {
    assert.equal(init.redirect, 'manual')
    assert.equal(init.credentials, 'omit')
    assert.equal(init.headers, undefined)
    assert.ok(init.signal)
  }
  assert.equal(first.path, 'Assets/Page.png')
  assert.equal(second.path, 'Assets/Page (2).png')
  assert.notEqual(first.id, second.id)
  assert.deepEqual(await readFile(await store.path(projectId, first.id)), png)
  for (const [signature, ext] of [
    ['ffd8ffe0', 'jpg'],
    ['52494646080000005745425056503820', 'webp']
  ]) {
    const item = await save(async () => new Response(Buffer.from(signature, 'hex')), { name: 'Cover' })
    assert.equal(item.path, 'Assets/Cover.' + ext)
  }
  const project = await store.get(projectId)
  assert.equal(project.files.length, 4)
  assert(project.files.every((f) => f.kind === 'asset'))
  const history = await store.history(projectId)
  assert.equal(history.at(-1).actor, 'agent')
  assert.doesNotMatch(JSON.stringify({ project, history }), /signature=private/)
})

test('Canva downloads reject unsafe paths, hosts and redirect targets before contacting them', async (t) => {
  const { store, projectId, save } = await fixture(t)
  const seen = []
  const fetch = async (url) => {
    seen.push(url)
    return Response.redirect('https://example.org/page?signature=private')
  }
  for (const url of [
    'https://media.canva.com.evil.test/page',
    'https://user@media.canva.com/page',
    'https://media.canva.com:8080/page',
    'http://download.canva.com/page',
    'file:///tmp/page.png',
    'malformed'
  ])
    await assert.rejects(save(fetch, { url }), /Canva/)
  await assert.rejects(save(fetch, { name: '../page.png' }), /file name/)
  assert.deepEqual(seen, [])
  await assert.rejects(save(fetch), /Canva/)
  assert.deepEqual(seen, [preview])
  assert.equal((await store.get(projectId)).files.length, 0)
})

test('Canva downloads enforce streamed size, image signature and cancellation without leaking URLs', async (t) => {
  const { store, projectId, save } = await fixture(t)
  await assert.rejects(
    save(async () => new Response('<svg/>', { headers: { 'content-type': 'image/png' } })),
    /PNG/
  )
  await assert.rejects(
    save(async () => new Response(png, { headers: { 'content-length': '999999999' } })),
    /20 MiB/
  )
  const chunk = Buffer.alloc(1024 * 1024)
  png.copy(chunk)
  let cancelled = false
  let remaining = 24
  const body = new ReadableStream({
    pull(controller) {
      if (remaining-- > 0) controller.enqueue(chunk)
      else controller.close()
    },
    cancel() {
      cancelled = true
    }
  })
  await assert.rejects(
    save(async () => new Response(body)),
    /20 MiB/
  )
  assert(cancelled)
  await assert.rejects(
    save(async (url) => {
      throw Error('Failed: ' + url)
    }),
    (error) => !error.message.includes('private')
  )
  const controller = new AbortController()
  await assert.rejects(
    save(
      async () => {
        controller.abort()
        return new Response(png)
      },
      { signal: controller.signal }
    ),
    { name: 'AbortError' }
  )
  assert.equal((await store.get(projectId)).files.length, 0)
})
