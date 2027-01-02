import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { assertMovedSource, assertNoImportQueue } from './import-receipt.mjs'
import { legacyBin } from './launch.mjs'
import { StdioClientTransport } from './replay-transport.mjs'

async function immediateSource(t) {
  const trial = process.env.SB_MCP_TRIAL
  const root = join(trial, 'replay import library')
  const camera = join(trial, 'replay imports', 'Camera')
  const original = join(camera, 'Day 1', 'Take 1.mp4')
  const hidden = join(camera, '.metadata')
  await mkdir(join(camera, 'Day 1'), { recursive: true })
  await writeFile(original, 'take one')
  await writeFile(hidden, 'leave me')

  const client = new Client({ name: 'local-integration', version: '1' })
  t.after(() => client.close())
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [legacyBin, 'mcp', '--root', root]
    })
  )
  async function call(name, args) {
    const reply = await client.callTool({ name, arguments: args })
    const { text } = reply.content[0]
    if (reply.isError) throw Error(text)
    return JSON.parse(text)
  }
  const tool = (await client.listTools()).tools.find(({ name }) => name === 'import_source')
  assert.equal(tool.annotations.destructiveHint, true)
  const project = await call('create_project', { template: 'walkthrough', name: 'Import' })
  const projectId = project.id
  const production = join(root, project.folder)
  const args = { projectId, paths: [camera, original], folder: 'recordings/raw' }
  const path = 'Source/recordings/raw/Camera/Day 1/Take 1.mp4'
  const skipped = [{ from: hidden, reason: 'hidden' }]
  const first = await call('import_source', args)
  const imported = await assertMovedSource(first, {
    from: original,
    path,
    text: 'take one',
    revision: project.revision + 1,
    production,
    skipped
  })
  await assertNoImportQueue(root)

  await mkdir(join(camera, 'Day 1'), { recursive: true })
  await writeFile(original, 'take two')
  await assert.rejects(
    call('import_source', { ...args, paths: [original, join(camera, 'missing.mp4')] }),
    /Not found/
  )
  assert.equal(await readFile(original, 'utf8'), 'take two')
  await assert.rejects(call('import_source', { projectId, paths: ['Take 1.mp4'] }), /absolute/)
  const second = await call('import_source', args)
  const replacement = await assertMovedSource(second, {
    from: original,
    path: 'Source/recordings/raw/Camera/Day 1/Take 1 (2).mp4',
    text: 'take two',
    revision: first.revision + 1,
    production,
    skipped
  })
  assert.notEqual(replacement.id, imported.id)
  assert.equal(await readFile(join(production, path), 'utf8'), 'take one')
  assert.equal(await readFile(hidden, 'utf8'), 'leave me')
  const manifest = JSON.parse(await readFile(join(production, '.storybench.json'), 'utf8'))
  assert.equal(manifest.revision, second.revision)
  assert.equal(manifest.history.at(-1).actor, 'agent')
  for (const { id, path } of [imported, replacement])
    assert.ok(
      manifest.files.some((file) => file.id === id && file.path === path),
      path
    )
  await assertNoImportQueue(root)
}

export default function replayAgentTest(name, ...args) {
  if (name === 'import_source only files a request until the creator approves it')
    return test(
      'import_source immediately transfers files, returns receipts and creates no queue',
      immediateSource
    )
  return test(name, ...args)
}
