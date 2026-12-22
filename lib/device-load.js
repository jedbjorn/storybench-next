// Read the machine instead of assuming one. Workers from every production share
// these slots. A busy device starts fewer new jobs and never stops a running one.
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { constants, cpus, getPriority, loadavg, setPriority, totalmem } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const gigabyte = 1024 ** 3

function cpuTimes() {
  let idle = 0,
    total = 0
  for (const { times } of cpus()) {
    idle += times.idle
    for (const value of Object.values(times)) total += value
  }
  return { idle, total }
}

// Linux reports the share of time tasks spent stalled. Other systems and older
// kernels leave it out and use processor time, load and free memory alone.
async function pressure(name) {
  try {
    const text = await readFile('/proc/pressure/' + name, 'utf8')
    const value = Number(/^some avg10=([\d.]+)/m.exec(text)?.[1])
    return Number.isFinite(value) ? value / 100 : undefined
  } catch {
    // Not available here.
  }
}

// macOS fills spare memory with files it can drop at any time. Node counts only
// untouched memory there, so ask the system for the share it can hand out.
async function macMemory(total) {
  try {
    const { stdout } = await promisify(execFile)('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_level'], {
      timeout: 2000
    })
    const share = Number(stdout.trim() || NaN)
    if (share >= 0 && share <= 100) return (share / 100) * total
  } catch {
    // Use Node's figure.
  }
}

let previous
export async function readDevice() {
  // Processor use is the change between two readings. An old one says nothing
  // about the present, so take a short sample when there is no recent reading.
  if (!previous || performance.now() - previous.at > 30000) {
    previous = { ...cpuTimes(), at: performance.now() }
    await delay(250)
  }
  const now = cpuTimes()
  const elapsed = now.total - previous.total
  const busy = elapsed > 0 ? 1 - (now.idle - previous.idle) / elapsed : 0
  previous = { ...now, at: performance.now() }
  const cores = Math.max(1, cpus().length)
  const linux = process.platform === 'linux'
  const [cpuStall, memoryStall] = linux ? await Promise.all([pressure('cpu'), pressure('memory')]) : []
  // A container can have less memory than its host.
  const limit = process.constrainedMemory()
  const total = limit > 0 && limit < totalmem() ? limit : totalmem()
  const available =
    (process.platform === 'darwin' && (await macMemory(total))) || process.availableMemory()
  return {
    cores,
    busy,
    // Windows always reports zero.
    load: loadavg()[0] / cores,
    cpuStall,
    memoryStall,
    available,
    total
  }
}

export function deviceLevel({ cores, busy, load, cpuStall = 0, memoryStall = 0, available, total }) {
  const free = available / total
  const memory = free < 0.12 || available < 2 * gigabyte || memoryStall > 0.1
  if (memory) return { level: 'busy', reason: 'Memory is low', slots: 1 }
  if (busy > 0.9 || cpuStall > 0.4 || load > 1.5)
    return { level: 'busy', reason: 'Processor is busy', slots: 1 }
  // Two at a time is the normal posture. Only a larger, quiet machine with
  // memory to spare goes beyond it.
  const most = Math.min(4, Math.floor(cores / 4), Math.floor(available / (3 * gigabyte)))
  if (busy < 0.5 && cpuStall < 0.15 && load < 0.7 && free > 0.3 && most > 2)
    return { level: 'quiet', slots: most }
  return { level: 'normal', slots: 2 }
}

// First come, first served. One job can always run, so a busy device delays
// work but cannot strand it.
export function workerSlots({ read = readDevice, intervalMs = 5000 } = {}) {
  const queue = []
  const running = new Set()
  let state = { level: 'normal', slots: 2 }
  let timer, reading, better, measured

  async function measure() {
    let next
    try {
      next = deviceLevel(await read())
    } catch {
      next = { level: 'normal', slots: 2 }
    }
    // Back off at once. Speed up after two calmer readings in a row, because a
    // job that just started has not shown its full load yet.
    if (measured && next.slots > state.slots && !better) better = true
    else {
      better = false
      state = next
    }
    measured = true
  }
  function start() {
    while (queue.length && running.size < state.slots) {
      const item = queue.shift()
      running.add(item.slot)
      item.resolve()
    }
    for (const item of queue) item.onWait?.(state)
  }
  // Read only while something is waiting. An idle app never polls.
  function check() {
    reading ??= measure().finally(() => {
      reading = undefined
      start()
      if (queue.length) timer ??= setTimeout(tick, intervalMs).unref()
      else measured = false
    })
    return reading
  }
  function tick() {
    timer = undefined
    if (queue.length) void check()
  }

  return {
    async acquire({ signal, onWait } = {}) {
      signal?.throwIfAborted()
      const slot = {}
      const ready = Promise.withResolvers()
      const item = { slot, onWait, resolve: ready.resolve }
      const cancel = () => {
        const index = queue.indexOf(item)
        if (index >= 0) queue.splice(index, 1)
        ready.reject(signal.reason)
      }
      signal?.addEventListener('abort', cancel, { once: true })
      queue.push(item)
      // Nothing else is running, so there is nothing to weigh up.
      if (!running.size) start()
      if (queue.length) void check()
      const release = () => {
        if (running.delete(slot)) start()
      }
      try {
        await ready.promise
        signal?.throwIfAborted()
      } catch (error) {
        release()
        throw error
      } finally {
        signal?.removeEventListener('abort', cancel)
      }
      let done = false
      return {
        release() {
          done = true
          release()
        },
        // A job waiting for the creator uses no processor. Lend its slot out,
        // and let it continue immediately after the answer.
        async idle(fn) {
          release()
          try {
            return await fn()
          } finally {
            if (!done) running.add(slot)
          }
        }
      }
    },
    status: () => ({ ...state, running: running.size, waiting: queue.length })
  }
}

// Child processes inherit this, including renders started by a worker's tools.
// The creator's own apps and the main chat keep normal priority.
export function runInBackground(child) {
  if (!child.pid) return
  try {
    const priority = constants.priority.PRIORITY_BELOW_NORMAL
    // Never raise a process the system or the creator already moved lower.
    if (getPriority(child.pid) < priority) setPriority(child.pid, priority)
  } catch {
    // Already exited, or the system does not allow it.
  }
}
