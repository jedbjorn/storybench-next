import assert from 'node:assert/strict'
import test from 'node:test'
import { workerRequest } from '../lib/worker-tools.js'
import { routingPrompt } from '../lib/workers.js'

test('worker requests accept only the roles and inputs assigned by the app preset', () => {
  const task = { projectId: 'demo', role: 'design', task: 'Review the opening.' }
  const iteration = {
    projectId: 'demo',
    scope: 'arcs',
    name: 'options',
    transcript: 'Work/transcript.json',
    request: 'Propose story arcs.'
  }
  for (const [name, request] of [
    ['delegate_task', task],
    ['delegate_iteration', iteration]
  ]) {
    assert.deepEqual(workerRequest(name, request), request)
    for (const additional of [
      { provider: 'claude' },
      { model: 'claude-opus-5' },
      { effort: 'high' },
      { preset: 'quality' }
    ]) {
      assert.throws(() => workerRequest(name, { ...request, ...additional }), /Unrecognized key/)
    }
  }
  assert.deepEqual(workerRequest('delegate_task', { ...task, agent: ' opus ' }), {
    ...task,
    agent: 'opus'
  })
  assert.deepEqual(workerRequest('delegate_iteration', { ...iteration, agents: { research: 'opus' } }), {
    ...iteration,
    agents: { research: 'opus' }
  })
  assert.throws(
    () => workerRequest('delegate_iteration', { ...iteration, agents: { lead: 'opus' } }),
    /Invalid|Unrecognized/
  )
  assert.throws(
    () => workerRequest('delegate_task', { ...task, role: ' lead ' }),
    /Choose a worker role/
  )
  assert.deepEqual(workerRequest('available_agents', { projectId: 'demo', provider: 'claude' }), {
    projectId: 'demo',
    provider: 'claude'
  })
})

test('the internal routing plan exposes only worker roles in agent instructions', () => {
  const plan = {
    preset: 'balanced',
    roles: [
      { id: 'lead', label: 'Main chat', choices: [{ model: 'studio-lead' }] },
      { id: 'design', label: 'Creative design', choices: [{ model: 'studio-design' }] }
    ]
  }
  const result = routingPrompt(plan, 'video')
  assert.match(result, /"id":"design"/)
  assert.match(result, /pass agent/)
  assert.match(result, /never ask the creator to reorder presets/)
  assert.doesNotMatch(result, /studio-design/)
  assert.doesNotMatch(result, /studio-lead|"id":"lead"/)
  assert.equal(plan.roles[0].id, 'lead')
})
