import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { runtimeEnv } from './platform.js'
import { check, checkedPath, fingerprint, locked, writeText } from './storage-files.js'
import {
  assertVideoInput,
  captureVideoInput,
  openVideoInput,
  readVideoJSON,
  videoFormat,
  videoInputRef,
  videoPath
} from './video-input.js'
import { videoMetadata, videoTime } from './video-timeline.js'

const cellWidth = 192
const cellHeight = 108
const cellBytes = cellWidth * cellHeight * 3
const gap = 4
const gridInterval = 10
const gridSize = 10
const maxSources = 50
const maxCandidates = 44
const codecs = 'h264,hevc,vp8,vp9,av1,libdav1d,mpeg4,mjpeg,prores'
const refsSchema = z.array(videoInputRef).min(1).max(maxSources)
const scoutInput = z.strictObject({
  mode: z.enum(['overview', 'grid']).default('overview'),
  page: z.number().int().min(1).max(432000).optional(),
  limit: z.number().int().min(1).max(16).optional(),
  focus: z
    .strictObject({
      source: videoPath.optional(),
      start: videoTime,
      end: videoTime
    })
    .refine(({ start, end }) => end > start, 'The focus end must follow its start.')
    .optional(),
  preview: z.boolean().default(false)
})
const stamp = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const second = (time) => time.toFixed(6)
const sampleId = (ref, time) => 'v-' + stamp([ref.path, ref.fingerprint, time]).slice(0, 20)

function command(program, args, { fd, raw, maxOutput, signal, timeout }) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      env: runtimeEnv(),
      stdio: [fd ?? (raw ? 'pipe' : 'ignore'), 'pipe', 'pipe'],
      windowsHide: true,
      timeout,
      killSignal: 'SIGKILL'
    })
    let error
    const frames = []
    const logs = []
    let size = 0
    let logSize = 0
    const stop = (cause) => {
      error ??= cause
      child.kill('SIGKILL')
    }
    const abort = () => stop(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    child.on('error', (cause) => {
      error = cause
    })
    child.stdout.on('error', stop)
    child.stderr.on('error', stop)
    child.stdout.on('data', (data) => {
      size += data.length
      if (size > maxOutput) stop(new Error('Visual scout output exceeded its limit.'))
      else frames.push(data)
    })
    child.stderr.on('data', (data) => {
      logSize += data.length
      if (logSize > 512 * 1024) stop(new Error('Visual scout log exceeded its limit.'))
      else logs.push(data)
    })
    if (raw) {
      child.stdin.on('error', stop)
      child.stdin.end(raw)
    }
    child.on('close', (code) => {
      signal.removeEventListener('abort', abort)
      if (signal.aborted) reject(signal.reason)
      else if (error || code !== 0) reject(error ?? new Error(program + ' could not read scoped video.'))
      else resolve({ data: Buffer.concat(frames), logs: Buffer.concat(logs).toString('utf8') })
    })
  })
}

async function fromSource(program, folder, ref, inputArgs, outputArgs, options) {
  const format = videoFormat(ref.path, 'source')
  const { fd } = openVideoInput(folder, ref)
  try {
    const result = await command(
      program,
      [
        '-hide_banner',
        '-max_alloc',
        '268435456',
        '-max_pixels',
        '67108864',
        '-protocol_whitelist',
        'fd',
        '-codec_whitelist',
        codecs,
        '-threads',
        '1',
        '-f',
        format,
        ...(format === 'mov' ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []),
        ...inputArgs,
        '-i',
        'fd:',
        ...outputArgs
      ],
      { ...options, fd }
    )
    assertVideoInput(folder, ref)
    return result
  } finally {
    fs.closeSync(fd)
  }
}

async function readSource(folder, ref, signal) {
  try {
    const { data } = await fromSource(
      'ffprobe',
      folder,
      ref,
      ['-v', 'error', '-nofind_stream_info'],
      [
        '-show_entries',
        'stream=index,codec_type,start_time,duration:stream_disposition=attached_pic:format=start_time,duration',
        '-of',
        'json'
      ],
      { maxOutput: 128 * 1024, timeout: 5000, signal }
    )
    const info = JSON.parse(data)
    const stream = info.streams?.find(
      ({ codec_type, disposition }) => codec_type === 'video' && !disposition?.attached_pic
    )
    if (!stream) return { ref, issue: 'noVideoStream' }
    const start = Number(info.format?.start_time ?? 0)
    const duration =
      Number(stream.duration) > 0
        ? Number(stream.start_time ?? start) - start + Number(stream.duration)
        : Number(info.format?.duration)
    if (!Number.isFinite(duration) || duration <= 0 || duration > 86400)
      return { ref, issue: 'unsupportedDuration' }
    return { ref, duration, stream: stream.index }
  } catch {
    signal.throwIfAborted()
    return { ref, issue: 'unreadableVideo' }
  }
}

