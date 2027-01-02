import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { feedbackSummary } from '../lib/feedback.js'
import { nativeClientFixture, startNativeClientServer } from './native-client-fixture.js'

test('catalog and MCP preserve the exact JS feedback title slice', async () => {
  // Frozen lib/feedback.js at c5abffbb. Compare the original response bytes
  // and the parsed JS strings without converting those strings back to UTF-8.
  const source = await readFile(new URL('../lib/feedback.js', import.meta.url), 'utf8')
  assert.equal(
    createHash('sha256').update(source.replaceAll('\r\n', '\n')).digest('hex'),
    '33517d46af1a2e40e3fd456301f65da47300c6c49a8e39ddfd457ae6abe72c83'
  )
  const fixture = await nativeClientFixture([])
  const { dir, root, env } = fixture
  env.PATH = join(dir, 'bin')
  const target = process.env.CARGO_TARGET_DIR || join(import.meta.dirname, '..', 'target')
  const executable = process.platform === 'win32' ? 'storybench.exe' : 'storybench'
  const binary = resolve(process.env.STORYBENCH_BIN || join(target, 'debug', executable))
  try {
    const { request, url, stop } = await startNativeClientServer(fixture, binary)
    const client = new Client({ name: 'feedback-wire', version: '1' })
    try {
      const { id } = await request('create', { name: 'Review' })
      const prefix = 'a'.repeat(119)
      const titles = [
        prefix + '🦦tail',
        prefix + '�tail',
        'b'.repeat(118) + '🦦tail',
        'c'.repeat(116) + '�"\\' + '𐀀tail',
        'd'.repeat(113) + '\\ud83e' + '\u{10ffff}tail'
      ]
      const notes = []
      for (const [i, title] of titles.entries()) {
        const file = await request(`add/${id}?kind=draft&mode=video&name=Cut${i}.mp4`, 'bytes')
        await request('deliverable/' + id, { fileId: file.id, patch: { title } })
        notes.push({ fileId: file.id, text: 'Change timing' })
      }
      await request('update/' + id, { patch: { notes } })
      const [project] = (await request('state')).projects
      const expected = feedbackSummary(project)
      assert.deepEqual(
        expected.reviews.map((row) => row.title),
        titles.map((title) => title.slice(0, 120))
      )
      const fields = Buffer.from(JSON.stringify(expected).slice(1, -1))
      function check(bytes, summary) {
        const at = bytes.indexOf('"openFeedback":')
        assert.ok(at >= 0)
        assert.deepEqual(bytes.subarray(at, at + fields.length), fields)
        assert.deepEqual(summary.reviews, expected.reviews)
        assert.equal(summary.reviews[0].title.charCodeAt(119), 0xd83e)
        assert.equal(summary.reviews[1].title.charCodeAt(119), 0xfffd)
      }
      for (const selected of ['', id]) {
        const response = await fetch(url + '/api/state?project=' + selected, {
          signal: AbortSignal.timeout(10000)
        })
        assert.equal(response.status, 200)
        assert.match(response.headers.get('content-type'), /^application\/json/)
        const bytes = Buffer.from(await response.arrayBuffer())
        const [row] = JSON.parse(bytes.toString()).projects
        check(bytes, row.stats.feedback)
        if (selected) assert.deepEqual(row.files, project.files)
      }
      await client.connect(
        new StdioClientTransport({ command: binary, args: ['mcp', '--root', root], cwd: dir, env })
      )
      async function call(name, args) {
        const result = await client.callTool({ name, arguments: args })
        const text = result.content[0].text
        assert.ok(!result.isError, text)
        return text
      }
      async function tool(name, args) {
        const text = await call(name, args)
        const data = JSON.parse(text)
        check(Buffer.from(text), name === 'workspace_overview' ? data.items[0] : data)
      }
      await tool('workspace_overview', {})
      await tool('project_context', { projectId: id })
      await tool('workspace_admin', {
        operation: 'production',
        parameters: { productionId: id, scope: 'summary' }
      })
      await tool('update_project', { projectId: id, revision: project.revision, brief: 'Next cut' })
      await checkPagination(root, request, call)
    } finally {
      try {
        await client.close()
      } finally {
        await stop()
      }
    }
  } finally {
    await fixture.dispose()
  }
})

// These five rows fit in 12,000 units with complete scalars in the cached
// titles. The six-character JSON escapes move the last row onto page two.
async function checkPagination(root, request, call) {
  for (const [i, count] of [3, 12, 12, 12, 12].entries()) {
    const { id, folder } = await request('create', { name: 'Cut ' + i })
    for (let j = 0; j < count; j++) {
      const name = String(j).padStart(2, '0') + 'x'.repeat(117) + '🦦.mp4'
      await writeFile(join(root, folder, 'Drafts', 'Video', name), 'content')
    }
    const project = (await request('state')).projects.find((row) => row.id === id)
    const notes = project.files.map((file) => ({ fileId: file.id, text: 'Timing' }))
    await request('update/' + id, { patch: { notes } })
  }
  const page = async (offset) => JSON.parse(await call('workspace_overview', { search: 'Cut ', offset }))
  const first = await page(0)
  assert.equal(first.nextOffset, 4)
  const second = await page(first.nextOffset)
  assert.equal(second.nextOffset, undefined)
  const items = [...first.items, ...second.items]
  assert.equal(items.length, 5)
  const titles = items.flatMap((item) => item.reviews.map((row) => row.title))
  assert.equal(titles.length, 51)
  assert.ok(titles.every((title) => title.charCodeAt(119) === 0xd83e))
  const units = items.reduce((sum, item) => sum + JSON.stringify(item).length, 0)
  assert.ok(units > 12000 && units - 4 * titles.length <= 12000)
}
