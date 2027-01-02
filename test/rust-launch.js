import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const repo = resolve(import.meta.dirname, '..')
const target = resolve(process.env.CARGO_TARGET_DIR || join(repo, 'target'))
const windows = process.platform === 'win32'
const executable = windows ? 'storybench.exe' : 'storybench'
const binary = resolve(process.env.STORYBENCH_BIN || join(target, 'release', executable))
const resources = resolve(process.env.STORYBENCH_TEST_RESOURCES || repo)
const cache = resolve(process.env.STORYBENCH_TEST_CACHE || join(homedir(), '.cache/storybench-next'))
const plugins = { video: 'storybench-video', slides: 'storybench-slides' }
const assets = {
  '/': 'web/index.html',
  '/app.js': 'web/app.js',
  '/templates.js': 'lib/templates.js',
  '/arc-choice.js': 'lib/arc-choice.js',
  '/lucide.js': 'node_modules/lucide/dist/umd/lucide.min.js',
  '/inter.woff2': 'node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2',
  '/manrope.woff2': 'node_modules/@fontsource-variable/manrope/files/manrope-latin-wght-normal.woff2'
}

async function cli(options, args, { shim = false, status = 0 } = {}) {
  const command = shim ? process.execPath : binary
  const argv = shim ? [join(repo, 'bin/storybench.js'), ...args] : args
  const result = await new Promise((resolve, reject) => {
    execFile(command, argv, { ...options, timeout: 10000 }, (error, stdout, stderr) => {
      if (error && !Number.isInteger(error.code)) return reject(error)
      resolve({ status: error?.code ?? 0, stdout, stderr })
    })
  })
  assert.equal(result.status, status, result.stderr || result.stdout)
  return result
}

async function start(options, args) {
  const child = spawn(binary, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk))
  const ready = Promise.withResolvers()
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    stdout += chunk
    const match = stdout.match(/http:\/\/127\.0\.0\.1:[1-9]\d*(?=\s)/)
    if (match) ready.resolve(match[0])
  })
  const exited = once(child, 'close')
  exited.then(([status, signal]) => {
    ready.reject(Error(`Server exited (${signal ?? status})\n${stdout}${stderr}`))
  }, ready.reject)
  const timeout = setTimeout(() => ready.reject(Error(`No server URL\n${stdout}${stderr}`)), 15000)
  const stop = async () => {
    child.stdin.end()
    const kill = setTimeout(() => child.kill('SIGKILL'), 5000)
    try {
      const [status, signal] = await exited
      assert.equal(status, 0, `Server shutdown failed (${signal ?? status})\n${stderr}`)
    } finally {
      clearTimeout(kill)
    }
  }
  // An early exit can close the pipe before cleanup ends stdin.
  child.stdin.on('error', (error) => ready.reject(error))
  try {
    return { url: await ready.promise, stop }
  } catch (error) {
    child.kill('SIGKILL')
    await exited.catch(() => {})
    throw error
  } finally {
    clearTimeout(timeout)
  }
}

async function createSampleInBrowser(url) {
  const { launchBrowser } = await import('./browser-driver.js')
  const browser = await launchBrowser()
  try {
    const context = await browser.newContext({ viewport: { width: 1580, height: 1040 } })
    await context.route('**/*', (route) =>
      new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort()
    )
    const page = await context.newPage()
    page.setDefaultTimeout(10000)
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    const response = await page.goto(url)
    assert.equal(response.status(), 200)
    await page.getByRole('button', { name: 'Try sample deck', exact: true }).click()
    await page.getByRole('button', { name: 'Create sample', exact: true }).click()
    const deck = page.frameLocator('iframe[title="Live deck"]')
    await deck.locator('#departure.is-active').waitFor()
    await page.getByRole('button', { name: 'Next slide', exact: true }).click()
    await deck.locator('#route.is-active').waitFor()
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
  }
}