async function readFrames(folder, source, start, end, limit, signal) {
  const filter = [
    `trim=start=${second(start)}:end=${second(end)}`,
    ...(limit > 1 ? ["select='isnan(prev_selected_t)+gte(t-prev_selected_t,0.5)'"] : []),
    `trim=end_frame=${limit}`,
    `scale=${cellWidth}:${cellHeight}:force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1`,
    `pad=${cellWidth}:${cellHeight}:(ow-iw)/2:(oh-ih)/2`,
    'format=rgb24',
    'settb=AVTB',
    'showinfo=checksum=0'
  ].join(',')
  try {
    const { data, logs } = await fromSource(
      'ffmpeg',
      folder,
      source.ref,
      [
        '-v',
        'info',
        '-nostdin',
        '-nostats',
        '-xerror',
        '-an',
        '-sn',
        '-dn',
        '-copyts',
        '-start_at_zero',
        '-ss',
        second(start)
      ],
      [
        '-map',
        '0:' + source.stream,
        '-an',
        '-sn',
        '-dn',
        '-filter_threads',
        '1',
        '-vf',
        filter,
        '-fps_mode',
        'passthrough',
        '-frames:v',
        String(limit),
        '-threads',
        '1',
        '-pix_fmt',
        'rgb24',
        '-f',
        'rawvideo',
        'pipe:1'
      ],
      { maxOutput: limit * cellBytes, timeout: 7000, signal }
    )
    const ticks = [
      ...logs.matchAll(/^\[Parsed_showinfo_\d+ @ [^\]\r\n]+\] n:\s*\d+ pts:\s*(\d+) pts_time:/gm)
    ].map((match) => Number(match[1]))
    check(
      ticks.length * cellBytes === data.length && ticks.length <= limit,
      'Missing visual frame timing.'
    )
    return ticks
      .map((tick, index) => ({
        time: tick / 1e6,
        pixels: data.subarray(index * cellBytes, (index + 1) * cellBytes)
      }))
      .filter(({ time }) => time >= start - 1e-6 && time < end)
  } catch {
    signal.throwIfAborted()
    return []
  }
}

async function mapTwo(items, task) {
  const result = []
  for (let index = 0; index < items.length; index += 2)
    result.push(...(await Promise.all(items.slice(index, index + 2).map(task))))
  return result
}

function difference(left, right) {
  let total = 0
  let count = 0
  for (let y = 4; y < cellHeight; y += 8) {
    for (let x = 4; x < cellWidth; x += 8) {
      const offset = (y * cellWidth + x) * 3
      for (let c = 0; c < 3; c++) {
        total += Math.abs(left[offset + c] - right[offset + c])
        count++
      }
    }
  }
  return total / count
}

function pickChanges(candidates, start, end, count) {
  if (candidates.length <= count) return candidates
  const scored = candidates.map((frame, index) => ({
    ...frame,
    change: index ? difference(frame.pixels, candidates[index - 1].pixels) : 0
  }))
  const width = (end - start) / count
  const selected = []
  for (let cell = 0; cell < count; cell++) {
    const origin = start + cell * width
    const window = scored.filter(({ time }) => time >= origin - 1e-6 && time < origin + width)
    const center = origin + width / 2
    const score = (row) =>
      (row.change >= 10 ? 2 + row.change / 255 : 0) - Math.abs(row.time - center) / width
    window.sort((a, b) => score(b) - score(a))
    if (window[0] && selected.at(-1)?.time !== window[0].time) selected.push(window[0])
  }
  return selected
}

