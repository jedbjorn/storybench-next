import { isDeepStrictEqual } from 'node:util'
import { measureCut, measureLevel, loadVideoSignal, queryVideoAudio } from './video-audio.js'
import { videoBase } from './video-revision.js'
import { videoTimelineDiff } from './video-timeline.js'

// Compare the effective layout and bound picture, not just the filename or
// text direction. A change to a picture in place invalidates its old proof.
function treatments(manifest) {
  let picture = 0
  return new Map(
    manifest.settings.layouts.map((layout) => [
      layout.segment,
      { ...layout, ...(layout.picture && { picture: manifest.pictures[picture++] }) }
    ])
  )
}

export async function compareOutput(folder, current) {
  const { manifest, rows, version } = current
  if (!manifest.inheritFrom) return
  let before
  try {
    before = await videoBase(folder, manifest.inheritFrom)
  } catch {
    // Cleanup of a retired parent must never imply that the new output matches it.
    return { from: manifest.inheritFrom, unavailable: true }
  }
  const old = before.manifest
  const diff = videoTimelineDiff(before.version, version)
  const priorById = new Map(before.rows.map((row) => [row.id, row]))
  const oldLooks = treatments(old),
    newLooks = treatments(manifest)
  const canvasChanged = ['fps', 'width', 'height', 'audio'].filter(
    (k) => old.settings[k] !== manifest.settings[k]
  )
  const changed = new Set(diff.changes.map((c) => c.id))
  const changes = []
  for (const row of rows) {
    const previous = priorById.get(row.id)
    const treatmentChanged = !isDeepStrictEqual(oldLooks.get(row.id), newLooks.get(row.id))
    const countChanged =
      previous &&
      old.cuts[previous.index].frames[1] - old.cuts[previous.index].frames[0] !==
        manifest.cuts[row.index].frames[1] - manifest.cuts[row.index].frames[0]
    if (
      !changed.has(row.id) &&
      !treatmentChanged &&
      !countChanged &&
      !canvasChanged.length &&
      !diff.inputs.length
    )
      continue
    changes.push({
      id: row.id,
      was: previous?.src ?? previous?.duration,
      now: row.src ?? row.duration,
      ...(row.sourceIndex !== undefined && {
        sourceIndex: row.sourceIndex,
        previousSourceIndex: previous?.sourceIndex
      }),
      output: row.output,
      ...(treatmentChanged && { treatmentChanged })
    })
  }
  return {
    from: manifest.inheritFrom,
    priorDuration: old.frames / old.settings.fps,
    inputsChanged: diff.inputs,
    settingsChanged: canvasChanged,
    orderChanged: !!diff.counts.moved,
    removed: diff.counts.removed,
    unchanged: rows.length - changes.length,
    changed: changes.length,
    examples: changes.slice(0, 6)
  }
}

export function joinEvidence(signal, rows, comparison) {
  const times = new Set()
  for (const change of comparison?.examples ?? [])
    for (const endpoint of change.output) times.add(endpoint)
  for (const row of rows) for (const endpoint of row.output) times.add(endpoint)
  const samples = [...times].slice(0, 12).map((time) => {
    const level = measureCut(signal, time)
    const start = Math.max(0, time - 1),
      end = Math.min(signal.duration, time + 1)
    const gap =
      end > start &&
      queryVideoAudio(signal, null, { start, end, minSilence: 0.06, limit: 40 }).items.find(
        (run) => run.start <= time + 0.001 && run.end >= time - 0.001
      )
    return { time, peakDb: level?.peakDb, ...(gap && { quiet: [gap.start, gap.end] }) }
  })
  return { samples, count: times.size }
}

export function focusFrames(manifest, comparison) {
  const { fps } = manifest.settings
  const changed = comparison?.examples
  if (changed?.length === 1 && !comparison.removed && !comparison.orderChanged) {
    const [start, end] = changed[0].output.map((t) => Math.round(t * fps))
    // Show the changed opening and both sides of the nearest join.
    return [...new Set([start, start ? start - 1 : end - 1, Math.min(end, manifest.frames - 1)])].sort(
      (a, b) => a - b
    )
  }
  const frames = manifest.proofs.map((x) => x.frame)
  return frames.length
    ? [...new Set([frames[0], frames[Math.floor(frames.length / 2)], frames.at(-1)])]
    : [Math.floor(manifest.frames / 2)]
}

// Compare the channel with the highest energy in each 20 ms window.
// AAC, edge rounding and multichannel downmix can move these readings.
export async function levelComparison(folder, { manifest, version, rows }, output) {
  if (manifest.audio === 'silence') return { track: 'silence', checked: 0 }
  const track = manifest.audio === 'alternate' ? version.audio : version.source
  const { signal } = await loadVideoSignal(folder, track)
  const differences = []
  for (const [index, { id, src, output: span }] of rows.entries()) {
    if (!src || manifest.cuts[index].mute) continue
    const input = measureLevel(signal, ...src)
    const result = measureLevel(output, ...span)
    const deltaDb = input && result ? Math.round((result.rmsDb - input.rmsDb) * 10) / 10 : null
    differences.push({ id, deltaDb })
  }
  const flagged = differences.filter((d) => d.deltaDb === null || Math.abs(d.deltaDb) > 1)
  return {
    track: manifest.audio,
    checked: differences.length,
    maxAbsRmsDeltaDb: Math.max(0, ...differences.map((d) => Math.abs(d.deltaDb ?? 0))),
    overOneDbOrMissing: flagged.length,
    examples: flagged.slice(0, 6)
  }
}
