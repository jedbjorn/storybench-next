import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { launch } from './launch.mjs'

// Raw JSON-RPC keeps SDK response validation from obscuring wire differences.
export async function connectWire(t, args, env, target) {
  const config = launch(args, env, target)
  const child = spawn(config.command, config.args, {
    env: config.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  })
  let stderr = ''
  let failure
  let nextId = 0
  const pending = new Map()
  const notifications = []
  const closed = Promise.withResolvers()
  const reject = (error) => {
    failure ??= error
    for (const waiter of pending.values()) waiter.reject(failure)
    pending.clear()
  }
  child.stderr.setEncoding('utf8').on('data', (text) => {
    stderr = (stderr + text).slice(-4096)
  })
  child.once('error', reject)
  child.stdin.on('error', reject)
  child.once('close', (code, signal) => {
    reject(Error('MCP exited (' + (signal ?? code) + ')' + (stderr ? '\n' + stderr : '')))
    closed.resolve()
  })
  const stream = createInterface({ input: child.stdout, crlfDelay: Infinity })
  stream.on('line', (line) => {
    try {
      const message = JSON.parse(line)
      assert.equal(message.jsonrpc, '2.0')
      if (!Object.hasOwn(message, 'id')) {
        assert.equal(typeof message.method, 'string', line)
        notifications.push(message)
        return
      }
      const waiter = pending.get(message.id)
      assert.ok(waiter, 'Unexpected MCP response: ' + line)
      assert.notEqual(Object.hasOwn(message, 'result'), Object.hasOwn(message, 'error'), line)
      pending.delete(message.id)
      waiter.resolve(message)
    } catch (error) {
      reject(error)
    }
  })
  t.after(async () => {
    child.stdin.end()
    for (const signal of ['SIGTERM', 'SIGKILL']) {
      if (await Promise.race([closed.promise.then(() => true), delay(1000, false, { ref: false })]))
        return
      child.kill(signal)
    }
    await closed.promise
  })
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve)
    child.once('error', reject)
  })

  function notify(method, params) {
    if (failure) throw failure
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
  }
  async function request(method, params) {
    if (failure) throw failure
    const id = 'request-' + ++nextId
    const waiter = Promise.withResolvers()
    pending.set(id, waiter)
    const timer = setTimeout(() => {
      reject(Error('MCP timed out on ' + method + ' ' + (params?.name ?? '') + '\n' + stderr))
    }, 15000)
    try {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      const { id: replyId, ...envelope } = await waiter.promise
      assert.equal(replyId, id)
      return envelope
    } finally {
      clearTimeout(timer)
      pending.delete(id)
    }
  }
  return { request, notify, notifications }
}
