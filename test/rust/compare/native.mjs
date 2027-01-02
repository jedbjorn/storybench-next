import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export async function immediateImports(store, request, id, source) {
  const root = store.projectFolder(id)
  const first = 'Source/takes/Camera take.mp4'
  const second = 'Source/takes/Camera take (2).mp4'
  const verify = async (result, from, path, text) => {
    assert.deepEqual(Object.keys(result).sort(), ['bytes', 'files', 'revision', 'skipped'])
    assert.equal(result.files.length, 1)
    assert.equal(result.bytes, Buffer.byteLength(text))
    const [file] = result.files
    assert.equal(file.from, from)
    assert.equal(file.kind, 'source')
    assert.equal(file.path, path)
    assert.equal(file.size, result.bytes)
    assert.equal(file.method, 'moved')
    assert.equal(file.originalRemoved, true)
    assert(!existsSync(from))
    assert.equal(readFileSync(join(root, path), 'utf8'), text)
    const project = await store.get(id)
    assert.equal(result.revision, project.revision)
    assert(project.files.some((f) => f.id === file.id && f.path === path))
  }
  const picked = await request('pick-source/' + id, { folder: 'takes' })
  await verify(picked, source, first, 'take')
  assert.deepEqual(picked.skipped, [])
  assert.deepEqual(await request('pick-source/' + id, {}), { files: [], skipped: [], bytes: 0 })
  assert.equal((await store.get(id)).revision, picked.revision)

  writeFileSync(source, 'second')
  const agent = await store.importSource(id, { paths: [source, source], folder: 'takes' })
  await verify(agent, source, second, 'second')
  assert.deepEqual(agent.skipped, [])
  assert(agent.revision > picked.revision)
  assert.equal(readFileSync(join(root, first), 'utf8'), 'take')

  const folder = join(process.env.PARITY_CAMERA, 'Session')
  mkdirSync(join(folder, 'Day'), { recursive: true })
  const clip = join(folder, 'Day/part.mp4')
  const sidecar = join(folder, '.sidecar')
  writeFileSync(clip, 'part')
  writeFileSync(sidecar, 'keep')
  const result = await store.importSource(id, { paths: [folder], folder: 'takes' })
  await verify(result, clip, 'Source/takes/Session/Day/part.mp4', 'part')
  assert.deepEqual(result.skipped, [{ from: sidecar, reason: 'hidden' }])
  assert.equal(readFileSync(sidecar, 'utf8'), 'keep')

  // A failed batch must not consume any originals.
  writeFileSync(source, 'retained')
  await assert.rejects(store.importSource(id, { paths: [source, clip] }), /Not found/)
  assert.equal(readFileSync(source, 'utf8'), 'retained')
  await request('import-source/' + id, {}, 404)
  await request('import-request/' + id, {}, 404)
  await request('import-requests/' + id, undefined, 404)
  assert.equal((await store.get(id)).revision, result.revision)
  // Root bypasses Unix directory write bits. Exercise retained originals
  // when the process actually lacks permission to unlink a synthetic input.
  if (process.getuid() !== 0) {
    const locked = join(folder, 'Read only.mp4')
    writeFileSync(locked, 'retained')
    chmodSync(folder, 0o555)
    try {
      const copy = await store.importSource(id, { paths: [locked] })
      assert.equal(copy.files.length, 1)
      const [file] = copy.files
      assert.equal(file.method, 'copied')
      assert.equal(file.originalRemoved, false)
      assert.match(file.warning, /Original kept/)
      assert.equal(file.path, 'Source/Read only.mp4')
      assert.equal(readFileSync(join(root, file.path), 'utf8'), 'retained')
      assert.equal(readFileSync(locked, 'utf8'), 'retained')
    } finally {
      chmodSync(folder, 0o755)
    }
  }
  // The initial desktop transfer has the same destination on both engines.
  return picked.files.map((file) => file.path)
}

export async function changes(store, request, id) {
  const cursor = (response) => {
    assert(Number.isSafeInteger(response.cursor) && response.cursor >= 0)
    return response.cursor
  }
  const read = async (since) => {
    const response = await request('changes?since=' + since)
    assert.equal(response.reset, false)
    assert(cursor(response) >= since)
    assert(Array.isArray(response.changes))
    return response
  }
  const baseline = await request('changes')
  assert.deepEqual(baseline.changes, [])
  assert.equal(baseline.reset, false)
  const snapshot = await request('state?project=' + id)
  const since = cursor(snapshot)
  assert(since >= cursor(baseline))
  assert.deepEqual((await read(since)).changes, [])

  // Both edits occur after the snapshot, before the next poll. Leave the
  // second file unregistered so observing it requires actual disk discovery.
  await store.update(id, { brief: 'From MCP' }, 'agent')
  writeFileSync(join(store.projectFolder(id), 'Assets/on disk.txt'), 'new')
  let result
  for (let attempt = 0; attempt < 50; attempt++) {
    result = await read(since)
    if (result.changes.some((row) => row.id === id && row.pages.includes('assets'))) break
    await delay(100)
  }
  assert(result.cursor > since)
  const rows = result.changes.filter((row) => row.id === id)
  assert(
    rows.some((row) => row.pages.includes('assets')),
    'Missing external asset event'
  )
  assert(
    rows.some((row) => row.pages.includes('story') && row.pages.includes('brief')),
    'Missing brief event'
  )
  assert(
    rows.every((row) => !row.pages.includes('release')),
    'Unrelated Release event'
  )
  for (const row of rows) {
    assert.equal(row.parentId, '')
    assert.equal(row.removed, false)
    assert(Number.isSafeInteger(row.revision) && row.revision > 0)
  }
  const replay = await read(since)
  assert.deepEqual(replay.changes, result.changes)
  assert.deepEqual((await read(replay.cursor)).changes, [])
  const reset = await request('changes?since=' + Number.MAX_SAFE_INTEGER)
  assert.equal(reset.reset, true)
  assert.equal(cursor(reset), replay.cursor)
  await request('changes?since=-1', undefined, 400)
}

// Compare the installed entry skill and MCP-linked setup guide with the
// packaged plugin first. Only the two import paragraphs differ from 3.19.
export function videoGuide(file, setup = false) {
  const relative = setup ? 'skills/setup/SKILL.md' : 'SKILL.md'
  const packaged = join(import.meta.dirname, '../../../plugins/storybench-video', relative)
  const actual = readFileSync(file, 'utf8')
  assert.equal(actual, readFileSync(packaged, 'utf8'))
  const current = setup
    ? 'Use `import_source` with absolute paths to move recordings into Source\n' +
      'immediately. Report the final paths, skipped entries and any originals left\n' +
      'in place. Never copy footage into the workspace yourself.'
    : 'To bring recordings into Source, call `import_source` with absolute file or\n' +
      'folder paths and an optional destination folder under Source. Storybench\n' +
      'moves the files immediately and keeps a copy in Source if it cannot remove\n' +
      'an original. Report the final paths, skipped entries and any originals left\n' +
      'in place. Never use cp or mv to import recordings.'
  const archived = setup
    ? 'Request recordings with `import_source` and ask the creator to approve the\n' +
      'move in Assets. Never copy footage into the workspace yourself.'
    : 'To bring recordings from elsewhere on the computer into Source, call\n' +
      'import_source. It only asks: tell the creator to approve it in Assets, where\n' +
      'Storybench moves each file and deletes the original. Never cp or mv them in.'
  assert.equal(actual.split(current).length, 2, 'Expected one immediate import paragraph in ' + relative)
  return actual.replace(current, archived)
}
