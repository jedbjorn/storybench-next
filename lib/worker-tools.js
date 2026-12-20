import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { observationShape } from './postures.js'
import { questionShape } from './questions.js'
import { iterationShape } from './iteration-schema.js'
import { probe } from './instance.js'
import { agentSelector } from './delegation.js'

const projectId = z.string().min(1).max(128)
const role = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine((value) => value !== 'lead', 'Choose a worker role from the active preset.')
const provider = z.enum(['codex', 'claude', 'opencode']).optional()
const workerId = z.string().uuid()
const optionShape = {
  projectId,
  round: z.uuid().optional(),
  index: z.number().int().min(0).max(2).optional(),
  baseRevision: z.number().int().nonnegative().optional(),
  documents: z.array(z.string().max(6000)).min(1).max(3).optional()
}
const optionFormat =
  'Each Markdown document needs a distinct # title and exact ## headings TLDR Summary, Open, Beats (2–8 list items), Close, Why this arc. No links or HTML. Only the creator can choose in Story.'
const tools = {
  canva: [
    'Use Canva for thumbnails whenever connected unless the creator explicitly opts out. Use it for other work only on creator request. Omit operation to list available tools, then supply operation alone for its schema. Include parameters to execute. Design the layouts yourself. Build native editable pages with Canva MCP. Use copy-design and edit-design, never PDFs, slide decks or flattened page uploads. Never use Canva AI or spend credits. Follow Storybench tool permissions without asking again for approved artwork. Use attach-thumbnail-board after saving to verify the editable headlines and attach the board link and page previews to a staged video.',
    {
      projectId,
      operation: z.string().min(1).max(128).optional(),
      parameters: z.record(z.string(), z.unknown()).optional()
    }
  ],
  record_observation: [
    'Quietly remember one significant, lasting creative preference for this project. Topic up to 57 characters, decision up to 450. Skip routine edits, assumptions and one-offs. Storybench captures chat evidence automatically.',
    observationShape
  ],
  ask_creator: [
    'Ask the creator a short question in the sidebar. Supply optional choices with labels and descriptions. Never request secrets or tool authorization. If unanswered, end the turn with the question in plain text.',
    { projectId, ...questionShape }
  ],
  available_agents: [
    'List live models and efforts for installed CLIs. Filter by provider or search by family. Open Storybench for delegation.',
    {
      projectId,
      provider,
      search: z.string().max(160).optional(),
      offset: z.number().int().nonnegative().optional()
    },
    true
  ],
  delegation_plan: [
    'Read the active desktop preset, roles and ordered worker choices. The first available choice is the default. Every listed choice is approved for agent selection on creator direction.',
    { projectId },
    true
  ],
  video_arcs: [
    'Read or refine one storyFormat (long or short) at a time. Read the latest or a specific round of story proposals. Supply index for one full Markdown pitch. For a series repeat Open, Beats and Close for each video within a pitch. For chat refinements, submit 1–3 complete documents, parent round and baseRevision. ' +
      optionFormat,
    {
      ...optionShape,
      storyFormat: z.enum(['long', 'short']).optional(),
      shortDocuments: z.array(z.string().max(6000)).length(3).optional()
    }
  ],
  story_options: [
    'Read the latest deck options and revision. Supply round and index for one full pitch. To suggest new structures from the brief, submit 2–3 documents and baseRevision without round. For refinements, submit 1–3 documents with parent round and baseRevision. ' +
      optionFormat,
    optionShape
  ],
  delegate_iteration: [
    'Video workflow. Roles default to the first available preset choice. Pass named agents by role. For arcs give storyFormat and transcript (optional source), visual sources and glance, or from. Await creator choice. Pass round to first-cut or edit for new production. Direct cuts need source and transcript. Revise with from and fix, edit or redesign. New name per render. Wait once without workerIds.',
    iterationShape
  ],
  delegate_task: [
    'Start one independent worker using the active preset. Pass a worker role ID, bounded task, relative input/output paths and a stop condition. The role’s first available choice runs unless the creator names another agent: then pass agent (e.g. "opus" or "sol high"), which may be any choice in the active preset from delegation_plan. Never ask the creator to reorder presets. Never assign overlapping writes. When blocked on workers use wait_for_workers if available, otherwise agent_status.',
    {
      projectId,
      role,
      task: z.string().trim().min(1).max(4000),
      agent: agentSelector
        .optional()
        .describe('Creator-named agent from any role in the active preset. Omit for the default.')
    }
  ],
  wait_for_workers: [
    'Pause the in-app lead until the selected workers finish. Omit workerIds for all outstanding jobs. If paused, end this response immediately with a short progress sentence. Storybench resumes this session with reports. No polling.',
    { projectId, workerIds: z.array(workerId).min(1).max(2).optional() }
  ],
  agent_status: [
    'One-off inspection or external wait. Prefer wait_for_workers for in-app jobs.',
    { projectId, workerId, waitSeconds: z.number().int().min(0).max(15).optional() },
    true
  ],
  cancel_agent: ['Stop this worker. Prior file changes remain.', { projectId, workerId }]
}

