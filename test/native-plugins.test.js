import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { nativePlugin, pipeline, referenceHandoff } from '../lib/agents.js'
import { runtimeEnv } from '../lib/platform.js'
import { python } from './test-platform.js'

test('both native plugins initialize, resolve every step and respect the browser override', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'Storybench native α '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  assert.throws(() => nativePlugin('../tools'), /Unknown/)
  for (const mode of ['video', 'slides']) {
    const base = nativePlugin('storybench-' + mode)
    for (const name of ['NOTICE', 'LICENSE', 'SKILL.md', 'delegation.md'])
      assert(existsSync(join(base, name)), name)
    const plan = pipeline(mode, 'setup', root)
    assert.match(
      plan.handoff.join(' '),
      /workspace_admin discover.*includeArchived=true.*create_productions.*edit_production.*archived=true.*archived=false/
    )
    const draft = pipeline(mode, mode === 'slides' ? 'build' : 'draft', root)
    assert.match(
      draft.handoff.join(' '),
      /project_context scope html.*Assets\/<name>\/index\.html.*register_artifact/
    )
    if (mode === 'slides')
      assert.match(draft.handoff.join(' '), /Drafts\/Slides\/<version>\/index\.html/)
    for (const step of plan.steps) {
      const { skill } = pipeline(mode, step, root)
      assert.equal(skill, join(base, 'skills', step, 'SKILL.md'))
      const body = readFileSync(skill, 'utf8')
      assert(body.includes('name: storybench-' + mode + '-' + step))
      assert(body.replace(/\r?\n/g, '\r\n').length < 2500, skill)
    }
    const file = mode === 'video' ? 'demo.mov' : 'demo.pdf'
    const reader = referenceHandoff({ path: file, role: 'example' }).optional
    assert(reader.argv.some((arg) => arg.startsWith(base)))
    const entry = mode === 'video' ? 'channel.py' : 'deck.py'
    execFileSync(python, ['-B', join(plan.tools, entry), 'init', plan.workspace])
    assert(pipeline(mode, 'setup', root).configured)
    const profile = JSON.parse(readFileSync(plan.profile, 'utf8'))
    assert.equal(profile.working?.agents, undefined)
    profile.working = { notes: 'Keep existing notes', agents: { delegate: true, model: 'legacy-model' } }
    const saved = JSON.stringify(profile)
    writeFileSync(plan.profile, saved)
    const shown = JSON.parse(
      execFileSync(python, ['-B', join(plan.tools, entry), 'show', '--dir', plan.workspace, '--json'], {
        env: runtimeEnv(),
        encoding: 'utf8'
      })
    )
    assert.deepEqual((mode === 'video' ? shown.channel : shown).working, {
      notes: 'Keep existing notes'
    })
    assert.equal(readFileSync(plan.profile, 'utf8'), saved)
    const script =
      mode === 'video'
        ? 'import kit; print(kit.find_browser())'
        : 'import browser; print(browser.find())'
    const result = execFileSync(python, ['-B', '-c', script], {
      cwd: plan.tools,
      encoding: 'utf8',
      env: { ...process.env, CHROMIUM: process.execPath, DECK_BROWSER: '' }
    })
    assert.equal(result.trim(), process.execPath)
  }
  assert.match(
    readFileSync(join(nativePlugin('storybench-video'), 'templates/brand/fonts.conf'), 'utf8'),
    /\/opt\/homebrew\/etc\/fonts/
  )
})

test('native cutlist renders inside a project folder with an apostrophe', { timeout: 30000 }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "Storybench director's cut α "))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = runtimeEnv()
  const tools = join(nativePlugin('storybench-video'), 'tools')
  const options = { cwd: root, env, encoding: 'utf8' }
  execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=red:s=96x54:r=30:d=1',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=1',
      '-c:v',
      'libx264',
      '-threads',
      '1',
      '-c:a',
      'aac',
      'source.mp4'
    ],
    options
  )
  writeFileSync(join(root, 'resolved.json'), JSON.stringify({ keeps: [{ n: 1, start: 0.1, end: 0.3 }] }))
  execFileSync(
    python,
    [
      '-B',
      join(tools, 'cutlist.py'),
      'render',
      'resolved.json',
      'source.mp4',
      'cut.mp4',
      '--workdir',
      join(root, 'work')
    ],
    options
  )
  assert.equal(readFileSync(join(root, 'work', 'concat.txt'), 'ascii'), 'file seg-001.mkv\n')
  const result = execFileSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=codec_name,nb_frames',
      '-of',
      'json',
      'cut.mp4'
    ],
    options
  )
  assert.deepEqual(JSON.parse(result).streams, [{ codec_name: 'h264', nb_frames: '6' }])
})

test('native vertical renders inside a project folder with an apostrophe', { timeout: 30000 }, (t) => {
  const env = runtimeEnv()
  try {
    execFileSync('rsvg-convert', ['--version'], { env, stdio: 'ignore' })
  } catch (error) {
    if (error.code === 'ENOENT') return t.skip('Requires the optional SVG production tool')
    throw error
  }
  const root = mkdtempSync(join(tmpdir(), "Storybench director's cut α "))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const plugin = nativePlugin('storybench-video')
  const options = { cwd: root, env, encoding: 'utf8' }
  writeFileSync(join(root, 'transcript.json'), JSON.stringify({ segments: [] }))
  writeFileSync(
    join(root, 'spec.json'),
    JSON.stringify({
      transcript: 'transcript.json',
      beats: [{ card: { lines: ['Opening'] }, seconds: 0.2 }]
    })
  )
  execFileSync(
    python,
    [
      '-B',
      join(plugin, 'tools/vertical.py'),
      'spec.json',
      'vertical.mp4',
      '--brand',
      join(plugin, 'templates/brand/brand.json'),
      '--workdir',
      join(root, 'work')
    ],
    options
  )
  assert.equal(readFileSync(join(root, 'work', 'concat.txt'), 'ascii'), 'file beat-01.mkv\n')
  const result = execFileSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=width,height',
      '-of',
      'json',
      'vertical.mp4'
    ],
    options
  )
  assert.deepEqual(JSON.parse(result).streams, [{ width: 1080, height: 1920 }])
  const audio = execFileSync(
    'ffmpeg',
    ['-v', 'error', '-i', 'vertical.mp4', '-vn', '-ac', '1', '-f', 's16le', '-'],
    { ...options, encoding: 'buffer' }
  )
  assert.ok(audio.length > 0 && audio.every((sample) => sample === 0))
})
