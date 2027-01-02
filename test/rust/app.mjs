import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join, basename } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { fixtures } from './fixtures.mjs'

const { PARITY_ENGINE: engine, PARITY_SNAPSHOT: snapshot, PARITY_DIR: dir } = process.env
assert(['control', 'native'].includes(engine) && dir && snapshot, 'Use run.mjs')
const native = engine === 'native'
export const command = native ? process.env.PARITY_BIN : process.execPath
export const prefix = native ? [] : [join(snapshot, 'bin/storybench.js')]
const cwd = native ? join(import.meta.dirname, '../..') : snapshot

export async function connect(root, project, mode, surface) {
  const args = [...prefix, 'mcp', '--root', root]
  if (project) args.push('--project', project)
  if (surface) args.push('--surface', Buffer.from(JSON.stringify(surface)).toString('base64url'))
  const env = { ...process.env }
  if (mode) env.STORYBENCH_CHAT_MODE = mode
  const client = new Client({ name: 'parity', version: '1' })
  try {
    await client.connect(new StdioClientTransport({ command, args, cwd, env }))
    async function call(name, input) {
      const response = await client.callTool({ name, arguments: input })
      const text = response.content[0].text
      if (response.isError) throw Error(text)
      return JSON.parse(text)
    }
    return {
      client,
      call,
      admin: (operation, parameters) => call('workspace_admin', { operation, parameters })
    }
  } catch (error) {
    await client.close()
    throw error
  }
}

// Test-side Store call sites talk to the same API as the page, including readback.
// projectFolder is synchronous in the fixtures. Resolve it from the real manifests.
function fixtureStore(root, url) {
  async function api(route, body) {
    const response = await fetch(
      url + '/api/' + route,
      body === undefined
        ? {}
        : {
            method: 'POST',
            headers: { Origin: url, 'X-Storybench': '1' },
            body: Buffer.isBuffer(body) ? body : JSON.stringify(body)
          }
    )
    const value = await response.json()
    if (!response.ok) throw Object.assign(Error(route + ' ' + value.error), { status: response.status })
    return value
  }
  async function tool(name, args) {
    const { client, call } = await connect(root)
    try {
      return await call(name, args)
    } finally {
      await client.close()
    }
  }
  return {
    root,
    close() {},
    list: () => api('state'),
    async get(id) {
      const project = (await api('state?project=' + id)).projects.find((p) => p.id === id)
      assert(project, 'Missing ' + id)
      return project
    },
    projectFolder(id) {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const folder = join(root, entry.name)
        const manifest = join(folder, '.storybench.json')
        if (existsSync(manifest) && JSON.parse(readFileSync(manifest)).id === id) return folder
      }
      throw Error('Missing project manifest ' + id)
    },
    async path(id, fileId) {
      const project = await this.get(id)
      return join(root, project.folder, project.files.find((f) => f.id === fileId).path)
    },
    create: (data) => api('create', data),
    createSample: () => api('sample', {}),
    createOutput: (id, data) => api('output/' + id, data),
    projectBrief: (id) => api('project-brief/' + id),
    async update(id, patch, actor = 'user', revision) {
      if (actor === 'agent')
        return tool('update_project', {
          projectId: id,
          revision: revision ?? (await this.get(id)).revision,
          ...patch
        })
      assert.equal(actor, 'user')
      return api('update/' + id, { patch, revision })
    },
    configure: (data) => api('configure', data),
    async addFile(id, opts, source) {
      const query = new URLSearchParams({ name: basename(source), ...opts })
      return api('add/' + id + '?' + query, await readFile(source))
    },
    release: (id, fileId, patch = {}) => api('release/' + id, { fileId, patch }),
    deliverable: (id, fileId, patch) => api('deliverable/' + id, { fileId, patch }),
    retireProject: (id, retired, revision) => api('update/' + id, { patch: { retired }, revision }),
    retireProduction: (id, retired, revision) => api('retire-production/' + id, { retired, revision }),
    ...(native
      ? { importSource: (id, opts) => tool('import_source', { projectId: id, ...opts }) }
      : {
          importRequests: (id) => api('import-requests/' + id),
          async requestImport(id, opts) {
            const { requestId } = await tool('import_source', { projectId: id, ...opts })
            return (await this.importRequests(id)).find((request) => request.id === requestId)
          }
        }),
    reference(projectId, action, input) {
      if (action === 'analyze') {
        const { id, version, findings } = input
        return tool('record_findings', { projectId, id, version, findings })
      }
      return api('reference' + (projectId ? '/' + projectId : ''), { action, input })
    },
    async propose(scope, input) {
      // There is no public proposal writer. Seed this one legacy settings fixture
      // using its frozen file format. All decisions/changes go to the server.
      assert.equal(scope, null)
      const { makeProposal } = await import(pathToFileURL(join(snapshot, 'lib/storage-style.js')))
      const file = join(root, '.storybench/settings.json')
      const data = JSON.parse(await readFile(file))
      makeProposal(data, input)
      await writeFile(file, JSON.stringify(data))
      return data.proposal
    }
  }
}

export async function start(root, port = 0, options = {}, updates, extra = {}) {
  assert(root.startsWith(dir + '/') && port === 0)
  assert.equal(updates, undefined, 'Requires an offline update fixture')
  const env = { ...process.env, HOME: options.home ?? process.env.HOME }
  assert(env.HOME.startsWith(dir + '/'))
  const dispose = await fixtures(options, extra, env, command, prefix)
  const child = spawn(command, [...prefix, 'serve', '--root', root, '--port', '0'], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'inherit']
  })
  let closing = false
  const exited = once(child, 'exit')
  child.once('exit', (code, signal) => {
    if (!closing || (code !== 0 && signal !== 'SIGTERM')) {
      console.error('Unexpected server exit', code, signal)
      process.exitCode = 1
    }
  })
  function close(done) {
    if (!closing) {
      closing = true
      child.kill('SIGTERM')
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
      exited.finally(() => {
        clearTimeout(timer)
        dispose()
      })
    }
    if (done) exited.then(() => done())
    return exited
  }
  try {
    let output = ''
    const ready = Promise.withResolvers()
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      output += chunk
      const url = output.match(/http:\/\/127\.0\.0\.1:\d+(?=[/\s])/)
      if (url) ready.resolve(url[0])
    })
    const timeout = setTimeout(() => ready.reject(Error('No URL in ' + output)), 20000)
    exited.then(() => ready.reject(Error('Server exited before ready ' + output)), ready.reject)
    const url = await ready.promise.finally(() => clearTimeout(timeout))
    const response = await fetch(url + '/api/identity', { signal: AbortSignal.timeout(10000) })
    assert.deepEqual(await response.json(), { app: 'storybench-next', root })
    const csp = response.headers.get('content-security-policy')
    const origins = csp?.match(/frame-src\s+(http:\/\/127\.0\.0\.1:\d+)\s+(http:\/\/127\.0\.0\.1:\d+)/)
    assert(origins, 'Missing preview origins in ' + csp)
    const [, deckOrigin, htmlOrigin] = origins
    assert.equal(new Set([url, deckOrigin, htmlOrigin]).size, 3)
    const server = {
      close,
      closeAllConnections: () => close(),
      address: () => ({ address: new URL(url).hostname, port: Number(new URL(url).port) })
    }
    return { server, url, store: fixtureStore(root, url), deckOrigin, htmlOrigin }
  } catch (error) {
    await close()
    throw error
  }
}
