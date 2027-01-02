import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Store } from '../lib/store.js'

async function workspace(t) {
  const trial = await mkdtemp(join(tmpdir(), 'direct-'))
  const store = new Store(join(trial, 'Library'))
  t.after(async () => {
    store.close()
    await rm(trial, { force: true, recursive: true })
  })
  const { id } = await store.create({ name: 'Film', projectOnly: true })
  const shoot = join(trial, 'Shoot')
  const take = join(shoot, 'take.mp4')
  await mkdir(shoot)
  await writeFile(take, 'take')
  const source = join(store.projectFolder(id), 'Source')
  const queue = join(store.root, '.storybench', 'import-requests')
  return { store, id, shoot, take, source, queue }
}

test('Agent import immediately moves a selected folder and credits the agent', async (t) => {
  const { store, id, shoot, take, source, queue } = await workspace(t)
  const other = await store.create({ name: 'Other' })
  const request = { paths: [shoot], folder: 'recordings' }
  const result = await store.importSource(id, request, 'agent')
  assert.equal(result.files.length, 1)
  assert.equal(result.files[0].from, take)
  assert.equal(result.files[0].path, 'Source/recordings/Shoot/take.mp4')
  assert.equal(result.files[0].originalRemoved, true)
  assert.equal(result.bytes, 4)
  assert.equal(existsSync(take), false)
  assert.equal(await readFile(join(source, 'recordings/Shoot/take.mp4'), 'utf8'), 'take')
  assert.equal((await store.history(id)).at(-1).actor, 'agent')
  assert.deepEqual((await store.get(other.id)).files, [])
  assert.equal(existsSync(queue), false)
})

test('Agent import preserves an edited original and leaves old queue records untouched', async (t) => {
  const { store, id, take, source, queue } = await workspace(t)
  await mkdir(queue)
  const legacy = join(queue, '4111874d-6a1a-49ba-9802-8980eae4f0e2.json')
  const record = JSON.stringify({ projectId: id, paths: [take], createdAt: '2020-01-01T00:00:00Z' })
  await writeFile(legacy, record)
  await assert.rejects(
    store.importSource(id, { paths: [take] }, 'agent', {
      copyOnly: true,
      afterCopy: () => writeFile(take, 'edit')
    }),
    { status: 409 }
  )
  assert.equal(await readFile(take, 'utf8'), 'edit')
  assert.deepEqual(await readdir(source), [])
  assert.equal(await readFile(legacy, 'utf8'), record)
  const result = await store.importSource(id, { paths: [take] }, 'agent')
  assert.equal(result.files[0].path, 'Source/take.mp4')
  assert.equal(await readFile(join(source, 'take.mp4'), 'utf8'), 'edit')
  assert.equal(await readFile(legacy, 'utf8'), record)
})
