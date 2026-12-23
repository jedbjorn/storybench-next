import test from 'node:test'
import assert from 'node:assert/strict'
import { browse } from '../web/library-browse.js'

function stats(day, consumed = 0, staged = 0) {
  return {
    active: 1,
    review: 1,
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
    retired: [{ id: 'cut', name: 'Walk 3', retired: true, stats: { browse: { videos: stats(9, 1) } } }],
    last: deck,
    updatedAt: stats(5).updatedAt
  },
  {
    owner: { id: 'two' },
    name: 'Empty',
    active: [],
    retired: [],
    last: null,
    updatedAt: stats(6).updatedAt
  },
  { owner: { id: 'three', retired: true }, name: 'Old', active: [film], retired: [], last: film }
]

test('global, project and production searches group the same library at different levels', () => {
  const all = browse(groups, { query: 'Walk 2' })
  assert.equal(all.rows.length, 1)
  assert.equal(all.rows[0].item.id, 'film')
  assert.deepEqual(all.counts, { projects: 3, productions: 5, videos: 4, shorts: 2, decks: 1 })
  assert.equal(browse(groups, { scope: 'projects', query: 'Walk 2' }).rows.length, 0)
  assert.equal(browse(groups, { scope: 'projects', status: ['retired'] }).rows[0].group.name, 'Old')
  const scoped = browse(groups, { scope: 'productions', query: ' coAST ', sort: 'name' })
  assert.deepEqual(
    scoped.rows.map((r) => r.item.id),
    ['idea', 'film', 'deck', 'cut']
  )
  assert.deepEqual(scoped.rows[1].formats, ['videos', 'shorts'])
  assert.equal(scoped.rows[1].stats.staged, 1)
  assert.equal(scoped.rows[1].stats.consumed, 1)
  assert.equal(scoped.rows[1].stats.pending, true)
})

test('filters and consumed ordering use only the selected format, including mixed productions', () => {
  const ids = (scope, status = [], sort = 'updated') =>
    browse(groups, { scope, status, sort }).rows.map((r) => r.item.id)
  assert.deepEqual(ids('videos', ['consumed']), ['film'])
  assert.deepEqual(ids('videos', ['published']), [])
  assert.deepEqual(ids('shorts', ['published']), ['film'])
  assert.deepEqual(ids('productions', ['consumed']), ['deck', 'film'])
  assert.deepEqual(ids('productions', ['published', 'retired']), ['film', 'cut', 'film'])
  // Retired work is part of the full list but always comes last.
  assert.deepEqual(ids('productions', [], 'consumed'), ['deck', 'film', 'idea', 'cut', 'film'])
  assert.deepEqual(ids('productions', [], 'unconsumed'), ['idea', 'deck', 'film', 'cut', 'film'])
  assert.deepEqual(browse(groups, { scope: 'productions', status: ['review'] }).totals, {
    review: 3,
    published: 1,
    consumed: 2,
    retired: 2
  })
})
