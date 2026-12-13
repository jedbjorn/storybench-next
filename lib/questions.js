import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { check } from './storage-files.js'

export const questionShape = {
  title: z.string().trim().min(1).max(240).optional(),
  prompt: z.string().trim().min(1).max(8000),
  choices: z
    .array(
      z.object({
        label: z.string().trim().min(1).max(512),
        description: z.string().max(2000).optional()
      })
    )
    .max(20)
    .optional(),
  multiple: z.boolean().optional()
}
const shape = z.object({ ...questionShape, custom: z.boolean().default(true) })
export const sidebarSupport =
  'This is Storybench sidebar chat. The creator can see your final text, one-time permission prompts, and questions. For a decision use the Storybench ask_creator tool or your native question tool with a concise question and optional choices. Never ask for secrets. Do not run interactive terminal prompts, open a separate questionnaire skill, or wait on stdin or files. If unanswered, skipped, or unsupported, ask in a final message beginning "Question for you:" and end this turn. A reply is never permission to bypass tool approvals.'

export function ask(run, data, signal = run.controller.signal, source = '', timeout = 300000) {
  const parsed = shape.safeParse(data)
  if (!parsed.success || run.controller.signal.aborted || signal.aborted || run.pending.length >= 12)
    return Promise.resolve(null)
  const { title = 'Your input', prompt, choices = [], multiple = false, custom } = parsed.data
  if (!custom && !choices.length) return Promise.resolve(null)
  return new Promise((resolve) => {
    const item = {
      id: randomUUID(),
      type: 'question',
      title,
      prompt,
      choices,
      multiple,
      source,
      custom,
      expires: Date.now() + timeout,
      answer(value) {
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
        run.pending = run.pending.filter((x) => x !== item)
        const answers = Array.isArray(value) ? value : null
        run.questions.push({ prompt, answers, source })
        run.version++
        resolve(answers)
      }
    }
    const cancel = () => item.answer(null)
    signal.addEventListener('abort', cancel, { once: true })
    const timer = setTimeout(cancel, timeout)
    run.pending.push(item)
    run.version++
  })
}
export function answer(item, input) {
  if (input === null) return item.answer(null)
  const parsed = z
    .array(z.string().trim().min(1).max(4000))
    .min(1)
    .max(item.multiple ? 21 : 1)
    .safeParse(input)
  check(
    parsed.success && parsed.data.join('\n').length <= 12000,
    'Choose an answer or write a shorter reply.'
  )
  check(
    item.custom || parsed.data.every((a) => item.choices.some((c) => c.label === a)),
    'Choose a listed answer.'
  )
  item.answer([...new Set(parsed.data)])
}
