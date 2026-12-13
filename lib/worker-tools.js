import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { questionShape } from './questions.js'
import { probe } from './instance.js'

const projectId = z.string().min(1).max(128)
const role = z.string().trim().min(1).max(100)
const provider = z.enum(['codex', 'claude', 'opencode']).optional()
const model = z.string().trim().min(1).max(160).optional()
const effort = z.string().trim().min(1).max(64).optional()
const workerId = z.string().uuid()
const tools = {
  ask_creator: [
    'Ask the creator a short question in the sidebar. Supply optional choices with labels and descriptions. Never request secrets or tool authorization. If unanswered, end the turn with the question in plain text.',
    { projectId, ...questionShape }
  ],
  available_agents: [
    'List live models and efforts for allowed CLIs. Filter by provider or search by family. Open Storybench for delegation.',
    {
      projectId,
      provider,
      search: z.string().max(160).optional(),
      offset: z.number().int().nonnegative().optional()
    },
    true
  ],
  delegation_plan: [
    'Read the creator’s effective delegation rules and ordered roles for this production before splitting work.',
    { projectId },
    true
  ],
  delegate_task: [
    'Start one independent worker. Pass role ID, bounded task, relative input/output paths and a stop condition. Omit model/provider/effort to use the table. Use overrides only for an explicit creator request. Never assign overlapping writes. Collect results with agent_status.',
    { projectId, role, task: z.string().trim().min(1).max(4000), provider, model, effort }
  ],
  agent_status: [
    'Check a delegated job and collect its compact result. Use waitSeconds 10–15 for pending work.',
    { projectId, workerId, waitSeconds: z.number().int().min(0).max(15).optional() },
    true
  ],
  cancel_agent: ['Stop this worker. Prior file changes remain.', { projectId, workerId }]
}

export function workerRequest(name, args) {
  if (!Object.hasOwn(tools, name)) throw Error('Unknown delegation request.')
  return z.strictObject(tools[name][1]).parse(args)
}

// The stdio process never dispatches a CLI itself. Only Storybench holds the
// approval queue and live turn. External MCP calls are isolated by connection.
export function workerTools(tool, root) {
  const worker = process.env.STORYBENCH_WORKER === '1'
  const port = Number(process.env.STORYBENCH_PORT || 4716)
  const session = randomUUID()
  const token = worker ? process.env.STORYBENCH_ASK : process.env.STORYBENCH_TURN
  async function rpc(name, args) {
    if (!Number.isInteger(port) || port < 1 || port > 65535 || (await probe(root, port)) !== 'open')
      throw Error('Open this library in Storybench to use delegation.')
    const response = await fetch('http://127.0.0.1:' + port + '/api/worker', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(45000),
      headers: { 'X-Storybench': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ name, args, session, token, root })
    })
    const data = await response.json()
    if (!response.ok) throw Error(data.error || 'Storybench could not dispatch the job.')
    return data
  }
  for (const [name, [description, shape, readOnly]] of Object.entries(tools)) {
    if (name === 'ask_creator' ? !token : worker) continue
    tool(name, description, shape, (args) => rpc(name, args), !!readOnly, true)
  }
}
