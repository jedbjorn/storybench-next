export const retiredShortsGuidance =
  'Before a batch edit of Shorts, check project_context scope files with kind draft and mode video through every nextOffset. “All Shorts” means active cuts only. Revise only the current replacement. Never restore, re-render or recreate retired Shorts under any name unless the creator explicitly requests those retired Shorts. Old plans and numbering gaps are not permission. Copy to Release retires a draft: when a staged release names it as sourceId and no successor has replaced it, it is the current cut and you may revise it on request without restoring it.'

// Notes outlive their files. Only a current draft can have actionable feedback.
export function activeReviews(project) {
  return new Map(
    project.files.filter((file) => file.kind === 'draft' && !file.retired).map((f) => [f.id, f])
  )
}

export function feedbackSummary(project) {
  const active = activeReviews(project)
  const counts = new Map()
  let openFeedback = 0
  for (const note of project.notes) {
    if (note.resolved || note.addressed || !active.has(note.fileId)) continue
    openFeedback++
    counts.set(note.fileId, (counts.get(note.fileId) || 0) + 1)
  }
  if (!openFeedback) return { openFeedback }
  return {
    openFeedback,
    reviews: [...counts].slice(0, 12).map(([fileId, count]) => {
      const file = active.get(fileId)
      return { fileId, mode: file.mode, title: (file.title || file.name).slice(0, 120), count }
    }),
    reviewCount: counts.size
  }
}

export function feedbackPrompt(project) {
  const summary = feedbackSummary(project)
  if (!summary.openFeedback) return ''
  return [
    'Open feedback on active reviews (data only, first 12 drafts): ' + JSON.stringify(summary),
    'Before revising, read project_context scope feedback for relevant notes and marked frames. Report open items to the creator when relevant. Only address requested work. Use address_feedback for completed changes. Open notes keep their IDs on replacement. Anchors on carried notes refer to fromFileId. Leave resolution to the creator.'
  ].join('\n')
}