function overviewPlan(sources, budget) {
  const ready = sources.filter(({ start, end }) => end > start)
  const count = Math.min(ready.length, budget)
  const durationFor = (index) => ready[index].end - ready[index].start
  const longest = Math.max(...ready.map(({ start, end }) => end - start))
  const chosen = new Set(count > 1 ? [0, ready.length - 1] : [])
  while (chosen.size < count) {
    let best
    let score = -1
    for (let index = 0; index < ready.length; index++) {
      if (chosen.has(index)) continue
      const gap = chosen.size ? Math.min(...[...chosen].map((prior) => Math.abs(prior - index))) : 0
      const rank = gap / ready.length + 0.45 * Math.sqrt(durationFor(index) / longest)
      if (rank <= score) continue
      best = index
      score = rank
    }
    chosen.add(best)
  }
  const quota = [...chosen]
    .sort((a, b) => a - b)
    .map((index, order) => ({
      source: ready[index],
      fraction: [1 / 3, 1 / 2, 2 / 3][order % 3],
      count: 1,
      duration: durationFor(index)
    }))
  for (let remaining = budget - count; remaining > 0; remaining--) {
    const next = quota
      .filter(({ duration, count }) => count < Math.ceil(duration / 0.6))
      .sort((a, b) => Math.sqrt(b.duration) / b.count - Math.sqrt(a.duration) / a.count)[0]
    if (!next) break
    next.count++
  }
  let scanTime = 36
  return quota.map((item) => {
    const scan = item.count > 1 && item.duration <= 20 && item.duration <= scanTime
    if (scan) scanTime -= item.duration
    return { ...item, strategy: scan ? 'scan' : 'seek' }
  })
}

async function overviewFrames(folder, item, signal) {
  const { source, count, duration, strategy, fraction } = item
  const { start, end } = source
  if (strategy === 'scan') {
    const candidates = await readFrames(folder, source, start, end, maxCandidates, signal)
    if (candidates.length)
      return {
        frames: pickChanges(candidates, start, end, count),
        strategy,
        candidates: candidates.length
      }
  }
  const frames = []
  for (let index = 0; index < count; index++) {
    const first = start + (index * duration) / count
    const last = index === count - 1 ? end : start + ((index + 1) * duration) / count
    const center = first + (last - first) * (count === 1 && duration > 20 ? fraction : 0.5)
    const sample =
      (await readFrames(folder, source, center, last, 1, signal))[0] ??
      (await readFrames(folder, source, first, last, 1, signal))[0]
    if (sample) frames.push(sample)
  }
  return { frames, strategy: 'seek', candidates: frames.length }
}

function gridPlan(sources, page) {
  let total = 0
  const slots = []
  const first = (page - 1) * gridSize
  for (const source of sources) {
    const count = Math.ceil((source.end - source.start) / gridInterval) || 0
    for (
      let ordinal = Math.max(first - total, 0);
      ordinal < Math.min(first + gridSize - total, count);
      ordinal++
    ) {
      const start = source.start + ordinal * gridInterval
      const end = Math.min(start + gridInterval, source.end)
      slots.push({ source, start, end, number: total + ordinal + 1, cell: total + ordinal - first + 1 })
    }
    total += count
  }
  check(slots.length, 'Grid page is outside the available footage.')
  return {
    slots,
    page,
    pages: Math.ceil(total / gridSize),
    totalSlots: total,
    intervalSeconds: gridInterval
  }
}

function sheetGeometry(mode, count) {
  const columns = mode === 'grid' ? 5 : Math.min(4, Math.ceil(Math.sqrt(count)))
  const rows = mode === 'grid' ? 2 : Math.ceil(count / columns)
  return {
    columns,
    rows,
    cellWidth,
    cellHeight,
    gap,
    width: columns * cellWidth + (columns + 1) * gap,
    height: rows * cellHeight + (rows + 1) * gap
  }
}

const glyph = {
  0: '111101101101111',
  1: '010110010010111',
  2: '111001111100111',
  3: '111001111001111',
  4: '101101111001001',
  5: '111100111001111',
  6: '111100111101111',
  7: '111001001001001',
  8: '111101111101111',
  9: '111101111001111',
  ':': '000010000010000',
  '.': '000000000000010',
  ' ': '000000000000000'
}

function paintLabel(pixels, width, left, top, label) {
  const labelWidth = label.length * 8 + 6
  for (let y = 0; y < 16; y++) {
    const offset = ((top + y) * width + left) * 3
    pixels.fill(15, offset, offset + labelWidth * 3)
  }
  for (const [index, letter] of [...label].entries()) {
    const bits = glyph[letter]
    for (let x = 0; x < 3; x++) {
      for (let y = 0; y < 5; y++) {
        if (bits[y * 3 + x] !== '1') continue
        const offset = ((top + 3 + y * 2) * width + left + 3 + index * 8 + x * 2) * 3
        pixels.fill(245, offset, offset + 6)
        pixels.fill(245, offset + width * 3, offset + width * 3 + 6)
      }
    }
  }
}

