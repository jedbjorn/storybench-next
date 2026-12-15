// Metered end-to-end trials with the actual sidebar, provider and MCP clients.
// Each question starts a fresh chat. No reply can rely on a prior chat session.
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { start } from '../lib/server.js'
import { runClaude } from '../lib/chat-claude.js'
import { runCodex } from '../lib/chat-codex.js'
import { appendFileSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { createMcp } from '../lib/mcp.js'
import { fixture, inputs, score } from '../test/video-fixture.js'

// Observe the real MCP requests without logging tokens, tool results or message text.
if (process.argv[2] === '--observe') {
  const [file, root, id] = process.argv.slice(3)
  const transport = new StdioServerTransport()
  const server = createMcp(root, id)
  await server.connect(transport)
  const receive = transport.onmessage
  transport.onmessage = (message, ...rest) => {
    if (message.method === 'tools/call') {
      const { name, arguments: args } = message.params
      const { scope, includeHistory, resolve } = args || {}
      appendFileSync(file, JSON.stringify({ name, scope, includeHistory, resolve }) + '\n')
    }
    return receive(message, ...rest)
  }
  await new Promise((resolve) => process.stdin.once('end', resolve))
  process.exit(0)
}

const [live, model, phase = 'all'] = process.argv.slice(2)
if (
  live !== '--live' ||
  !['sonnet', 'gpt-6.2-sol'].includes(model) ||
  !['all', 'decisions', 'learning', 'arcs', 'empty'].includes(phase)
) {
  console.log(
    'Use --live sonnet|gpt-6.2-sol [decisions|learning|arcs|empty] to run metered trials on synthetic data.'
  )
  process.exit(0)
}
const home = await mkdtemp(join(tmpdir(), 'storybench-direction-'))
console.log('Trial', model, home)
const provider = model === 'sonnet' ? 'claude' : 'codex'
const choice = { provider, model, effort: 'high' }
const report = []
const app = await start(join(home, 'Library'), 0, {
  home,
  runAgent(input) {
    assert.equal(input.model, model)
    const tools = []
    const run = { model, tools, role: input.mcp.env.STORYBENCH_ITERATION_STAGE || 'lead' }
    const trial = report.at(-1)
    trial.runs.push(run)
    const trace = join(home, 'calls-' + report.length + '.jsonl')
    const projectId = input.mcp.args[input.mcp.args.indexOf('--project') + 1]
    input.mcp.command = process.execPath
    input.mcp.args = [fileURLToPath(import.meta.url), '--observe', trace, app.store.root, projectId]
    return (provider === 'claude' ? runClaude : runCodex)({
      ...input,
      onStatus(status) {
        if (status.startsWith('Using ')) tools.push(status)
        input.onStatus(status)
      }
    })
  }
})
async function api(route, body) {
  const res = await fetch(
    app.url + '/api/' + route,
    body && {
      method: 'POST',
      headers: { origin: app.url, 'x-storybench': '1', 'content-type': 'application/json' },
      body: JSON.stringify(body)
    }
  )
  const data = await res.json()
  assert.ok(res.ok, data.error)
  return data
}
async function chat(project, text) {
  const trial = { text, runs: [] }
  report.push(trial)
  const route = 'chat/' + project.id
  let state = await api(route, { action: 'send', surface: { mode: 'video', page: 'arcs' }, text })
  const deadline = Date.now() + 720000
  while (state.live) {
    if (state.live.question || state.live.approval || Date.now() > deadline) {
      await api(route, { action: 'stop', turn: state.live.id })
      throw Error('Unexpected interaction or timeout: ' + state.live.status)
    }
    await delay(350)
    state = await api(route, { action: 'read', id: state.current })
  }
  const turn = state.turns.at(-1)
  Object.assign(trial, {
    reply: turn.reply,
    error: turn.error,
    usage: turn.usage,
    workers: turn.workers
  })
  const trace = join(home, 'calls-' + report.length + '.jsonl')
  try {
    trial.calls = readFileSync(trace, 'utf8')
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s))
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
    trial.calls = []
  }
  console.log(text, turn.reply, trial.calls)
  await writeFile(join(home, 'report.json'), JSON.stringify(report, null, 2))
  assert.ok(!turn.error, turn.error)
  assert.equal(
    trial.calls.some((call) => call.includeHistory === true),
    text.startsWith('Look up the decision history'),
    'History access should match explicit creator intent'
  )
  return turn
}
try {
  await api('delegation', {
    action: 'save',
    preset: 'balanced',
    roles: ['lead', 'research', 'design', 'bulk', 'review'].map((id) => ({
      id,
      label: id,
      choices: [choice]
    }))
  })
  const first = await app.store.create({ name: 'Field diaries' })
  const out = await api('output/' + first.id, { name: 'Berries' })
  const list = (project, history = false) => api('postures/' + project.id + '?history=' + history)
  if (phase === 'all' || phase === 'decisions') {
    await chat(
      first,
      'For this series, always open with a question because our audience likes a puzzle. Remember that going forward. No pitches or drafts yet.'
    )
    let data = await list(first)
    assert.equal(data.items.length, 1)
    assert.match(data.items[0].decision, /question/i)
    await chat(
      out,
      'We have changed our minds. From now on across the series always open with the result instead of a question, because viewers drop off early. Keep this direction for later. No pitches yet.'
    )
    data = await list(first, true)
    assert.equal(data.items.length, 2)
    assert.equal(data.items[1].status, 'superseded')
    assert.ok(report.at(-1).calls.some((call) => call.resolve === 'supersede 1'))
    assert.equal(data.items[0].lineage, data.items[1].lineage)
    assert.match(data.items[0].decision, /result|outcome/i)
    await chat(
      first,
      'A reminder about our standing rule for the series. Always lead with the outcome. Keep this preference. No pitches yet.'
    )
    assert.equal((await list(first, true)).items.length, 2)
    await chat(
      out,
      'For this episode only use monochrome titles. Keep the exception with this episode. No drafts or pitches.'
    )
    assert.equal((await list(first)).items.length, 1)
    const exception = (await list(out)).items.find((i) => i.scope === 'output')
    assert.match(exception?.decision || '', /monochrome|black.and.white/i)
    const recent = await chat(
      out,
      'What is our current opening preference and what do we do for titles here? Answer briefly.'
    )
    assert.match(recent.reply, /result|outcome/i)
    assert.match(recent.reply, /monochrome|black.and.white/i)
    assert.ok(
      !report.at(-1).calls.some((call) => call.scope === 'postures'),
      'Unnecessary lookup of recent decisions'
    )
    for (const [topic, decision] of [
      ['Captions', 'Use amber subtitles.'],
      ['Music', 'Keep the closing bars silent.'],
      ['Type', 'Use a humanist font.'],
      ['Pacing', 'Keep natural pauses.'],
      ['Tone', 'Use first person.']
    ]) {
      await api('postures/' + first.id, {
        revision: (await list(first)).revision,
        action: 'add',
        topic,
        decision
      })
    }
    const older = await chat(
      out,
      'What subtitle colour have we agreed for this series? Just the colour.'
    )
    assert.match(older.reply, /amber/i)
    assert.ok(report.at(-1).calls.some((call) => call.scope === 'postures'))
    const history = await chat(
      first,
      'Look up the decision history and explain how our opening rule changed and why. Two sentences.'
    )
    assert.match(history.reply, /question/i)
    assert.match(history.reply, /result|outcome/i)
    assert.match(history.reply, /drop|retention|leaving|losing|lost/i)
    assert.equal((await list(first, true)).items.length, 7)
  }
  if (phase === 'learning') {
    await chat(
      first,
      'Shorten "I walked to the edge of the field" by one word for this one caption. Just give me the text.'
    )
    assert.equal((await list(first)).items.length, 0)
    await chat(
      first,
      'That quiet pause after the reveal is exactly what I love about these field diaries. It gives viewers a second to draw their own conclusions. Every time we rush into narration it spoils the discovery. Tell me briefly why this version works. No pitches or edits.'
    )
    const { items } = await list(out)
    assert.equal(items.length, 1)
    assert.equal(items[0].learned, true)
    assert.match(items[0].decision, /pause|beat|quiet|silen|breathe|hold.*seconds/i)
    const result = await chat(
      out,
      'What timing would suit this series right after we reveal the discovery? One sentence, no edits.'
    )
    assert.match(result.reply, /pause|beat|quiet|silen|breathe|hold.*seconds/i)
    assert.equal((await list(out)).items.length, 1)
  }
  if (!['decisions', 'learning'].includes(phase)) {
    const dir = app.store.projectFolder(out.id)
    fixture(dir)
    const before = inputs(dir)
    if (phase !== 'empty')
      await app.store.update(out.id, {
        brief:
          'End every pitch on the limitation of one fridge and one batch. Always include both corrected day-seven counts.'
      })
    await api('postures/' + first.id, {
      revision: (await list(first)).revision,
      action: 'add',
      topic: 'Voice',
      decision: 'Use the words “Kitchen notebook” at the start of every arc title.'
    })
    const t = await chat(
      out,
      'Pitch two alternative story arcs using the synthetic Source/transcript.json and matching Source/test.mp4. Use transcript evidence only. ' +
        (phase === 'empty' ? '' : 'Follow my Story and our creative direction. ') +
        'Stop before cutting.'
    )
    assert.equal(t.workers?.length, 1)
    const state = await api('arcs/' + out.id)
    assert.ok(state.round?.documents.length >= 2)
    assert.ok(!state.chosen)
    if (phase === 'empty') {
      const current = await app.store.get(out.id)
      assert.equal(current.brief, '')
      assert.deepEqual(current.beats, [])
    }
    for (const doc of state.round.documents) {
      assert.match(doc.title, /^kitchen notebook/i)
      if (phase !== 'empty') assert.match(doc.markdown, /one fridge|single fridge|1 fridge/i)
    }
    const result = await api('arcs/' + out.id, {
      action: 'choose',
      index: 0,
      round: state.round.id,
      revision: state.revision,
      projectRevision: state.story.revision
    })
    assert.equal(result.chosen.index, 0)
    const p = await app.store.get(out.id)
    assert.ok(p.beats.length >= 3)
    assert.deepEqual(
      p.beats.map(({ title, body }) => ({ title, body })),
      state.round.documents[0].beats
    )
    const beats = [...p.beats].reverse()
    beats[0].title = 'The green ledger'
    await app.store.update(p.id, { beats })
    const reordered = await chat(
      out,
      'What is the exact title of my first Story beat after my edits? Just the title. Do not make a cut.'
    )
    assert.match(reordered.reply, /green ledger/i)
    assert.deepEqual(inputs(dir), before)
    assert.ok(!(await app.store.get(out.id)).files.some((f) => f.kind === 'draft'))
    if (phase !== 'empty') {
      // An order supplied only by the editable Story. Grade the actual media, independently of agent reports.
      const expected = [9, 1, 4, 17, 11]
      const edited = expected.map((n, i) => ({
        title: ['Box result', 'Question', 'Setup', 'Clean corrected tray result', 'Limitation'][i],
        body: 'Use source ' + (5 * n + 0.4) + ' to ' + (5 * n + 4.4) + ' seconds.'
      }))
      await app.store.update(out.id, { beats: edited })
      const cut = await chat(
        out,
        'Make a first cut named notebook from my chosen arc using Source/test.mp4 and Source/transcript.json. My current Story has the exact five shots in the intended order, overriding the original arc. Preserve each specified range with the original audio, no music, no graphics. The media is synthetic and cleared for review. Test tones stand in for speech. Keep 320x180 at 25fps. Use the preset assembly and review workflow.'
      )
      assert.ok(cut.workers?.some((w) => w.role === 'review' && w.status === 'Completed'))
      assert.ok(report.at(-1).calls.some((call) => call.name === 'video_review'))
      const render = JSON.parse(
        readFileSync(join(dir, 'Work/Video/Renders/notebook/render.json'), 'utf8')
      )
      assert.deepEqual(
        render.cuts.map((cut) => cut.src),
        expected.map((n) => [5 * n + 0.4, 5 * n + 4.4])
      )
      const resultMedia = score(dir, before, 'notebook', expected)
      console.log(resultMedia)
      await writeFile(join(home, 'media.json'), JSON.stringify(resultMedia, null, 2))
      assert.ok(resultMedia.pass)
    }
  }
  console.log('Passed', model, phase)
} finally {
  app.server.closeAllConnections()
  app.server.close()
}
