import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm, stat, symlink, writeFile, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Store } from '../lib/store.js'
import { reviewFrame } from '../lib/review-frame.js'
import { runtimeEnv } from '../lib/platform.js'
import { directoryLink, windows } from './test-platform.js'

const exec = promisify(execFile)
const run = (tool, args, options) => exec(tool, args, { env: runtimeEnv(), ...options })
const box = { x: 0.25, y: 0.25, w: 0.5, h: 0.5 }

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'storybench-frame-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new Store(path.join(dir, 'Library'))
  const { id } = await store.create({ name: 'Team demo', template: 'walkthrough' })
  async function annotate(file, props) {
    const draft = await store.addFile(
      id,
      { kind: 'draft', mode: props.slide ? 'slides' : 'video' },
      file
    )
    const p = await store.update(id, { notes: [{ fileId: draft.id, text: 'Check this', ...props }] })
    return (output) => reviewFrame(store.root, id, p.notes[0].id, output)
  }
  return { dir, annotate, store }
}

async function pixels(file) {
  const { stdout } = await run(
    'ffmpeg',
    ['-v', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
    { encoding: 'buffer' }
  )
  return (x, y) => Array.from(stdout.subarray((y * 64 + x) * 3, (y * 64 + x + 1) * 3))
}

test('extracts the start of a video range, marks its normalized box and protects existing files', async (t) => {
  const { dir, annotate, store } = await fixture(t)
  const file = path.join(dir, 'footage.mp4')
  await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=black:s=64x64:d=1',
    '-f',
    'lavfi',
    '-i',
    'color=white:s=64x64:d=1',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=d=2',
    '-filter_complex',
    '[0:v][1:v]concat=n=2:v=1:a=0[v]',
    '-map',
    '[v]',
    '-map',
    '2:a',
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
    file
  ])
  const extract = await annotate(file, { time: 1.2, end: 1.8, box })
  const output = path.join(dir, 'note.png')
  assert.equal(await extract(output), output)
  if (!windows) assert.equal((await stat(output)).mode & 0o077, 0)
  const pixel = await pixels(output)
  assert.ok(pixel(32, 32).every((n) => n > 230))
  const [r, g, b] = pixel(16, 26)
  assert.ok(r > 210 && g < 95 && b < 95)
  await assert.rejects(extract(output), /EEXIST/)
  await assert.rejects(extract(path.join(store.root, 'preview.png')), /outside the library/)
  const link = path.join(dir, 'alias')
  await symlink(store.root, link, directoryLink)
  await assert.rejects(extract(path.join(link, 'preview.png')), /outside the library/)
})

test('image notes use a private temporary PNG and disguised playlists are rejected', async (t) => {
  const { dir, annotate } = await fixture(t)
  const file = path.join(dir, 'slide.png')
  await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=white:s=64x64:d=1',
    '-frames:v',
    '1',
    file
  ])
  const extract = await annotate(file, { slide: 3 })
  const image = await extract()
  t.after(() => rm(image, { force: true }))
  assert.equal(path.isAbsolute(image), true)
  assert.equal((await readFile(image)).toString('ascii', 1, 4), 'PNG')
  assert.ok((await pixels(image))(32, 32).every((n) => n > 230))
  const playlist = path.join(dir, 'playlist.mp4')
  await writeFile(playlist, 'ffconcat version 1.0\nfile slide.png\n')
  const rejected = await annotate(playlist, { time: 0 })
  await assert.rejects(rejected(path.join(dir, 'no.png')), /Could not decode/)
})
