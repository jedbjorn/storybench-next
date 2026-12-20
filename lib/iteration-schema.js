import { z } from 'zod'
import { timelineName } from './video-timeline.js'
import { videoPath } from './video-input.js'
import { agentSelector } from './delegation.js'

export const iterationShape = {
  projectId: z.string().min(1).max(128),
  name: timelineName,
  from: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/)
    .optional(),
  source: videoPath.optional(),
  sources: z
    .array(videoPath)
    .min(1)
    .max(50)
    .optional()
    .describe('Visual-only proposals. Use with glance and omit transcript.'),
  round: z
    .uuid()
    .optional()
    .describe('Creator-selected round for production, or prior round for escalation.'),
  escalate: z
    .boolean()
    .optional()
    .describe('Request a separate design pass on a prior round with creator approval.'),
  transcript: videoPath.optional(),
  brief: timelineName.optional(),
  glance: z
    .boolean()
    .optional()
    .describe('Only for arcs on new footage cleared for source frame sharing.'),
  sameCut: z
    .boolean()
    .optional()
    .describe('For edit with from, true revises that episode, false makes a separate video.'),
  episode: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('One-based video number within the selected plan, for drafting a single installment.'),
  storyFormat: z
    .enum(['long', 'short', 'both'])
    .optional()
    .describe(
      'Use both only for fresh arcs. One worker proposes three long video plans and three companion shorts plans from the same material.'
    ),
  scope: z.enum(['arcs', 'first-cut', 'fix', 'edit', 'redesign']),
  request: z.string().trim().min(1).max(3000),
  agents: z
    .partialRecord(z.enum(['research', 'design', 'bulk', 'review']), agentSelector)
    .optional()
    .describe(
      'Only when the creator names an agent: stage role to an agent from any role in the active preset, e.g. {"research":"opus"}.'
    )
}
export const stageTools = {
  research: ['video_transcript', 'video_brief'],
  design: ['video_brief', 'video_revision', 'video_review', 'style_references'],
  bulk: [
    'video_brief',
    'video_revision',
    'video_timeline',
    'video_validate_timeline',
    'video_audio_analysis',
    'video_transcript',
    'video_rough_cut',
    'render_video',
    'register_artifact',
    'pipeline_skill'
  ],
  review: ['video_brief', 'video_revision', 'video_review', 'video_audio_analysis']
}