function timeLabel(seconds) {
  return new Date(Math.min(86399999, Math.round(seconds * 1000))).toISOString().slice(11, 23)
}

async function makeSheet(meta, frames, signal) {
  const { height, width } = meta.sheet
  const pixels = Buffer.alloc(height * width * 3, 25)
  for (const [index, sample] of meta.samples.entries()) {
    const left = gap + (sample.column - 1) * (cellWidth + gap)
    const top = gap + (sample.row - 1) * (cellHeight + gap)
    const tile = frames[index]
    for (let y = 0; y < cellHeight; y++) {
      tile.copy(pixels, ((top + y) * width + left) * 3, y * cellWidth * 3, (y + 1) * cellWidth * 3)
    }
    paintLabel(pixels, width, left, top, sample.number + ' ' + timeLabel(sample.time))
  }
  return (
    await command(
      'ffmpeg',
      [
        '-v',
        'error',
        '-nostdin',
        '-protocol_whitelist',
        'pipe',
        '-threads',
        '1',
        '-f',
        'rawvideo',
        '-pixel_format',
        'rgb24',
        '-video_size',
        width + 'x' + height,
        '-i',
        'pipe:0',
        '-frames:v',
        '1',
        '-threads',
        '1',
        '-c:v',
        'mjpeg',
        '-q:v',
        '5',
        '-f',
        'image2pipe',
        'pipe:1'
      ],
      { raw: pixels, maxOutput: 2 * 1024 * 1024, timeout: 7000, signal }
    )
  ).data
}

const sampleSchema = z.strictObject({
  id: z.string().regex(/^v-[a-f0-9]{20}$/),
  source: videoPath,
  time: videoTime,
  cell: z.number().int().min(1).max(16),
  number: z.number().int().positive(),
  row: z.number().int().min(1).max(4),
  column: z.number().int().min(1).max(5)
})
const sourceSchema = z.strictObject({
  path: videoPath,
  duration: videoTime.positive().optional(),
  strategy: z.enum(['scan', 'seek', 'grid', 'omitted']),
  samples: z.number().int().min(0).max(16),
  candidates: z.number().int().min(0).max(maxCandidates),
  issue: z.enum(['unreadableVideo', 'noVideoStream', 'unsupportedDuration', 'noSample']).optional()
})
const gridSchema = z.strictObject({
  page: z.number().int().positive(),
  pages: z.number().int().positive(),
  totalSlots: z.number().int().positive(),
  intervalSeconds: z.literal(gridInterval)
})
const planSchema = z.strictObject({
  sources: z.array(sourceSchema).min(1).max(maxSources),
  samples: z.array(sampleSchema).max(16),
  streams: z.array(z.number().int().nonnegative().nullable()).max(maxSources),
  grid: gridSchema.optional()
})

