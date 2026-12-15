import { z } from 'zod'
import { check } from './storage-files.js'

// Ordinary coordinators delegate assembly. Keep the much larger timeline,
// render and brief schemas available on demand for manual editing and fallback.
// Calls still go through the same project binding, Zod schemas and handlers.
const operations = new Set([
  'video_timeline',
  'video_revision',
  'video_audio_analysis',
  'video_rough_cut',
  'video_validate_timeline',
  'video_brief',
  'render_video',
  'verify_video_render'
])
export function manualVideo() {
  const handlers = new Map()
  return {
    collect(name, description, shape, handler) {
      if (!operations.has(name)) return false
      const { projectId, ...args } = shape
      handlers.set(name, { description, schema: z.strictObject(args), handler })
      return true
    },
    register(tool) {
      if (!handlers.size) return
      tool(
        'manual_video',
        'For direct video work only. Omit parameters to get the selected operation’s input schema. Then supply parameters without projectId to run it. Prefer delegate_iteration for the preset workflow.',
        {
          projectId: z.string().min(1),
          operation: z.enum([...handlers.keys()]),
          parameters: z.record(z.string(), z.unknown()).optional()
        },
        async ({ projectId, operation, parameters }, extra) => {
          const { description, schema, handler } = handlers.get(operation)
          if (parameters === undefined)
            return {
              operation,
              description,
              inputSchema: z.toJSONSchema(schema, { io: 'input', target: 'draft-7' })
            }
          const result = schema.safeParse(parameters)
          check(
            result.success,
            result.error?.issues
              .slice(0, 5)
              .map((e) => e.path.join('.') + ' ' + e.message)
              .join('\n')
              .slice(0, 1200) ?? 'Invalid edit parameters.'
          )
          return handler({ projectId, ...result.data }, extra)
        }
      )
    }
  }
}
