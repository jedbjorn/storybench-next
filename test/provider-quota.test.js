import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { providerQuota, windows, quotaBlock } from '../lib/provider-quota.js'
import { delegationService } from '../lib/delegation.js'

test('Claude limits distinguish Fable, aliases, legacy windows and precise usage', () => {
  const rows = windows('claude', {
    limits: [
      { kind: 'weekly_all', group: 'weekly', percent: 90, percent_precise: 89.9 },
      {
        kind: 'weekly_scoped',
        group: 'weekly',
        scope: { model: { display_name: 'Fable' } },
        percent: 90
      }
    ],
    seven_day: { utilization: 90 },
    five_hour: { utilization: 12 },
    seven_day_opus: { utilization: 95 },
    extra_usage: { utilization: 100 }
  })
  assert.equal(rows.length, 4)
  assert.equal(quotaBlock(rows, 'default · claude-fable-5').model, 'Fable')
  assert.equal(quotaBlock(rows, 'opus').used, 95)
  assert.equal(quotaBlock(rows, 'sonnet'), undefined)
  assert.equal(quotaBlock(rows, 'fablet'), undefined)
})
test('Codex respects both windows and separate buckets, releasing at reset', () => {
  const data = {
    rateLimitsByLimitId: {
      codex: { primary: { usedPercent: 89 }, secondary: { usedPercent: 90, resetsAt: 10 } },
      'gpt-sol': { primary: { usedPercent: 100 } }
    }
  }
  assert.equal(quotaBlock(windows('codex', data, 9999), 'astra').used, 90)
  assert.equal(quotaBlock(windows('codex', data, 10000), 'astra'), undefined)
  assert.equal(quotaBlock(windows('codex', data, 10000), 'gpt-sol').used, 100)
})
test('shared probes skip OpenCode, tolerate failures and refresh at reset', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  let calls = 0
  const get = providerQuota({
    read: async () => {
      if (++calls > 1) throw Error('offline')
      return { rateLimits: { primary: { usedPercent: 99, resetsAt: 2 } } }
    }
  })
  const client = { id: 'codex', executable: 'codex' }
  await get({ ...client, id: 'opencode' })
  const [rows] = await Promise.all([get(client), get(client)])
  assert.equal(calls, 1)
  assert.equal(rows[0].used, 99)
  t.mock.timers.tick(1000)
  assert.deepEqual(await get(client), [])
  assert.equal(calls, 2)
})
test('lead and worker routing use eligible approved choices and recover without changing presets', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'quota-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const clients = ['codex', 'claude', 'opencode'].map((id) => ({ id, name: id, executable: id }))
  const usage = { codex: [{ used: 90, model: '' }], claude: [{ used: 95, model: 'Fable' }] }
  const policy = delegationService({
    home,
    discover: () => clients,
    inspect: async (c) => ({
      models: { codex: ['sol'], claude: ['fable', 'sonnet'], opencode: ['local/sol'] }[c.id].map(
        (id) => ({ id, default: true, efforts: ['high'] })
      )
    }),
    quota: async (c) => usage[c.id] || []
  })
  const fable = { provider: 'claude', model: 'fable', effort: '' }
  assert.equal((await policy.lead()).provider, 'claude')
  await assert.rejects(policy.lead(false, fable), /90%/)
  usage.claude.push({ used: 90, model: '' })
  assert.equal((await policy.lead()).provider, 'opencode')
  usage.claude.pop()
  const choices = [fable, { ...fable, model: 'sonnet' }]
  await policy.action({
    action: 'save',
    preset: 'balanced',
    roles: ['lead', 'design'].map((id) => ({ id, label: id, choices }))
  })
  assert.equal((await policy.resolve({ role: 'design' })).model, 'sonnet')
  assert.equal((await policy.lead()).model, 'sonnet')
  await assert.rejects(policy.resolve({ role: 'design', agent: 'fable' }), /90%/)
  usage.claude = []
  assert.equal((await policy.resolve({ role: 'design' })).model, 'fable')
  assert.equal((await policy.lead()).model, 'fable')
})
