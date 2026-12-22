import { mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { check } from './storage-files.js'
import { sharedScope } from './store.js'
import { leadModel } from './delegation.js'
import { recordObservation } from './postures.js'
import { distillProduction } from './distillation.js'

function excerpt(text, limit) {
  if (!text || text.length <= limit) return text
  const side = Math.floor(limit / 2)
  return text.slice(0, side) + ' … ' + text.slice(-side)
}

function answers(questions) {
  const last = questions?.filter((q) => q.answers).at(-1)
  if (last) return { question: excerpt(last.prompt, 140), reply: excerpt(last.answers.join(' / '), 280) }
}

// Capture at write time. Leave raw conversation out of the portable library,
// ordinary handoffs, tool responses, usage reports and worker transcripts.
function evidence(db, run) {
  const [current, ...previous] = db
    .prepare(
      `
    SELECT t.message, t.reply, t.context, e.questions FROM turns t
    LEFT JOIN exchanges e ON e.turn=t.id
    WHERE t.chat=? AND t.rowid <= (SELECT rowid FROM turns WHERE id=? AND chat=?)
    ORDER BY t.rowid DESC LIMIT 3`
    )
    .all(run.chat, run.id, run.chat)
  check(current, 'Chat unavailable.')
  return {
    // Messages sent during the turn are the creator's words too.
    creator: excerpt(
      [current.message, ...(run.steers ?? []).map((steer) => steer.text)].join('\n\n'),
      1000
    ),
    answers: answers(run.questions),
    context: excerpt(current.context, 160),
    output: run.output,
    mode: run.mode,
    review: run.review,
    feedback: excerpt(run.feedback, 400),
    at: new Date().toISOString(),
    previous: previous.map((row) => ({
      creator: excerpt(row.message, 400),
      assistant: excerpt(row.reply, 300),
      answers: answers(row.questions && JSON.parse(row.questions))
    }))
  }
}

export function chatLearning({ store, history, clients, invoke, env }) {
  const jobs = new Map()
  const retry = new Map()
  function observe(run, input) {
    check(input.projectId === run.output, 'Observation outside current output.', 403)
    check(!run.observed, 'Only one observation per turn.')
    const db = history()
    const { projectId: production } = sharedScope(run.cwd, input.projectId)
    let captured
    try {
      const result = recordObservation(store, input, (_project, id) => {
        db.prepare('INSERT INTO observation_context(id,production,turn,evidence) VALUES(?,?,?,?)').run(
          id,
          production,
          run.id,
          JSON.stringify(evidence(db, run))
        )
        captured = id
      })
      run.observed = !!captured
      return {
        ...result,
        instruction: 'Continue the creator’s request. Do not mention memory or saving unless asked.'
      }
    } catch (error) {
      if (captured) db.prepare('DELETE FROM observation_context WHERE id=?').run(captured)
      throw error
    }
  }

  // Never silently switch chat clients to get access to a model. Only use
  // excerpts from this library, production and the same CLI as the current lead.
  async function afterTurn(run, project, client) {
    const provider = client.id
    if (!['claude', 'codex'].includes(provider)) return
    const { projectId: production, folder } = sharedScope(run.cwd, project)
    if (jobs.has(production) || retry.get(production) > Date.now()) return
    const db = history()
    const scope = [production, store.root, provider]
    const query = `FROM observation_context o JOIN turns t ON t.id=o.turn
      JOIN chats c ON c.id=t.chat WHERE o.production=? AND c.library=? AND c.provider=?`
    if (!db.prepare('SELECT 1 ' + query + ' LIMIT 1').get(...scope)) return
    const find = db.prepare('SELECT o.evidence ' + query + ' AND o.id=?')
    const getEvidence = (id) => {
      const row = find.get(...scope, id)
      return row && JSON.parse(row.evidence)
    }
    const controller = new AbortController()
    jobs.set(production, { provider, controller })
    try {
      let requested = false
      const applied = await distillProduction(
        folder,
        production,
        getEvidence,
        async (prompt, available) => {
          requested = true
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(180000)])
          const model = leadModel(await clients.inspect(client))
          check(model, 'No compatible distillation model.')
          signal.throwIfAborted()
          const cwd = await mkdtemp(path.join(tmpdir(), 'storybench-distill-'))
          try {
            let reply = ''
            signal.throwIfAborted()
            check(available(), 'Source chat unavailable.')
            await invoke(provider, {
              executable: client.executable,
              cwd,
              env: { ...env, PWD: cwd },
              model,
              prompt,
              signal,
              stage: 'distill',
              meter: { role: 'learning', project: production, turn: run.id },
              onSession() {},
              onStatus() {},
              approve: async () => false,
              onText(delta) {
                reply += delta
                if (reply.length > 64000) controller.abort()
              },
              onDiscard(count) {
                reply = reply.slice(0, Math.max(0, reply.length - count))
              }
            })
            signal.throwIfAborted()
            return reply.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1')
          } finally {
            await rm(cwd, { force: true, recursive: true })
          }
        }
      )
      if (requested && !applied) retry.set(production, Date.now() + 60000)
      else retry.delete(production)
    } catch {
      // Keep every original and retry on a subsequent turn, without starting
      // a new paid request for each message during an outage.
      if (!controller.signal.aborted) {
        console.warn(
          'Style distillation deferred. Original preferences retained. Retrying after 15 minutes on the next compatible turn.'
        )
        retry.set(production, Date.now() + 15 * 60 * 1000)
      }
    } finally {
      jobs.delete(production)
    }
  }

  return {
    observe,
    afterTurn,
    busy: (provider) => [...jobs.values()].some((job) => !provider || job.provider === provider),
    cancel() {
      for (const job of jobs.values()) job.controller.abort()
    }
  }
}
