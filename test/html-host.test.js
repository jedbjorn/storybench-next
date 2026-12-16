import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { start } from '../lib/server.js'
import { directoryLink } from './test-platform.js'

async function setup(t, files) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'storybench-html-'))
  const { url, htmlOrigin, deckOrigin, store, server } = await start(path.join(temp, 'Library'), 0, {
    home: temp
  })
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve))
    await rm(temp, { recursive: true, force: true })
  })
  const { id, folder } = await store.create({ name: 'HTML project' })
  const root = path.join(store.root, folder)
  for (const [file, contents] of Object.entries(files)) {
    const target = path.join(root, file)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, contents)
  }
  const project = await store.get(id)
  const route = (file) => id + '/' + project.files.find((f) => f.path === file).id
  const endpoint = (file) => url + '/api/html/' + route(file)
  return { url, htmlOrigin, deckOrigin, root, endpoint, route }
}

test('HTML assets open in a separate sandbox with local scripts, data and ranged media', async (t) => {
  const file = 'Assets/My site/Scene #1.HTM'
  const source = '<script type="module" src="lib/app.mjs"></script>'
  const { url, htmlOrigin, deckOrigin, endpoint, route } = await setup(t, {
    [file]: source,
    'Assets/My site/lib/app.mjs': 'import "./other.js"',
    'Assets/My site/lib/other.js': 'window.ready = true',
    'Assets/My site/art.css': 'body { color: red }',
    'Assets/My site/data.json': '[42]',
    'Assets/My site/video.webm': '0123456789'
  })
  const open = endpoint(file)
  assert.equal((await fetch(open, { headers: { Origin: 'null' } })).status, 403)
  const preview = new URL((await (await fetch(open)).json()).url)
  assert.equal(preview.origin, htmlOrigin)
  assert.notEqual(htmlOrigin, url)
  assert.notEqual(htmlOrigin, deckOrigin)
  const main = await fetch(url)
  assert.ok(main.headers.get('content-security-policy').includes(htmlOrigin))
  const page = await fetch(preview)
  assert.equal(await page.text(), source)
  assert.match(page.headers.get('content-type'), /^text\/html/)
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer')
  assert.equal(page.headers.get('cache-control'), 'no-store')
  const policy = page.headers.get('content-security-policy')
  assert.match(policy, /sandbox allow-scripts;/)
  assert.doesNotMatch(policy, /allow-same-origin/)
  assert.ok(policy.includes('frame-ancestors ' + url))
  assert.ok(policy.includes('connect-src ' + new URL('.', preview)))
  for (const [name, type] of [
    ['lib/app.mjs', 'text/javascript'],
    ['lib/other.js', 'text/javascript'],
    ['art.css', 'text/css'],
    ['data.json', 'application/json']
  ]) {
    const resource = await fetch(new URL(name + '?v=3', preview), {
      method: 'HEAD',
      headers: { Origin: 'null' }
    })
    assert.equal(resource.status, 200)
    assert.equal(resource.headers.get('content-type').split(';')[0], type)
    assert.equal(resource.headers.get('access-control-allow-origin'), 'null')
  }
  const range = await fetch(new URL('video.webm', preview), { headers: { Range: 'bytes=1-3' } })
  assert.equal(range.status, 206)
  assert.equal(await range.text(), '123')
  const redirect = await fetch(open + '?open', { redirect: 'manual' })
  assert.equal(redirect.status, 302)
  const target = new URL(redirect.headers.get('location'))
  assert.equal(target.origin, htmlOrigin)
  assert.notEqual(target.href, preview.href)
  assert.equal(await (await fetch(target)).text(), source)
  const raw = await fetch(url + '/media/' + route(file))
  assert.match(raw.headers.get('content-disposition'), /^attachment/)
})

test('Only indexed dependencies under the selected folder are available, even after edits', async (t) => {
  const file = 'Assets/Map/index.html'
  const deck = 'Drafts/Slides/review/index.html'
  const css = 'Assets/Map/theme/main.css'
  const { root, endpoint } = await setup(t, {
    [file]: 'map',
    [deck]: 'deck',
    [css]: 'original',
    'Assets/Map/.hidden': 'hidden',
    'Assets/Maps/secret.txt': 'another folder',
    'Assets/loose.html': 'single page',
    'Assets/main.css': 'unrelated',
    'Release/Video/index.html': 'release',
    'Release/Video/episode.mp4': 'another release',
    'root.html': 'standalone'
  })
  for (const name of [deck, css]) assert.equal((await fetch(endpoint(name))).status, 404)
  const open = async (name) => (await (await fetch(endpoint(name))).json()).url
  const preview = await open(file)
  const resource = new URL('theme/main.css', preview)
  assert.equal(await (await fetch(resource)).text(), 'original')
  await writeFile(path.join(root, css), 'edited')
  assert.equal(await (await fetch(resource)).text(), 'edited')
  await writeFile(path.join(root, 'Assets/Map/new.txt'), 'new')
  for (const name of [
    'new.txt',
    '.hidden',
    '../Maps/secret.txt',
    '..%2FMaps%2Fsecret.txt',
    '/api/state',
    '/index.html'
  ]) {
    assert.equal((await fetch(new URL(name, preview))).status, 404, name)
  }
  assert.equal((await fetch(preview, { method: 'POST' })).status, 404)
  const loose = await open('Assets/loose.html')
  assert.equal(await (await fetch(loose)).text(), 'single page')
  assert.equal((await fetch(new URL('main.css', loose))).status, 404)
  const standalone = await open('root.html')
  assert.equal((await fetch(new URL('Assets/main.css', standalone))).status, 404)
  const release = await open('Release/Video/index.html')
  assert.equal(await (await fetch(release)).text(), 'release')
  assert.equal((await fetch(new URL('episode.mp4', release))).status, 404)
  const dir = path.join(root, 'Assets/Map/theme')
  await rename(dir, dir + '-old')
  await symlink(path.join(root, 'Assets'), dir, directoryLink)
  assert.equal((await fetch(resource)).status, 404)
})
