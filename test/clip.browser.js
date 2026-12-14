import { launchBrowser, codec, movieType } from './browser-driver.js'
import { runtimeEnv } from '../lib/platform.js'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import assert from 'node:assert/strict'
import { start } from '../lib/server.js'
import { pluginCheckout, pluginDirectory, pluginName } from '../lib/agents.js'
import { python } from './test-platform.js'

const checkout = process.env.STORYBENCH_TEST_PLUGINS || pluginCheckout()
const plugin = checkout && resolve(pluginDirectory(checkout), pluginName('presentation-pipeline'))
if (!plugin || !existsSync(join(plugin, 'tools/build.py'))) {
  console.log('SKIP clip review. Set STORYBENCH_TEST_PLUGINS to a trusted ai-plugins checkout.')
  process.exit(0)
}

const exec = promisify(execFile)
const run = (tool, args, options) => exec(tool, args, { env: runtimeEnv(), ...options })
const tmp = await mkdtemp(join(tmpdir(), 'storybench-clip-'))
const root = join(tmp, 'Library')
const { url, store, server, deckOrigin } = await start(root, 0, { home: tmp })
let browser
try {
  const { id, folder } = await store.create({ name: 'Clip review', template: 'presentation' })
  // A red poster and intro switch to blue at 1s. Verify the exported frame is
  // actually blue, so a paused poster or a jump to the beginning cannot pass.
  await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=red:s=320x180:r=10:d=1',
    '-f',
    'lavfi',
    '-i',
    'color=blue:s=320x180:r=10:d=4',
    '-filter_complex',
    '[0:v][1:v]concat=n=2:v=1:a=0',
    '-c:v',
    ...codec,
    join(tmp, 'sample.' + movieType)
  ])
  const deck = {
    title: 'Review training clips',
    slides: [
      {
        id: 'intro',
        title: 'Introduction',
        layout: 'title',
        heading: 'Recording examples',
        notes: ['Review the clips.']
      },
      {
        id: 'demo',
        title: 'Demo',
        layout: 'media',
        heading: 'Using the editor',
        tabs: [
          { label: 'Overview', placeholder: 'Example' },
          { label: 'Playback', video: 'sample.' + movieType, alt: 'Recording playback', poster_at: 0.1 }
        ],
        notes: ['Check the transition to blue.']
      }
    ]
  }
  await writeFile(join(tmp, 'deck.json'), JSON.stringify(deck))
  await run(python, [
    '-B',
    join(plugin, 'tools/build.py'),
    tmp,
    '--brand',
    join(plugin, 'templates/brand/brand.json'),
    '--out',
    join(root, folder, 'Drafts/Slides/Tour')
  ])
  browser = await launchBrowser()
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 }, serviceWorkers: 'block' })
  page.setDefaultTimeout(7500)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/*', (route) =>
    [url, deckOrigin].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort()
  )
  await page.goto(url + '/#p/' + id + '/review')
  await page.locator('.ga-open').first().click()
  const click = (name) => page.getByRole('button', { name, exact: true }).click()
  const clip = page.frameLocator('iframe[title="Live deck"]').locator('video')
  await page.getByLabel('Draft version').waitFor()
  assert.equal(await page.getByLabel('Draft version').locator('option').count(), 1)
  await click('Next slide')
  await click('Next stage')
  await clip.waitFor()
  await click('Draw box')
  const [x, y] = await clip.evaluate((video) => {
    video.currentTime = 2.5
    const box = video.getBoundingClientRect()
    return [Math.floor(box.x + box.width / 2), Math.floor(box.y + box.height / 2)]
  })
  const anchor = page
    .locator('.rv-anchor span')
    .filter({ hasText: 'Slide 2 · Stage 2 · Playback · 00:02.5' })
  await anchor.waitFor()
  const surface = await page.locator('.review-overlay').boundingBox()
  await page.mouse.move(surface.x + surface.width * 0.18, surface.y + surface.height * 0.18)
  await page.mouse.down()
  await page.mouse.move(surface.x + surface.width * 0.34, surface.y + surface.height * 0.28)
  await page.mouse.up()
  await page.getByLabel('Feedback', { exact: true }).fill('Keep this blue frame visible for longer.')
  await click('Add note')
  await page.locator('.rv-note').waitFor()
  await anchor.waitFor()
  await click('Previous slide')
  await clip.waitFor({ state: 'hidden' })
  await page.locator('.rv-jump').click()
  await anchor.waitFor()
  assert(await clip.evaluate((v) => v.paused && Math.abs(v.currentTime - 2.5) < 0.05))
  const [note] = (await store.get(id)).notes
  assert.equal(note.time, 2.5)
  assert.equal(note.slideKey, 'demo')
  assert.equal(note.stage, 2)
  assert.ok(note.box.w > 0.1)
  const image = join(tmp, 'marked.png')
  await run(process.execPath, [
    'bin/storybench.js',
    'frame',
    '--root',
    root,
    '--project',
    id,
    '--note',
    note.id,
    '--output',
    image
  ])
  const { stdout: pixel } = await run(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      image,
      '-vf',
      'crop=1:1:' + x + ':' + y,
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      '-'
    ],
    { encoding: 'buffer' }
  )
  assert(
    pixel[2] > 210 && pixel[0] < 40 && pixel[1] < 40,
    'Marked frame did not seek to the selected clip time, RGB ' + [...pixel].join(',')
  )
  assert.deepEqual(errors, [])
  console.log(
    'PASS grouped live deck, tabbed clip timestamp, box, paused note jump and blue-frame CLI capture'
  )
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  await rm(tmp, { recursive: true, force: true })
}
