import { projectBrief } from './project-brief.js'
import { sharedScope } from './store.js'

export const missingProjectStyle =
  'Project style and privacy requirements are unavailable. Stop and ask the creator to reconnect the project folder before drafting, processing media or sharing any material.'

export function projectStyleWarning(p) {
  return p.fixedMode && p.disconnected
    ? { projectStyleUnavailable: true, instruction: missingProjectStyle }
    : {}
}

// Resolve only a reciprocal parent link. A missing project should still let
// the creator discuss work in a production without attaching other material.
export function projectGuidance(p, cwd) {
  if (!p.fixedMode || !p.productionId) return {}
  if (p.disconnected) return { projectBriefUnavailable: true, ...projectStyleWarning(p) }
  try {
    const { folder, projectId } = sharedScope(cwd, p.id)
    if (projectId !== p.productionId) return { projectBriefUnavailable: true }
    const { brief } = projectBrief(folder)
    return {
      project: p.productionName,
      ...(brief.trim() && { projectBrief: brief }),
      ...(p.sourceId && { relatedProductionId: p.sourceId })
    }
  } catch {
    return { projectBriefUnavailable: true }
  }
}
