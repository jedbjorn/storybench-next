import { templates } from './templates.js'

export function storyFor(project, storyFormat, episode) {
  const selected =
    storyFormat === 'short'
      ? { ...project, template: 'blank', beats: project.shortBeats ?? [] }
      : project
  if (episode === undefined) return selected
  return { ...selected, beats: selected.beats.filter((beat) => beat.episode === episode) }
}

export function allBeats(project) {
  return project.shortBeats ? [...project.beats, ...project.shortBeats] : project.beats
}

// An untouched template is scaffolding, not direction from the creator.
export function hasAuthoredBeats({ template, beats = [] }) {
  const defaults = templates[template]?.beats ?? []
  return (
    beats.length > 0 &&
    (beats.length !== defaults.length ||
      beats.some(
        (beat, i) =>
          beat.title !== defaults[i] ||
          beat.episode ||
          beat.body ||
          beat.visualIdea ||
          beat.speakerNotes ||
          beat.assets?.length
      ))
  )
}

// Bound the serialized snapshot, including JSON escaping. Reduce long fields
// before dropping a beat so that the creator's ordering survives a long script.
export function videoStory(project) {
  const brief = project.brief?.trim()
  const beats = hasAuthoredBeats(project) ? project.beats : []
  if (!brief && !beats.length) return
  const rows = beats.slice(0, 20)
  let truncated = rows.length < beats.length
  for (let limit = 6000; limit >= 1; limit = Math.floor(limit / 2)) {
    function clip(text, max = limit) {
      if (text.length <= max) return text
      truncated = true
      return text.slice(0, max - 1).toWellFormed() + '…'
    }
    const story = {}
    if (brief) story.brief = clip(brief, Math.min(2000, limit))
    if (rows.length)
      story.beats = rows.map((beat) => {
        const row = { title: clip(beat.title) }
        if (beat.episode) row.episode = beat.episode
        for (const key of ['body', 'visualIdea', 'speakerNotes'])
          if (beat[key]) row[key] = clip(beat[key])
        if (beat.assets?.length) {
          row.assets = beat.assets.slice(0, 2)
          if (beat.assets.length > 2) truncated = true
        }
        return row
      })
    if (truncated) story.truncated = true
    if (JSON.stringify(story).length <= 10000) return story
  }
  return { truncated: true }
}
