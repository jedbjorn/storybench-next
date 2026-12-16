import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

const url = 'http://127.0.0.1:4716'
async function api(op, options) {
  const response = await fetch(url + '/api/' + op, {
    redirect: 'error',
    signal: AbortSignal.timeout(3000),
    ...options
  })
  if (!response.ok) throw Error(await response.text())
  return response.json()
}
let identity
for (let i = 0; i < 30; i++) {
  try {
    identity = await api('identity')
    break
  } catch (error) {
    if (i === 29 || error.cause?.code !== 'ECONNREFUSED') throw error
    await delay(500)
  }
}
assert.equal(identity.app, 'storybench-next')
assert.equal(identity.root, realpathSync.native(process.env.STORYBENCH_ROOT))
let id = process.argv[2]
if (!id) {
  const sample = await api('sample', {
    method: 'POST',
    headers: { 'X-Storybench': '1', 'Content-Type': 'application/json', Origin: url },
    body: '{}'
  })
  id = sample.id
}
assert.ok(id)
const production = (await api('state')).projects.find((row) => row.id === id)
assert.ok(production && !production.projectOnly && production.mode === 'slides')
console.log(id)
