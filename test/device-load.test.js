import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { constants, freemem, getPriority } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { deviceLevel, readDevice, runInBackground, workerSlots } from '../lib/device-load.js'
import { windows } from './test-platform.js'

const quiet = { cores: 16, busy: 0.1, load: 0.1, available: 24e9, total: 32e9 }
const busy = { ...quiet, busy: 0.97 }

test('worker slots follow the device, with two as the normal posture', () => {
  const slots = (state) => deviceLevel({ ...quiet, ...state }).slots
  assert.equal(slots(), 4)
  assert.equal(slots({ cores: 64 }), 4)
  assert.equal(slots({ cores: 12 }), 3)
  // A small machine never goes beyond the normal posture.
  assert.equal(slots({ cores: 4 }), 2)
  assert.equal(slots({ busy: 0.6 }), 2)
  assert.equal(slots({ load: 0.9 }), 2)
  assert.equal(slots({ available: 8e9 }), 2)
  assert.equal(slots({ busy: 0.95 }), 1)
  assert.equal(slots({ load: 2 }), 1)
  assert.equal(slots({ cpuStall: 0.5 }), 1)
  assert.equal(slots({ memoryStall: 0.2 }), 1)
  assert.equal(slots({ available: 3e9 }), 1)
  assert.equal(slots({ available: 1e9, total: 4e9 }), 1)
  assert.equal(deviceLevel({ ...quiet, available: 1e9 }).reason, 'Memory is low')
})

test('the current device can be read', async (t) => {
  const state = await readDevice()
  t.diagnostic(JSON.stringify({ ...state, ...deviceLevel(state), unused: freemem() }))
  assert(state.cores >= 1 && state.busy >= 0 && state.busy <= 1)
  assert(state.available > 0 && state.total > 0)
  assert([1, 2, 3, 4].includes(deviceLevel(state).slots))
})

test('a busy device queues in order, always runs one and speeds up only after it stays calm', async () => {
  let state = busy
  let reads = 0
  const pool = workerSlots({
    intervalMs: 15,
    read: async () => {
      reads++
      return state
    }
  })
  const started = []
  const waits = []
  const jobs = [1, 2, 3, 4].map((id) =>
    pool.acquire({ onWait: ({ reason }) => waits.push([id, reason]) }).then((slot) => {
      started.push(id)
      return slot
    })
  )
  const first = await jobs[0]
  await delay(60)
  assert.deepEqual(started, [1])
  assert.deepEqual(waits[0], [2, 'Processor is busy'])
  assert.equal(pool.status().waiting, 3)
  first.release()
  first.release()
  await jobs[1]
  await delay(30)
  assert.deepEqual(started, [1, 2])
  state = quiet
  const before = reads
  const slots = await Promise.all(jobs.slice(1))
  assert(reads - before >= 2, 'One calm reading is not enough')
  assert.deepEqual(started, [1, 2, 3, 4])
  // Nothing is waiting, so nothing is polled.
  await delay(20)
  const settled = reads
  await delay(60)
  assert.equal(reads, settled)
  for (const slot of slots) slot.release()
  assert.equal(pool.status().running, 0)
})

test('a job waiting for the creator lends its slot, and a cancelled one leaves the queue', async () => {
  const pool = workerSlots({ intervalMs: 10, read: async () => busy })
  const one = await pool.acquire()
  const controller = new AbortController()
  const cancelled = pool.acquire({ signal: controller.signal })
  const two = pool.acquire()
  controller.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  const answer = Promise.withResolvers()
  const asking = one.idle(() => answer.promise)
  const second = await two
  answer.resolve('Yes')
  assert.equal(await asking, 'Yes')
  assert.equal(pool.status().running, 2)
  one.release()
  second.release()
  assert.equal(pool.status().running, 0)
  // An unreadable device falls back to the normal posture.
  const blind = workerSlots({
    read: async () => {
      throw Error('unavailable')
    }
  })
  await Promise.all([blind.acquire(), blind.acquire()])
})

test('background processes give way to the creator’s apps', { skip: windows }, async (t) => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'])
  t.after(() => child.kill('SIGKILL'))
  runInBackground(child)
  assert(getPriority(child.pid) >= constants.priority.PRIORITY_BELOW_NORMAL)
  runInBackground({})
})
