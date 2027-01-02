import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

// The packaged-app test suite is copied without the checkout's developer scripts.
const script = new URL('../scripts/benchmark-rust-library.mjs', import.meta.url)
if (existsSync(script)) {
  const { options, summary, parity, checkSearch, checkChanges, checkCursorPoll, checkCursorRevisions } =
    await import(script)

  test('Large libraries are opt-in and sample counts are explicit', () => {
    const normal = options([])
    assert.equal(normal.files, 4496)
    assert.equal(normal.legacyOnly, false)
    const large = options(['--large', '--opens=4', '--samples', '5'])
    assert.equal(large.projects, 200)
    assert.equal(large.productions, 400)
    assert.equal(large.files, 40200)
    assert.equal(large.samples * large.opens, 20)
    for (const args of [['--smoke', '--large'], ['--samples=0'], ['--opens=1.5'], ['--root=/']])
      assert.throws(() => options(args))
  })

  test('Nearest-rank p95 excludes one outlier at 20 samples', () => {
    const values = Array.from({ length: 20 }, (_, i) => 20 - i)
    assert.deepEqual(summary(values), { n: 20, p50: 10, p95: 19 })
    assert.deepEqual(summary([4.1234]), { n: 1, p50: 4.123, p95: 4.123 })
  })

  test('Comparison preserves result order, paths, note links and changed metadata', () => {
    const { observe, digest } = parity()
    const row = {
      path: 'Assets/New.jpg',
      id: 'abc',
      targetId: 'abc',
      createdAt: '2026-03-04T00:00:00.000Z'
    }
    const note = { id: 'review', targetId: 'draft', open: 1 }
    observe('results', [row, note], 'abc')
    const original = digest()
    const next = { createdAt: '2026-03-05T00:00:00.000Z', targetId: 'xyz', id: 'xyz', path: row.path }
    observe('results', [next, note], 'xyz')
    assert.equal(digest(), original)
    for (const rows of [
      [note, next],
      [{ ...next, path: 'Assets/Old.jpg' }, note],
      [next, { ...note, targetId: 'wrong' }],
      [next, { ...note, open: 0 }]
    ])
      assert.throws(() => observe('results', rows, 'xyz'), /results mismatch/)
  })

  test('Stale, extra and unrelated revisions fail even with the right total', () => {
    const one = { id: 'video-0000', revision: 2 }
    const other = { id: 'deck-0000', revision: 1 }
    const ids = new Set([one.id, other.id])
    checkChanges([one, other], ids, 2)
    for (const rows of [
      [one, one],
      [one, other, other],
      [one, { ...other, revision: 2 }],
      [{ ...one, revision: 1 }, other]
    ])
      assert.throws(() => checkChanges(rows, ids, 2))
  })

  test('Idle polls stay still and standalone edits affect only the production', () => {
    const idle = { cursor: 9, reset: false, changes: [] }
    const expected = { id: 'video-0001', parentId: '', revision: 2 }
    const row = {
      ...expected,
      removed: false,
      pages: ['home', 'storage', 'overview', 'story', 'assets', 'options', 'history']
    }
    const update = { ...idle, cursor: 13, changes: [row] }
    assert.equal(checkCursorPoll(idle, 9), false)
    assert.equal(checkCursorPoll(update, 9, expected), true)
    for (const invalid of [
      { ...idle, cursor: 10 },
      { ...idle, reset: true },
      { ...idle, cursor: '9' },
      { ...idle, projects: [] },
      update
    ])
      assert.throws(() => checkCursorPoll(invalid, 9))
    for (const invalid of [
      { ...update, cursor: 9 },
      { ...update, changes: [row, row] },
      { ...update, changes: [{ ...row, parentId: 'other' }] },
      { ...update, changes: [{ ...row, revision: 1 }] },
      { ...update, changes: [{ ...row, removed: true }] },
      { ...update, changes: [{ ...row, pages: ['assets'] }] },
      { ...update, changes: [{ ...row, pages: [...row.pages, 'release'] }] }
    ])
      assert.throws(() => checkCursorPoll(invalid, 9, expected))
  })

  test('Each grouped asset edit and rename reports exactly the production and its parent picker', () => {
    const id = 'video-0001'
    const parentId = 'project-0001'
    const pages = ['home', 'storage', 'overview', 'story', 'assets', 'options', 'history']
    const parent = { id: parentId, parentId: '', revision: 1, removed: false, pages: ['picker'] }
    for (const revision of [2, 3]) {
      const expected = { id, parentId, revision }
      const video = { ...expected, removed: false, pages }
      const poll = { cursor: 11, reset: false, changes: [video, parent] }
      const reversed = { ...poll, changes: [parent, video] }
      assert.equal(checkCursorPoll(poll, 9, expected), true)
      assert.equal(checkCursorPoll(reversed, 9, expected), true)
      assert.equal(checkCursorPoll(structuredClone(poll), 9, expected, poll), true)
      for (const changes of [
        [video],
        [parent],
        [video, video],
        [parent, parent],
        [video, parent, parent],
        [video, parent, { ...video, id: 'deck-0001' }],
        [{ ...video, id: 'deck-0001' }, parent],
        [{ ...video, parentId: 'project-0000' }, parent],
        [{ ...video, revision: revision - 1 }, parent],
        [{ ...video, removed: true }, parent],
        [{ ...video, pages: pages.slice(1) }, parent],
        [{ ...video, pages: [...pages, 'picker'] }, parent],
        [{ ...video, pages: [...pages, 'home'] }, parent],
        [video, { ...parent, id: 'project-0000' }],
        [video, { ...parent, parentId: id }],
        [video, { ...parent, revision: 2 }],
        [video, { ...parent, removed: true }],
        [video, { ...parent, pages: [] }],
        [video, { ...parent, pages: ['navigation'] }],
        [video, { ...parent, pages: ['picker', 'navigation'] }],
        [video, { ...parent, pages: ['picker', 'picker'] }]
      ])
        assert.throws(() => checkCursorPoll({ ...poll, changes }, 9, expected), assert.AssertionError)
      for (const replay of [
        reversed,
        { ...poll, cursor: 12 },
        { ...poll, cursor: 9, changes: [] },
        { ...poll, changes: [{ ...video, pages: [...pages].reverse() }, parent] }
      ])
        assert.throws(() => checkCursorPoll(replay, 9, expected, poll), /Cursor replay differs/)
    }
  })

  test('A cursor refresh preserves every other revision, including the earlier paired edits', () => {
    const first = { id: 'video-0000', revision: 4 }
    const parent = { id: 'project-0001', revision: 1 }
    const sibling = { id: 'deck-0001', revision: 1 }
    const video = { id: 'video-0001', revision: 1 }
    const initial = [first, parent, sibling, video]
    const edited = { ...video, revision: 2 }
    const refreshed = [edited, sibling, first, parent]
    checkCursorRevisions(refreshed, initial, edited)
    for (const row of refreshed) {
      const changed = refreshed.map((p) => (p === row ? { ...p, revision: p.revision + 1 } : p))
      assert.throws(() => checkCursorRevisions(changed, initial, edited), /project revisions/)
    }
    assert.throws(() => checkCursorRevisions([...refreshed, parent], initial, edited))
    assert.throws(() => checkCursorRevisions([edited, parent, first, parent], initial, edited))
  })

  test('Page bounds, duplicate IDs and stale navigation fail independently of speed', () => {
    const items = Array.from({ length: 30 }, (_, id) => ({ id: String(id) }))
    checkSearch({ items, total: 350 }, 350)
    assert.throws(() => checkSearch({ items, total: 30 }, 350))
    assert.throws(() => checkSearch({ items: items.slice(1), total: 350 }, 350))
    assert.throws(() => checkSearch({ items: Array(30).fill(items[0]), total: 350 }, 350))
    const row = { id: 'video-0000-0', projectId: 'video-0000', targetId: 'video-0000-0', view: 'review' }
    checkSearch({ items: [row], total: 1 }, 1, row.id)
    for (const patch of [{ view: 'assets' }, { targetId: 'old' }, { projectId: 'other' }])
      assert.throws(() => checkSearch({ items: [{ ...row, ...patch }], total: 1 }, 1, row.id))
  })

  test('Pinned CLI smoke run verifies edit, live rename and offline rename on restart', async (t) => {
    const exec = promisify(execFile)
    const revision = 'c5abffbb47078b78bdf1b21f54b0803768b90a78'
    const cwd = fileURLToPath(new URL('../', import.meta.url))
    try {
      await exec('git', ['cat-file', '-e', revision], { cwd })
    } catch (error) {
      if (error.code !== 1 && error.code !== 128) throw error
      return t.skip('Baseline commit absent from shallow checkout')
    }
    const compare = !!process.env.STORYBENCH_BIN
    const args = [fileURLToPath(script), '--smoke', ...(compare ? [] : ['--legacy-only'])]
    const { stdout } = await exec(process.execPath, args, { cwd })
    const report = JSON.parse(stdout)
    assert.equal(report.baseline.revision, revision)
    assert.equal(report.correctness.compared, compare)
    assert.equal(report.correctness.mismatches, 0)
    assert.equal(report.config.files, 50)
    assert.equal(report.results.legacy.index.files, 50)
    for (const { ms, polls, memory } of Object.values(report.results)) {
      for (const key of [
        'coldOpen',
        'warmOpen',
        'renameOpen',
        'editDetected',
        'editRefresh',
        'renameDetected'
      ])
        assert.equal(ms[key].n, 1, key)
      for (const key of [
        'home',
        'selected',
        'changes',
        'uiProjectHit',
        'uiProductionMiss',
        'fileHit',
        'fileMiss',
        'feedbackHit',
        'feedbackMiss',
        'common',
        'substring',
        'filtered',
        'filteredMiss'
      ])
        assert.equal(ms[key].n, 2, key)
      assert.ok(polls.edit.p50 >= 1 && polls.rename.p50 >= 1)
      assert.ok(memory.coldRssKiB.p50 > 0)
    }
    if (compare) {
      assert.ok(report.nativeOverLegacy.filtered.p50 > 0)
      const { unchanged, editPoll, editDetected, renamePoll, renameDetected } = report.nativeCursor.ms
      for (const [sample, count] of [
        [unchanged, 2],
        [editPoll, 1],
        [editDetected, 1],
        [renamePoll, 1],
        [renameDetected, 1]
      ]) {
        assert.equal(sample.n, count)
        assert.ok(sample.p50 > 0 && sample.p95 >= sample.p50)
      }
      assert.equal(report.nativeOverLegacy.unchanged, undefined)
    } else assert.equal(report.nativeCursor, undefined)
  })
}