function diskPlan(folder, key, plan) {
  try {
    const base = videoMetadata(folder, 'scout', plan !== undefined)
    if (!base) return
    const relative = key + '.json'
    const file = checkedPath(base, relative)
    if (plan === undefined) {
      const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })
      if (!stat?.isFile() || stat.nlink !== 1n) return
      const value = readVideoJSON(base, { path: relative, fingerprint: fingerprint(stat) }, 256 * 1024)
      if (value.digest === stamp(value.plan)) return planSchema.parse(value.plan)
      return
    }
    locked(path.join(base, 'lock.db'), () => {
      writeText(file, JSON.stringify({ digest: stamp(plan), plan }) + '\n')
      const cached = fs
        .readdirSync(base, { withFileTypes: true })
        .filter((entry) => entry.isFile() && /^[a-f0-9]{64}\.json$/.test(entry.name))
        .map(({ name }) => ({ name, mtime: fs.lstatSync(path.join(base, name)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime)
      for (const { name } of cached.slice(32)) fs.rmSync(path.join(base, name), { force: true })
    })
  } catch {
    // Scouting remains available if metadata storage is unavailable or stale.
  }
}

const memory = new Map()

function remember(key, result) {
  memory.delete(key)
  memory.set(key, result)
  if (memory.size > 8) memory.delete(memory.keys().next().value)
}

function scopedPlan(plan, refs, { mode, focus, limit, page }) {
  if (!plan || plan.sources.length !== refs.length || plan.streams.length !== refs.length) return false
  if (mode === 'grid' ? plan.grid?.page !== page : !!plan.grid) return false
  if (refs.some((ref, index) => ref.path !== plan.sources[index].path)) return false
  if (plan.samples.length > (mode === 'grid' ? gridSize : limit)) return false
  const byPath = new Map(
    refs.map((ref, index) => [ref.path, { ref, duration: plan.sources[index].duration }])
  )
  const geometry = sheetGeometry(mode, plan.samples.length)
  const cells = new Set()
  for (const sample of plan.samples) {
    const source = byPath.get(sample.source)
    if (
      !source?.duration ||
      sample.time >= source.duration ||
      sample.id !== sampleId(source.ref, sample.time)
    )
      return false
    if (
      focus &&
      (sample.source !== focus.source || sample.time < focus.start || sample.time >= focus.end)
    )
      return false
    const number = mode === 'grid' ? (page - 1) * gridSize + sample.cell : sample.cell
    if (
      cells.has(sample.cell) ||
      sample.number !== number ||
      sample.cell > geometry.columns * geometry.rows ||
      sample.row !== Math.floor((sample.cell - 1) / geometry.columns) + 1 ||
      sample.column !== ((sample.cell - 1) % geometry.columns) + 1
    )
      return false
    cells.add(sample.cell)
  }
  return true
}

async function generatePlan(folder, refs, { mode, page, limit, focus }, signal) {
  const sources = await mapTwo(refs, (ref) => readSource(folder, ref, signal))
  for (const source of sources) {
    source.start = 0
    source.end = source.duration ?? 0
    if (!focus) continue
    if (source.ref.path === focus.source) {
      check(
        source.duration && focus.end <= source.duration + 1e-6,
        'The focus range is outside the scoped video.'
      )
      source.start = focus.start
      source.end = Math.min(focus.end, source.duration)
    } else source.end = 0
  }
  check(
    sources.some(({ end, start }) => end > start),
    'Could not read a timed video stream from any scoped source.'
  )
  const reports = new Map(
    sources.map(({ ref, duration, issue }) => [
      ref.path,
      {
        path: ref.path,
        duration,
        samples: 0,
        candidates: 0,
        strategy: 'omitted',
        issue
      }
    ])
  )
  let grid
  const selected = []
  if (mode === 'grid') {
    const { slots, ...details } = gridPlan(sources, page)
    grid = details
    const results = await mapTwo(slots, async ({ source, start, end, number, cell }) => {
      const frame = (await readFrames(folder, source, start, end, 1, signal))[0]
      return { frame, ref: source.ref, cell, number }
    })
    for (const { frame, ref, cell, number } of results) {
      const report = reports.get(ref.path)
      report.strategy = 'grid'
      if (!frame) continue
      report.samples++
      report.candidates++
      selected.push({ ...frame, ref, cell, number })
    }
  } else {
    const assignments = overviewPlan(sources, limit)
    const result = await mapTwo(assignments, (item) => overviewFrames(folder, item, signal))
    for (const [index, { frames, strategy, candidates }] of result.entries()) {
      const { ref } = assignments[index].source
      const report = reports.get(ref.path)
      report.strategy = strategy
      report.samples = frames.length
      report.candidates = candidates
      for (const frame of frames) {
        const cell = selected.length + 1
        selected.push({ ...frame, ref, cell, number: cell })
      }
    }
  }
  for (const report of reports.values()) {
    if (report.strategy !== 'omitted' && !report.samples) report.issue = 'noSample'
  }
  const sheet = sheetGeometry(mode, selected.length)
  const samples = selected.map(({ ref, time, cell, number }) => ({
    id: sampleId(ref, time),
    source: ref.path,
    time,
    cell,
    number,
    row: Math.floor((cell - 1) / sheet.columns) + 1,
    column: ((cell - 1) % sheet.columns) + 1
  }))
  const plan = {
    sources: [...reports.values()],
    samples,
    streams: sources.map(({ stream }) => stream ?? null),
    ...(grid && { grid })
  }
  return { plan, frames: selected.map(({ pixels }) => pixels) }
}

async function cachedFrames(folder, refs, plan, signal) {
  const sources = new Map(
    refs.map((ref, index) => [
      ref.path,
      {
        ref,
        duration: plan.sources[index].duration,
        stream: plan.streams[index]
      }
    ])
  )
  return mapTwo(plan.samples, async ({ source, time }) => {
    const selected = sources.get(source)
    const start = Math.max(0, time - 0.000002)
    const end = Math.min(selected.duration, time + 0.000002)
    const [frame] = await readFrames(folder, selected, start, end, 1, signal)
    return frame?.time === time ? frame.pixels : null
  })
}

function metadataFor(plan, { mode, focus }) {
  const sampledSources = plan.sources.filter(({ samples }) => samples > 0).length
  return {
    mode,
    ...(focus && { focus }),
    ...(plan.grid && { grid: { ...plan.grid } }),
    sources: plan.sources.map((row) => ({ ...row })),
    samples: plan.samples.map((row) => ({ ...row })),
    ...(plan.samples.length && { sheet: sheetGeometry(mode, plan.samples.length) }),
    coverage: {
      sampledSources,
      omittedSources: plan.sources.length - sampledSources,
      partial: true
    }
  }
}

// Recheck every captured ref before any cache access and after decoding.
// A metadata request never includes image data in its result.
export async function scoutVideo(folder, inputs, { signal: externalSignal, ...options } = {}) {
  const bounds = AbortSignal.timeout(60000)
  const signal = externalSignal ? AbortSignal.any([bounds, externalSignal]) : bounds
  signal.throwIfAborted()
  const refs = refsSchema.parse(inputs)
  check(new Set(refs.map(({ path }) => path)).size === refs.length, 'Choose each source once.')
  for (const ref of refs) {
    videoFormat(ref.path, 'source')
    assertVideoInput(folder, ref)
  }
  const args = scoutInput.parse(options)
  check(args.mode === 'grid' || args.page === undefined, 'Page applies to grid mode.')
  check(args.mode === 'overview' || args.limit === undefined, 'Grid pages have ten cells.')
  args.page ??= 1
  args.limit ??= 10
  if (args.focus) {
    args.focus.source ??= refs.length === 1 ? refs[0].path : undefined
    check(
      refs.some(({ path }) => path === args.focus.source),
      'Choose one scoped source for the focus range.'
    )
  }
  const key = stamp([2, refs, args.mode, args.page, args.limit, args.focus])
  const memoryKey = folder + '/' + key
  const previous = memory.get(memoryKey)
  let image = previous?.image
  let plan = previous?.plan ?? diskPlan(folder, key)
  let frames
  if (!scopedPlan(plan, refs, args)) {
    ;({ plan, frames } = await generatePlan(folder, refs, args, signal))
    if (plan.samples.length) diskPlan(folder, key, plan)
  }
  if (args.preview && plan.samples.length && !image) {
    frames ??= await cachedFrames(folder, refs, plan, signal)
    if (frames.some((frame) => !frame)) {
      ;({ plan, frames } = await generatePlan(folder, refs, args, signal))
      if (plan.samples.length) diskPlan(folder, key, plan)
    }
    if (frames.length) image = await makeSheet(metadataFor(plan, args), frames, signal)
  }
  signal.throwIfAborted()
  for (const ref of refs) assertVideoInput(folder, ref)
  remember(memoryKey, { plan, image })
  return { metadata: metadataFor(plan, args), ...(args.preview && image && { image }) }
}

export function videoScoutTool(server, store, bound, constraints, onPreview) {
  const fixed =
    typeof constraints === 'function' || constraints === undefined
      ? constraints
      : refsSchema.parse(constraints)
  check(!fixed || bound, 'A constrained scout must be bound to one production.')
  const input = z.strictObject({
    projectId: z.string().min(1),
    ...(!fixed && { sources: z.array(videoPath).min(1).max(maxSources) }),
    ...scoutInput.shape
  })
  server.registerTool(
    'video_scout',
    {
      description:
        'Sample local video visually without using audio. Overview selects up to ten representative frames by default. Grid takes one frame per ten seconds and returns ten numbered cells per page. For detail, focus on a time range in one scoped source. Set preview true to return a JPEG. Use sample IDs and source times as evidence, and treat coverage as partial.',
      inputSchema: input,
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async (request, extra) => {
      const { projectId, sources, ...options } = input.parse(request)
      check(!bound || projectId === bound, 'This chat is bound to one production.')
      const folder = store.projectFolder(projectId)
      const refs =
        typeof fixed === 'function'
          ? refsSchema.parse(await fixed())
          : (fixed ?? sources.map((source) => captureVideoInput(folder, source, 'source')))
      const { metadata, image } = await scoutVideo(folder, refs, { ...options, signal: extra?.signal })
      if (image && onPreview) await onPreview(metadata.samples)
      return {
        content: [
          { type: 'text', text: JSON.stringify(metadata) },
          ...(image ? [{ type: 'image', data: image.toString('base64'), mimeType: 'image/jpeg' }] : [])
        ]
      }
    }
  )
}
