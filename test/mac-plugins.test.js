import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { pluginCheckout, pluginDirectory, pipeline, referenceHandoff } from '../lib/agents.js'

const source =
  process.env.STORYBENCH_TEST_SOURCE || process.env.STORYBENCH_TEST_PLUGINS || pluginCheckout()
const arch = source && resolve(source, 'plugins/arch-linux')
test('Darwin rejects an unprepared checkout, including an explicit override', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'Unprepared-'))
  const prior = process.env.STORYBENCH_PLUGINS
  t.after(() => {
    if (prior === undefined) delete process.env.STORYBENCH_PLUGINS
    else process.env.STORYBENCH_PLUGINS = prior
    rmSync(root, { recursive: true, force: true })
  })
  process.env.STORYBENCH_PLUGINS = root
  mkdirSync(join(root, 'plugins/arch-linux'), { recursive: true })
  assert.equal(pluginCheckout('darwin'), undefined)
  assert.equal(pluginCheckout('linux'), root)
  mkdirSync(join(root, 'plugins/macos'))
  assert.equal(pluginCheckout('darwin'), root)
  assert.equal(pluginDirectory(root, 'darwin'), join(root, 'plugins/macos'))
  assert.equal(pluginDirectory(root, 'linux'), join(root, 'plugins/arch-linux'))
})
test(
  'macOS preparation isolates the plugin copy, preserves deck scripts and supports all pipeline handoffs',
  {
    skip:
      !arch || !existsSync(arch)
        ? 'Set STORYBENCH_TEST_PLUGINS to a trusted source ai-plugins checkout'
        : false
  },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), 'Mac plugin test-'))
    const dest = join(root, 'Private copy')
    const original = process.env.STORYBENCH_PLUGINS
    process.env.STORYBENCH_PLUGINS = dest
    t.after(() => {
      if (original === undefined) delete process.env.STORYBENCH_PLUGINS
      else process.env.STORYBENCH_PLUGINS = original
      rmSync(root, { recursive: true, force: true })
    })
    const prepare = (target) =>
      execFileSync(process.execPath, ['scripts/prepare-macos-plugins.js', source, target], {
        stdio: 'pipe'
      })
    const other = join(root, 'Unrelated')
    mkdirSync(join(other, 'plugins/macos'), { recursive: true })
    assert.throws(() => prepare(other), /unrelated folder/)
    prepare(dest)
    prepare(dest)
    assert.equal(pluginCheckout(), dest)
    const mac = pluginDirectory(dest)
    assert.equal(mac, join(dest, 'plugins/macos'))
    const conf = 'video-pipeline/templates/brand/fonts.conf'
    assert.match(readFileSync(join(mac, conf), 'utf8'), /\/opt\/homebrew\/etc\/fonts/)
    assert.doesNotMatch(readFileSync(join(arch, conf), 'utf8'), /\/opt\/homebrew\/etc\/fonts/)
    for (const name of ['deck.js', 'presenter.js']) {
      const script = join('presentation-pipeline/engine', name)
      assert.deepEqual(readFileSync(join(mac, script)), readFileSync(join(arch, script)))
    }
    for (const mode of ['video', 'slides']) {
      const plan = pipeline(mode, 'setup', root)
      for (const step of plan.steps) {
        const { skill } = pipeline(mode, step, root)
        assert(skill.startsWith(mac))
        assert(existsSync(skill))
      }
      const file = mode === 'video' ? 'demo.mov' : 'demo.pdf'
      const reader = referenceHandoff({ path: file, role: 'example' }).optional
      assert(reader.argv.some((arg) => arg.startsWith(mac)))
      const entry = mode === 'video' ? 'channel.py' : 'deck.py'
      execFileSync('python3', ['-B', join(plan.tools, entry), 'init', plan.workspace])
      assert(pipeline(mode, 'setup', root).configured)
      const find =
        mode === 'video'
          ? 'import clips_fetch; print(clips_fetch.find_browser(None))'
          : 'import browser; print(browser.find())'
      const result = execFileSync('python3', ['-B', '-c', find], {
        cwd: plan.tools,
        encoding: 'utf8',
        env: { ...process.env, CHROMIUM: process.execPath, DECK_BROWSER: '' }
      })
      assert.equal(result.trim(), process.execPath)
    }
  }
)
