import { check } from './storage-files.js'
import { readBriefForTimeline } from './video-brief.js'

export function checkBriefCuts(folder, brief, version) {
  if (!brief) return
  const data = readBriefForTimeline(folder, brief, version)
  check(!data.stale, 'The brief is stale. Refresh it before rendering.', 409)
  for (const entry of data.entries) {
    const exclusions = ['private', 'avoid'].includes(entry.kind) ? entry.cite : (entry.supersedes ?? [])
    for (const { start, end } of exclusions) {
      const conflict = version.segments.find(({ src }) => src && src[0] < end && src[1] > start)
      check(
        !conflict,
        'Segment ' +
          conflict?.id +
          ' overlaps a ' +
          entry.kind +
          ' exclusion at ' +
          start +
          '–' +
          end +
          '. Inspect the brief and choose another range.'
      )
    }
  }
  return data.briefRevision
}
