import test from 'node:test'
import assert from 'node:assert/strict'
import { browse } from '../web/library-browse.js'

function stats(day, consumed = 0, staged = 0) {
  return {
    active: 1,
    staged,
    consumed,
    open: 0,
    pending: !consumed || !!staged,
    updatedAt: '2026-03-0' + day + 'T09:00:00.000Z'
  }
}

const film = {
  id: 'film',
  name: 'Walk 2',
  stats: { browse: { videos: stats(3, 1), shorts: stats(4, 0, 1) } }
}
const deck = { id: 'deck', name: 'Walk 10', stats: { browse: { decks: stats(5, 1) } } }
const idea = { id: 'idea', name: 'Walk 1', stats: { browse: { videos: stats(1) } } }
const groups = [
  {
    owner: { id: 'one' },
    name: 'Coast',
    active: [film, deck, idea],
    last: deck,
    updatedAt: stats(5).updatedAt
  },
  { owner: { id: 'two' }, name: 'Empty', active: [], last: null, updatedAt: stats(6).updatedAt },
  { owner: { id: 'three', retired: true }, name: 'Old', active: [film], last: film }
]

test('global, project and production searches group the same library at different levels', () => {
  const all = browse(groups, { query: 'Walk 2' })
  assert.equal(all.rows.length, 1)
  assert.equal(all.rows[0].item.id, 'film')
  assert.deepEqual(all.counts, { projects: 2, productions: 3, videos: 2, shorts: 1, decks: 1 })
  assert.equal(browse(groups, { scope: 'projects', query: 'Walk 2' }).rows.length, 0)
  assert.equal(browse(groups, { scope: 'projects', status: 'done' }).rows.length, 0)
  const scoped = browse(groups, { scope: 'productions', query: ' coAST ', sort: 'name' })
  assert.deepEqual(
    scoped.rows.map((r) => r.item.id),
    ['idea', 'film', 'deck']
  )
  assert.deepEqual(scoped.rows[1].formats, ['videos', 'shorts'])
  assert.equal(scoped.rows[1].stats.staged, 1)
  assert.equal(scoped.rows[1].stats.consumed, 1)
  assert.equal(scoped.rows[1].stats.pending, true)
})

test('filters and published ordering use only the selected format, including mixed productions', () => {
  const ids = (scope, status, sort = 'updated') =>
    browse(groups, { scope, status, sort }).rows.map((r) => r.item.id)
  assert.deepEqual(ids('videos', 'done'), ['film'])
  assert.deepEqual(ids('shorts', 'unpublished'), ['film'])
  assert.deepEqual(ids('productions', 'done'), ['deck'])
  assert.deepEqual(ids('productions', 'pending'), ['film', 'idea'])
  assert.deepEqual(ids('productions', 'all', 'published'), ['deck', 'film', 'idea'])
  assert.deepEqual(ids('productions', 'all', 'unpublished'), ['idea', 'deck', 'film'])
})