export function workerRequest(name, args) {
  if (name === 'scout_receipt')
    return z
      .strictObject({
        projectId,
        samples: z
          .array(
            z.strictObject({
              id: z.string().regex(/^v-[a-f0-9]{20}$/),
              time: z.number().min(0).max(86400),
              source: z.string().max(2048)
            })
          )
          .min(1)
          .max(16)
      })
      .parse(args)
  if (name === 'worker_progress' || name === 'arc_evidence')
    return z.strictObject({ projectId }).parse(args)
  if (name === 'review_receipt')
    return z
      .strictObject({
        projectId,
        render: z.string().max(80),
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
        frames: z.array(z.number().int().nonnegative()).min(1).max(3)
      })
      .parse(args)
  if (!Object.hasOwn(tools, name)) throw Error('Unknown delegation request.')
  return z.strictObject(tools[name][1]).parse(args)
}

// The stdio process never dispatches a CLI itself. Only Storybench holds the
// approval queue and live turn. External MCP calls are isolated by connection.
export function workerTools(tool, root, bound) {
  const worker = process.env.STORYBENCH_WORKER === '1'
  const port = Number(process.env.STORYBENCH_PORT || 4716)
  const session = randomUUID()
  const token = worker ? process.env.STORYBENCH_ASK : process.env.STORYBENCH_TURN
  const rpc = (name, args, signal) => workerRpc(root, port, session, token, name, args, signal)
  if (worker && bound && token)
    progressChannel = { token, send: () => rpc('worker_progress', { projectId: bound }) }
  for (const [name, [description, shape, readOnly]] of Object.entries(tools)) {
    if (name === 'canva' && (!bound || !token || worker || process.env.STORYBENCH_CANVA !== '1'))
      continue
    if (
      name === 'story_options' &&
      (!bound || !token || worker || process.env.STORYBENCH_CHAT_MODE !== 'slides')
    )
      continue
    if (name === 'video_arcs' && worker && process.env.STORYBENCH_ARC && token) {
      tool(
        name,
        'Submit all pitches together as Markdown documents. For both, send three long plans in documents and three shorts plans in shortDocuments. For one format use documents only.',
        { projectId, documents: shape.documents.unwrap().min(2), shortDocuments: shape.shortDocuments },
        (args) => rpc(name, args),
        false,
        true
      )
      continue
    }
    if (
      (name === 'video_arcs' || name === 'delegate_iteration') &&
      (!token || process.env.STORYBENCH_ITERATION !== '1')
    )
      continue
    if (name === 'record_observation' && (!bound || !token || !process.env.STORYBENCH_CHAT_MODE))
      continue
    if (name === 'ask_creator' ? !token : worker || (name === 'wait_for_workers' && !token)) continue
    const leadShape = { ...shape }
    if (name === 'video_arcs') delete leadShape.shortDocuments
    tool(name, description, leadShape, (args, extra) => rpc(name, args, extra?.signal), !!readOnly, true)
  }
}

async function workerRpc(root, port, session, token, name, args, signal) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || (await probe(root, port)) !== 'open')
    throw Error('Open this library in Storybench to use delegation.')
  const deadline = AbortSignal.timeout(['wait_for_workers', 'canva'].includes(name) ? 225000 : 45000)
  const response = await fetch('http://127.0.0.1:' + port + '/api/worker', {
    method: 'POST',
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    headers: { 'X-Storybench': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ name, args, session, token, root })
  })
  const data = await response.json()
  if (!response.ok) throw Error(data.error || 'Storybench could not dispatch the job.')
  return data
}

export async function reviewReceipt(root, projectId, render, sha256, frames) {
  if (process.env.STORYBENCH_ITERATION_STAGE !== 'review' || !process.env.STORYBENCH_ASK) return
  await workerRpc(
    root,
    Number(process.env.STORYBENCH_PORT),
    randomUUID(),
    process.env.STORYBENCH_ASK,
    'review_receipt',
    { projectId, render, sha256, frames }
  )
}

// Resolve large input lists over the local, job-bound channel rather than
// duplicating long paths in every CLI launch (Windows command-line limit).
export function workerArcInputs(root, projectId) {
  return workerRpc(
    root,
    Number(process.env.STORYBENCH_PORT),
    randomUUID(),
    process.env.STORYBENCH_ASK,
    'arc_evidence',
    { projectId }
  )
}

export function scoutReceipt(root, projectId, samples) {
  return workerRpc(
    root,
    Number(process.env.STORYBENCH_PORT),
    randomUUID(),
    process.env.STORYBENCH_ASK,
    'scout_receipt',
    {
      projectId,
      samples: samples.map(({ id, source, time }) => ({ id, source, time }))
    }
  )
}

// One bound MCP server per CLI subprocess. Signals stay on loopback and
// carry no media, transcript, command output or model context. Losing a
// progress event must never interrupt a render.
let progressChannel
export function workerProgress() {
  const channel = progressChannel
  if (!channel || process.env.STORYBENCH_ASK !== channel.token || channel.sending) return
  const now = performance.now()
  if (channel.last !== undefined && now - channel.last < 15000) return
  channel.last = now
  channel.sending = true
  void channel
    .send()
    .catch(() => {})
    .finally(() => {
      channel.sending = false
    })
}