test(
  'native CLI, web assets, sample deck, bundled plugins and MCP work from a disposable library',
  { timeout: 90000 },
  async () => {
    await mkdir(cache, { recursive: true })
    const trial = await mkdtemp(join(await realpath(cache), 'native-launch-'))
    const home = join(trial, 'home')
    const root = join(trial, 'Library with spaces')
    const path = join(trial, 'bin')
    const temp = join(trial, 'tmp')
    const env = {
      PATH: path,
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: join(home, 'AppData', 'Local'),
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      XDG_CACHE_HOME: join(home, '.cache'),
      TMPDIR: temp,
      TEMP: temp,
      TMP: temp,
      STORYBENCH_BIN: binary
    }
    if (windows) {
      env.SystemRoot = process.env.SystemRoot
      env.WINDIR = process.env.WINDIR
    }

    try {
      await Promise.all(
        [root, path, temp, env.APPDATA, env.LOCALAPPDATA].map((dir) => mkdir(dir, { recursive: true }))
      )
      const cliOptions = { cwd: trial, env }
      const rootArgs = ['--root', root]
      const version = JSON.parse(await readFile(join(repo, 'package.json'), 'utf8')).version
      const metadata = JSON.parse(await readFile(join(resources, 'package.json'), 'utf8'))
      assert.equal(metadata.name, 'storybench-next')
      assert.equal(metadata.version, version)
      if (process.env.STORYBENCH_TEST_RESOURCES) {
        for (const file of ['lib/server.js', 'lib/store.js']) {
          await assert.rejects(access(join(resources, file)), { code: 'ENOENT' })
        }
      }
      assert.match((await cli(cliOptions, ['help', ...rootArgs], { shim: true })).stdout, /\bprobe\b/)
      assert.ok((await cli(cliOptions, ['-h', ...rootArgs])).stdout.includes(root))
      assert.match(
        (await cli(cliOptions, ['frame', ...rootArgs], { shim: true, status: 1 })).stderr,
        /--project ID --note ID/
      )

      await cli(cliOptions, ['skills', ...rootArgs])
      for (const plugin of Object.values(plugins)) {
        assert.deepEqual(
          await readFile(join(root, '.opencode', 'skills', plugin, 'SKILL.md')),
          await readFile(join(resources, 'plugins', plugin, 'SKILL.md'))
        )
      }

      const server = await start(cliOptions, [
        'serve',
        ...rootArgs,
        '--port',
        '0',
        '--shutdown-on-stdin-close'
      ])
      const url = server.url
      const portArgs = ['--port', new URL(url).port]
      const get = (route, options) =>
        fetch(url + route, { ...options, signal: AbortSignal.timeout(10000) })
      async function json(route, body) {
        const response = await get(
          '/api/' + route,
          body === undefined
            ? {}
            : {
                method: 'POST',
                headers: { Origin: url, 'X-Storybench': '1' },
                body: JSON.stringify(body)
              }
        )
        assert.equal(response.status, 200, route)
        return response.json()
      }
      try {
        const identity = await json('identity')
        assert.equal(identity.app, 'storybench-next')
        const actualRoot = windows
          ? identity.root.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
          : identity.root
        assert.equal(actualRoot, await realpath(root))
        assert.equal(
          (await cli(cliOptions, ['probe', ...rootArgs, ...portArgs], { shim: true })).stdout.trim(),
          'open'
        )
        assert.match(
          (
            await cli(cliOptions, ['probe', '--root', join(trial, 'Other library'), ...portArgs], {
              status: 1
            })
          ).stderr,
          /port .+ busy/i
        )
        for (const [route, file] of Object.entries(assets)) {
          const response = await get(route)
          assert.equal(response.status, 200, route)
          assert.deepEqual(
            Buffer.from(await response.arrayBuffer()),
            await readFile(join(resources, file)),
            route
          )
        }
        assert.deepEqual((await json('state')).projects, [])
        assert.equal((await json('chat/library', { action: 'read' })).toolPermissions, 'allow')

        if (process.env.STORYBENCH_TEST_BROWSER === '1') await createSampleInBrowser(url)
        else await json('sample', {})
        const { projects } = await json('state')
        const sample = projects.find(
          ({ projectOnly, mode, name }) => !projectOnly && mode === 'slides' && /Tideglass/.test(name)
        )
        assert.ok(sample, 'Sample slide production is missing')
        assert.equal(sample.beats.length, 3)
        const deck = sample.files.find((file) => file.name === 'index.html')
        assert.equal(deck.mode, 'slides')
        const view = await json(`deck/${sample.id}/${deck.id}`)
        const deckUrl = new URL(view.url)
        assert.equal(deckUrl.hostname, '127.0.0.1')
        assert.notEqual(deckUrl.origin, url)
        const response = await fetch(deckUrl, { signal: AbortSignal.timeout(10000) })
        assert.equal(response.status, 200)
        assert.match(await response.text(), /storybench-bridge\.js/)

        const client = new Client({ name: 'native-launch-check', version: '1' })
        try {
          await client.connect(
            new StdioClientTransport({
              command: binary,
              args: ['mcp', ...rootArgs],
              ...cliOptions
            }),
            { timeout: 10000 }
          )
          const { tools } = await client.listTools(undefined, { timeout: 10000 })
          assert.ok(tools.some(({ name }) => name === 'workspace_overview'))
          for (const [mode, plugin] of Object.entries(plugins)) {
            const result = await client.callTool(
              { name: 'pipeline_skill', arguments: { projectId: sample.id, mode, step: 'setup' } },
              undefined,
              { timeout: 10000 }
            )
            const message = result.content[0]?.text
            assert.ok(!result.isError && message, message || `Missing ${plugin} pipeline guidance`)
            const guide = JSON.parse(message)
            const pluginRoot = join(resources, 'plugins', plugin)
            for (const [field, file] of Object.entries({
              tools: 'tools',
              skill: 'skills/setup/SKILL.md',
              delegation: 'delegation.md'
            })) {
              assert.equal(
                await realpath(guide[field]),
                await realpath(join(pluginRoot, file)),
                `${plugin} ${field}`
              )
            }
            assert.ok(guide.check.endsWith(' check --deep'), `${plugin} check command`)
          }
        } finally {
          await client.close()
        }
      } finally {
        await server.stop()
      }
      // A successful shutdown also releases the listener for a later desktop launch.
      assert.equal((await cli(cliOptions, ['probe', ...rootArgs, ...portArgs])).stdout.trim(), 'start')
    } finally {
      await rm(trial, { recursive: true, force: true, maxRetries: 5 })
    }
  }
)
