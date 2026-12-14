import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { Store } from '../lib/store.js'
import { pdfPages } from '../lib/review-pdf.js'
import { runtimeEnv } from '../lib/platform.js'
import { captureFromCommand, python } from './test-platform.js'

const checkout = process.env.STORYBENCH_TEST_PLUGINS
const bin = fileURLToPath(new URL('../bin/storybench.js', import.meta.url))

test(
  'Presentation pipeline builds, reviews and packages a shared production',
  {
    skip: checkout ? false : 'Set STORYBENCH_TEST_PLUGINS to a trusted ai-plugins checkout',
    timeout: 90000
  },
  async (t) => {
    const temp = mkdtempSync(join(tmpdir(), 'storybench deck-'))
    t.after(() => rmSync(temp, { recursive: true, force: true }))
    const root = join(temp, 'Library')
    const store = new Store(root)
    const client = new Client({ name: 'deck-integration', version: '1' })
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [bin, 'mcp', '--root', root],
        env: { STORYBENCH_PLUGINS: resolve(checkout) }
      })
    )
    t.after(() => client.close())
    const call = async (name, args) => {
      const reply = await client.callTool({ name, arguments: args })
      const body = reply.content[0].text
      assert.ok(!reply.isError, body)
      return JSON.parse(body)
    }
    const { id: projectId } = await call('create_project', {
      name: 'Feature tour',
      template: 'walkthrough'
    })
    const { project, workspace, tools } = await call('pipeline_skill', {
      projectId,
      mode: 'slides',
      step: 'build'
    })
    const { items: beats } = await call('project_context', { projectId, scope: 'story' })
    const run = (...args) =>
      execFileSync(python, ['-B', join(tools, 'deck.py'), ...args], {
        cwd: project,
        timeout: 30000,
        encoding: 'utf8',
        env: { ...runtimeEnv(), HOME: temp, TMPDIR: temp, LANG: 'C.UTF-8' }
      })
    run('init', workspace)
    run('new', 'demo', '--title', 'Feature tour', '--dir', workspace)
    const deck = join(workspace, 'demo')
    const file = join(deck, 'deck.json')
    const spec = JSON.parse(readFileSync(file, 'utf8'))
    spec.slides[0].heading = beats[0].title
    spec.slides[1].heading = beats.at(-1).title
    spec.slides[1].notes = ['Presenter note for rehearsal']
    writeFileSync(file, JSON.stringify(spec, null, 2))
    run('build', deck)
    const html = readFileSync(join(deck, 'dist/index.html'), 'utf8')
    assert.ok(html.includes(beats.at(-1).title))
    assert.ok(html.includes('Presenter note for rehearsal'))
    run('pdf', deck)
    const pdfPath = 'Drafts/Slides/demo.pdf'
    renameSync(join(deck, 'export/demo.pdf'), join(project, pdfPath))
    const pdf = await call('register_artifact', { projectId, path: pdfPath })
    assert.equal(await pdfPages(join(project, pdfPath)), 2)
    await store.update(projectId, {
      notes: [
        { fileId: pdf.fileId, text: 'Shorten this', slide: 2, box: { x: 0.1, y: 0.1, w: 0.4, h: 0.3 } }
      ]
    })
    const feedback = await call('project_context', { projectId, mode: 'slides', scope: 'feedback' })
    assert.equal(feedback.items[0].slide, 2)
    assert.equal(feedback.items[0].path, pdfPath)
    const output = join(temp, 'marked slide.png')
    captureFromCommand(feedback.frameCommand.replace('NOTE_ID', feedback.items[0].id), output)
    assert.equal(readFileSync(output).toString('ascii', 1, 4), 'PNG')
    run('package', deck, '--without-notes')
    const release = 'Release/Slides/demo.zip'
    renameSync(join(deck, 'export/demo-without-notes.zip'), join(project, release))
    const archive = await call('register_artifact', { projectId, path: release })
    const delivered = await call('project_context', {
      projectId,
      scope: 'files',
      kind: 'release',
      mode: 'slides'
    })
    assert.equal(delivered.items[0].id, archive.fileId)
    execFileSync(python, [
      '-B',
      '-c',
      [
        'import sys, zipfile',
        'with zipfile.ZipFile(sys.argv[1]) as archive:',
        '    assert archive.testzip() is None',
        '    assert not any(b"Presenter note for rehearsal" in archive.read(name) for name in archive.namelist())'
      ].join('\n'),
      join(project, release)
    ])
  }
)
