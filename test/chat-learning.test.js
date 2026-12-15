import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { Store } from '../lib/store.js'
import { chatService } from '../lib/chat.js'
import { readPostures } from '../lib/postures.js'
import { fixtureClient } from './test-platform.js'

for (const [provider, model] of [
  ['codex', 'gpt-6.2-sol'],
  ['claude', 'sonnet']
]) {
  test(
    provider + ' learns once per turn, keeps local evidence and distills at 40 without blocking chat',
    async (t) => {
      const home = await realpath(await mkdtemp(path.join(tmpdir(), 'storybench-learn-')))
      const root = path.join(home, 'Library')
      const store = new Store(root)
      const { id: projectId } = await store.create({ name: 'Atlas', template: 'blank' })
      const folder = store.projectFolder(projectId)
      await fixtureClient(home, provider)
      let count = 0,
        prompt,
        lastRequest,
        release
      const gate = new Promise((resolve) => {
        release = resolve
      })
      const read = () => readPostures(folder, projectId)
      const chat = chatService(store, {
        home,
        env: { HOME: home, PATH: home },
        listModels: async () => [{ id: model, name: model, default: true }],
        async runAgent(run) {
          if (run.stage === 'distill') {
            assert.equal(run.model, model)
            assert.equal(run.mcp, undefined)
            assert.equal(run.sessionId, undefined)
            assert.equal(await run.approve({}), false)
            assert.ok(!run.cwd.startsWith(root))
            prompt = run.prompt
            await gate
            run.onText(
              JSON.stringify({
                discarded: Array.from({ length: 38 }, (_, i) => i + 3),
                preferences: [{ topic: 'Opening', decision: 'Lead with the result.', sources: [1, 2] }]
              })
            )
            return
          }
          assert.match(run.prompt, /record_observation/)
          const request = {
            name: 'record_observation',
            root,
            session: randomUUID(),
            token: run.mcp.env.STORYBENCH_TURN,
            args: {
              projectId,
              topic: 'Example ' + count,
              decision: 'Prefer example ' + count,
              trigger: 'reasoned_reaction'
            }
          }
          if (!count) {
            await assert.rejects(chat.dispatch({ ...request, token: undefined }))
            await assert.rejects(chat.dispatch({ ...request, token: randomUUID() }))
            await assert.rejects(
              chat.dispatch({ ...request, args: { ...request.args, evidence: 'forged' } })
            )
          }
          assert.equal((await chat.dispatch(request)).result, 'recorded')
          await assert.rejects(
            chat.dispatch({ ...request, args: { ...request.args, decision: 'another' } }),
            /one observation/
          )
          lastRequest = request
          run.onText('Prior assistant context ' + count++)
        }
      })
      chat.connect(4716)
      let db
      t.after(async () => {
        db?.close()
        release()
        chat.close()
        store.close()
        await rm(home, { recursive: true, force: true })
      })
      let id, last
      for (let i = 0; i < 40; i++) {
        const state = await chat.action(projectId, {
          action: 'send',
          surface: { mode: 'slides', page: 'story' },
          text: 'Actual creator feedback ' + i,
          id,
          last
        })
        id = state.current
        for (let j = 0; chat.busy() && j < 100; j++) await delay(5)
        const row = (await chat.action(projectId, { action: 'read', id })).turns.at(-1)
        assert.equal(row.error, null)
        last = row.id
        assert.equal(read().items.length, i + 1)
        if (i < 39) assert.equal(prompt, undefined)
      }
      await assert.rejects(chat.dispatch(lastRequest), /ended/)
      for (let i = 0; !prompt && i < 100; i++) await delay(5)
      assert.equal(chat.busy(), false)
      assert.match(prompt, /Actual creator feedback 39/)
      assert.match(prompt, /Prior assistant context 38/)
      db = new DatabaseSync(path.join(home, '.local/state/storybench-next/chats.sqlite'))
      const observations = () => db.prepare('SELECT count(*) AS n FROM observation_context').get().n
      assert.equal(observations(), 40)
      const evidence = JSON.parse(
        db.prepare('SELECT evidence FROM observation_context WHERE id=?').get(read().items[0].id)
          .evidence
      )
      assert.equal(evidence.output, projectId)
      assert.equal(evidence.mode, 'slides')
      assert.equal(evidence.previous.length, 2)
      assert.equal(evidence.previous[0].creator, 'Actual creator feedback 38')
      assert.doesNotMatch(JSON.stringify(read()), /Actual creator|Prior assistant/)
      release()
      for (let i = 0; read().items.length === 40 && i < 100; i++) await delay(5)
      assert.deepEqual(
        read().items.map((x) => x.decision),
        ['Lead with the result.']
      )
      await chat.action(projectId, { action: 'delete', id })
      assert.equal(observations(), 0)
      assert.equal(read().items.length, 1)
    }
  )
}
