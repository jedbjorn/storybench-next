import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { parentPort } from 'node:worker_threads'

const children = new Map()
const requests = new Map()
let shuttingDown = false

function finish(state, message) {
  const request = requests.get(message.id)
  if (!request || request.state !== state) throw Error('Unexpected Store driver response')
  if (message.event) {
    if (request.port) throw Error('A synchronous Store call requested a callback')
    parentPort.postMessage(message)
    return
  }
  requests.delete(message.id)
  if (request.port) {
    request.port.postMessage(message)
    Atomics.store(request.signal, 0, 1)
    Atomics.notify(request.signal, 0)
    request.port.close()
  } else parentPort.postMessage(message)
}

function die(state, reason) {
  if (state.failure) return
  state.failure = String(reason)
  parentPort.postMessage({ transportFailure: state.failure })
  for (const [id, request] of requests) {
    if (request.state === state) finish(state, { id, fatal: state.failure })
  }
  state.child.kill()
}

function connection(home) {
  const key = JSON.stringify(home)
  if (children.has(key)) return children.get(key)
  const env = { ...process.env }
  for (const [key, value] of Object.entries(home)) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  const child = spawn(process.env.STORE_CONTRACT_BIN, [], {
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
    env
  })
  const done = new Promise((resolve) => child.once('close', resolve))
  const state = { child, done }
  children.set(key, state)
  child.once('error', (error) => die(state, error))
  child.stdin.on('error', (error) => die(state, error))
  child.once('close', (code, signal) => {
    if (!shuttingDown || code !== 0 || signal)
      die(state, `Store driver exited (code ${code}, signal ${signal})`)
  })
  createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      finish(state, JSON.parse(line))
    } catch (error) {
      die(state, error)
    }
  })
  return state
}

function send(state, message) {
  state.child.stdin.write(JSON.stringify(message) + '\n')
}

parentPort.on('message', async ({ request, port, signal, reply, shutdown }) => {
  if (shutdown) {
    shuttingDown = true
    for (const { child } of children.values()) child.stdin.end()
    await Promise.all([...children.values()].map(({ done }) => done))
    parentPort.close()
  } else if (reply) {
    const entry = requests.get(reply.id)
    if (entry && !entry.state.failure) send(entry.state, reply)
  } else {
    const { home, ...message } = request
    const state = connection(home)
    requests.set(message.id, { state, port, signal })
    if (state.failure) finish(state, { id: message.id, fatal: state.failure })
    else send(state, message)
  }
})
