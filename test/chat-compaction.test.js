import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compactFloor, idleCompaction, idleLimits } from '../lib/chat-compaction.js'

test('idle compaction rules are fixed per provider with a 150k floor', () => {
  const now = Date.parse('2026-12-19T12:00:00Z')
  const ago = (minutes) => now - minutes * 60000
  assert.equal(compactFloor, 150000)
  assert.deepEqual(idleLimits, { claude: 50 * 60000, codex: 20 * 60000 })
  assert.equal(idleCompaction('claude', { tokens: 400000, idle: ago(49) }, now), undefined)
  assert.deepEqual(idleCompaction('claude', { tokens: 150000, idle: ago(50) }, now), {
    idleMinutes: 50,
    before: 150000
  })
  assert.equal(idleCompaction('codex', { tokens: 149999, idle: ago(600) }, now), undefined)
  assert.deepEqual(idleCompaction('codex', { tokens: 250000, idle: ago(20.5) }, now), {
    idleMinutes: 20,
    before: 250000
  })
  for (const state of [undefined, { tokens: null, idle: ago(90) }, { tokens: 300000 }])
    assert.equal(idleCompaction('codex', state, now), undefined)
  assert.equal(idleCompaction('opencode', { tokens: 900000, idle: ago(900) }, now), undefined)
})
