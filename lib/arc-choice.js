// Shared by the server and the browser preview, so the confirmation always
// shows the beats that will be saved.
export const chosenIndexes = (chosen) => chosen?.indexes ?? (chosen ? [chosen.index] : [])

const videos = (doc) => doc.beats.at(-1)?.episode ?? 1

// Each video option is a complete plan, so several become separate numbered
// videos. A deck is one presentation, so its options run in order.
export function combineOptions(documents, separate) {
  if (documents.length === 1) return documents[0]
  let offset = 0
  const beats = documents.flatMap((doc) => {
    const start = offset
    offset += videos(doc)
    return separate
      ? doc.beats.map((beat) => ({ ...beat, episode: start + (beat.episode ?? 1) }))
      : doc.beats
  })
  return { title: documents.map(({ title }) => title).join(' + '), beats }
}

// Find the option behind one video in a combined plan.
export function optionForEpisode(documents, episode) {
  let last = 0
  return documents.find((doc) => episode <= (last += videos(doc)))
}
