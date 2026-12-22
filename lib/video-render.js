import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { runInBackground } from './device-load.js'
import { runtimeEnv } from './platform.js'
import { check, checkedPath, directory, fileName, fingerprint, locked } from './storage-files.js'
import {
  assertVideoInput,
  captureVideoInput,
  openVideoInput,
  readVideoJSON,
  videoFormat,
  videoInputRef,
  videoPath
} from './video-input.js'
import {
  loadVideoTimeline,
  shotSource,
  sourceIndex,
  timelineName,
  timelineRevision,
  videoMetadata
} from './video-timeline.js'
import { segmentCache } from './video-render-cache.js'
import { checkBriefCuts } from './video-exclusions.js'
import { workerProgress } from './worker-tools.js'

const rate = 48000
const videoCodecs = 'h264,hevc,vp8,vp9,av1,libdav1d,mpeg4,mjpeg,prores'
const audioCodecs =
  'aac,opus,vorbis,mp3,mp3float,flac,alac,ac3,eac3,pcm_s16le,pcm_s24le,pcm_s32le,pcm_f32le,pcm_s16be,pcm_s24be'
const name = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/)
const pixel = z.number().int().min(0).max(8192)
const rectangle = z.strictObject({
  x: pixel,
  y: pixel,
  width: pixel.positive(),
  height: pixel.positive()
})
const dimension = pixel.min(2).refine((value) => value % 2 === 0, 'Use an even canvas dimension')
const fps = z
  .number()
  .int()
  .refine(
    (value) => value >= 1 && value <= 60 && rate % value === 0,
    'Use a frame rate from 1 to 60 that divides 48000, such as 24, 25, 30, 50 or 60'
  )
const layout = z.strictObject({
  segment: z.string().min(1).max(160),
  picture: videoPath.optional(),
  crop: rectangle.optional(),
  masks: z.array(rectangle).max(20).optional(),
  mute: z.boolean().optional()
})
const effectiveInput = z.strictObject({
  timeline: timelineName,
  brief: timelineName.optional(),
  revision: timelineRevision,
  name,
  width: dimension,
  height: dimension,
  fps: fps.default(30),
  audio: z.enum(['source', 'alternate', 'mute']).default('source'),
  layouts: z.array(layout).max(500).default([]),
  proofTimes: z.array(z.number().nonnegative()).max(24).optional()
})
const layoutFields = ['picture', 'crop', 'masks', 'mute']
const layoutPatch = layout.extend(
  Object.fromEntries(layoutFields.map((field) => [field, layout.shape[field].nullable()]))
)
const renderInput = effectiveInput.extend({
  inheritFrom: name.optional(),
  width: dimension.optional(),
  height: dimension.optional(),
  fps: fps.optional(),
  audio: effectiveInput.shape.audio.unwrap().optional(),
  layouts: z.array(layoutPatch).max(500).optional()
})
const verifyInput = z.strictObject({ name })
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const reuseInput = z.object({
  encoded: z.number().int().nonnegative(),
  reused: z.number().int().nonnegative(),
  total: z.number().int().positive()
})
const manifestCut = z.object({
  id: z.string().min(1),
  src: z.tuple([z.number(), z.number()]).optional(),
  sourceIndex: sourceIndex.optional(),
  duration: z.number().positive().optional(),
  frames: z.tuple([z.number().int().nonnegative(), z.number().int().positive()]),
  crop: rectangle.optional(),
  masks: z.array(rectangle).max(20),
  mute: z.boolean(),
  visual: z.string().optional()
})
const manifestInput = z.object({
  format: z.literal(1),
  settings: effectiveInput,
  inheritFrom: name.optional(),
  briefRevision: timelineRevision.optional(),
  cuts: z.array(manifestCut).min(1).max(500),
  reuse: reuseInput.optional(),
  pictures: z.array(videoInputRef).max(500).default([]),
  sources: z.array(videoInputRef).min(1).max(50).optional(),
  timelineFingerprint: hash,
  frames: z.number().int().positive(),
  sha256: hash,
  audio: z.enum(['source', 'alternate', 'silence']),
  proofs: z.array(z.object({ frame: z.number().int().nonnegative(), sha256: hash })).max(24)
})

const time = (seconds) => seconds.toFixed(6)
const relativeDraft = (name) => 'Drafts/Video/' + fileName(name + '.mp4')
const relativeProofs = (name) => 'Work/Video/Renders/' + name
const proofFile = (frame) => 'frame-' + String(frame).padStart(7, '0') + '.png'
const jsonHash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right)

function partKey(toolchain, cut, settings, source, alternate, video, audio, picture) {
  const { width, height, fps } = settings
  const videoInput = picture ?? [source, video.index, cut.src, cut.crop, cut.masks]
  const audioInput = audio && !cut.mute ? [alternate ?? source, audio.index, cut.src] : null
  return jsonHash([
    2,
    toolchain,
    width,
    height,
    fps,
    cut.frames[1] - cut.frames[0],
    videoInput,
    audioInput
  ])
}

function runMedia(
  program,
  args,
  { cwd, handles = [], timeout = 3600000, signal, onActivity, countFrames } = {}
) {
  signal?.throwIfAborted()
  const limits = ['-v', 'error', '-max_alloc', '268435456', '-max_pixels', '67108864']
  const ffmpeg =
    program === 'ffmpeg'
      ? ['-nostdin', '-xerror', '-filter_threads', '2', '-filter_complex_threads', '2']
      : []
  // Only callers that write media to a file or the null muxer enable this.
  // The progress stream never shares stdout with probe output or media bytes.
  const progress = (countFrames || onActivity) && { frame: 0, out_time_us: 0 }
  if (progress) ffmpeg.push('-nostats', '-stats_period', '2', '-progress', 'pipe:1')
  return new Promise((resolve, reject) => {
    const child = spawn(program, [...limits, ...ffmpeg, ...args], {
      cwd,
      env: runtimeEnv(),
      stdio: [handles[0] ?? 'ignore', 'pipe', 'pipe', ...handles.slice(1)],
      timeout,
      killSignal: 'SIGKILL',
      windowsHide: true
    })
    runInBackground(child)
    const abort = () => child.kill('SIGKILL')
    signal?.addEventListener('abort', abort, { once: true })
    let stdout = ''
    let stderr = ''
    let tail = ''
    let advanced = false
    child.stdout.setEncoding('utf8').on('data', (data) => {
      if (progress) {
        const lines = (tail + data).split('\n')
        const trailing = lines.pop()
        tail = trailing.length <= 96 ? trailing : ''
        for (const line of lines) {
          const metric = /^(frame|out_time_us)=\s*(\d{1,15})\r?$/.exec(line)
          if (metric && Number(metric[2]) > progress[metric[1]]) {
            progress[metric[1]] = Number(metric[2])
            advanced = true
          }
          if (advanced && /^progress=(continue|end)\r?$/.test(line)) {
            advanced = false
            onActivity?.()
          }
        }
        return
      }
      stdout += data
      if (stdout.length > 1024 * 1024) child.kill('SIGKILL')
    })
    child.stderr.setEncoding('utf8').on('data', (data) => {
      stderr = (stderr + data).slice(-2000)
    })
    let startupError
    child.once('error', (error) => {
      startupError = error
    })
    child.once('close', (code, killedBy) => {
      signal?.removeEventListener('abort', abort)
      if (signal?.aborted) reject(signal.reason)
      else if (startupError) reject(new Error(program + ' could not start: ' + startupError.message))
      else if (code === 0) resolve(progress ? progress.frame : stdout)
      else reject(new Error(program + ' failed: ' + (stderr.trim() || killedBy || code)))
    })
  })
}

function input(format, { seek, alternate, fps } = {}) {
  return [
    '-protocol_whitelist',
    'fd',
    '-codec_whitelist',
    format === 'png_pipe' ? 'png' : videoCodecs + ',' + audioCodecs,
    '-threads',
    '2',
    '-f',
    format,
    ...(format === 'png_pipe' ? ['-framerate', String(fps)] : []),
    ...(format === 'mov' ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []),
    ...(seek === undefined ? [] : ['-ss', time(seek)]),
    ...(alternate ? ['-fd', '3'] : []),
    '-i',
    'fd:'
  ]
}

async function fromFiles(program, folder, refs, args, options) {
  const handles = []
  try {
    for (const ref of refs) handles.push(openVideoInput(folder, ref).fd)
    return await runMedia(program, args, { ...options, handles })
  } finally {
    for (const handle of handles) fs.closeSync(handle)
  }
}

async function probe(folder, ref, format, signal) {
  const result = await fromFiles(
    'ffprobe',
    folder,
    [ref],
    [
      ...input(format),
      '-show_entries',
      'stream=index,codec_type,codec_name,width,height,sample_aspect_ratio,pix_fmt,color_transfer,r_frame_rate,nb_frames,time_base,duration,duration_ts,start_pts,start_time,channels,sample_rate:stream_side_data=rotation:stream_disposition=attached_pic:format=duration,start_time',
      '-of',
      'json'
    ],
    { timeout: 60000, signal }
  )
  return JSON.parse(result)
}

function duration(info, stream) {
  const start = Number(info.format?.start_time ?? 0)
  const streamStart = Number(stream.start_time ?? start)
  const streamDuration = Number(stream.duration)
  return streamDuration > 0 ? streamStart - start + streamDuration : Number(info.format?.duration)
}

function sourceGeometry(stream) {
  check(stream && stream.width > 0 && stream.height > 0, 'No usable video stream in the source.')
  const rotation = Number(
    stream.side_data_list?.find((item) => item.rotation !== undefined)?.rotation ?? 0
  )
  check(rotation % 90 === 0, 'Only right-angle source rotation is supported.')
  return Math.abs(rotation % 180) === 90
    ? { width: stream.height, height: stream.width }
    : { width: stream.width, height: stream.height }
}

function cutsFor(timeline, settings, sources, alternateEnd) {
  const layouts = new Map(settings.layouts.map((entry) => [entry.segment, entry]))
  check(layouts.size === settings.layouts.length, 'Use one layout per segment.')
  check(timeline.segments.length > 0 && timeline.segments.length <= 500, 'Use 1 to 500 render segments.')
  let seconds = 0
  let frame = 0
  const cuts = timeline.segments.map(({ id, src, sourceIndex, visual, duration }) => {
    const [start, end] = src ?? [0, duration]
    const { geometry, end: videoEnd } = sources[sourceIndex ?? 0]
    check(!src || end <= videoEnd + 0.000001, 'Cut ends beyond the source video: ' + id)
    const { crop, masks = [], mute = false, picture } = layouts.get(id) ?? {}
    layouts.delete(id)
    check(src || picture, 'Supply a PNG in layouts[].picture for timed insert ' + id)
    check(!picture || (!crop && !masks.length), 'Use a finished picture without crop or masks: ' + id)
    check(
      !src || mute || alternateEnd === undefined || end <= alternateEnd + 0.000001,
      'Cut ends beyond the alternate audio: ' + id
    )
    check(
      [...(crop ? [crop] : []), ...masks].every(
        (box) => box.x + box.width <= geometry.width && box.y + box.height <= geometry.height
      ),
      'Crop or mask exceeds the oriented source frame: ' + id
    )
    seconds += end - start
    const endFrame = Math.round(seconds * settings.fps)
    check(endFrame > frame, 'Cut is shorter than one rendered frame: ' + id)
    const cut = {
      id,
      src,
      sourceIndex,
      duration,
      frames: [frame, endFrame],
      crop,
      masks,
      mute: !src || mute || !!timeline.sources,
      visual
    }
    frame = endFrame
    return cut
  })
  check(layouts.size === 0, 'Layout refers to an unknown segment: ' + layouts.keys().next().value)
  check(seconds <= 6 * 3600, 'Render duration exceeds six hours.')
  return cuts
}

function videoFilter(cut, { width, height, fps }, picture) {
  const { crop, masks } = cut
  return [
    picture ? 'trim=end_frame=1' : 'trim=end=' + time(cut.src[1] - cut.src[0]),
    ...(crop || masks.length ? ['format=yuv444p'] : []),
    ...masks.map(
      ({ x, y, width, height }) => `drawbox=x=${x}:y=${y}:w=${width}:h=${height}:c=black:t=fill`
    ),
    ...(crop ? [`crop=w=${crop.width}:h=${crop.height}:x=${crop.x}:y=${crop.y}:exact=1`] : []),
    `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1`,
    'format=yuv420p',
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black`,
    `fps=${fps}:start_time=0:eof_action=pass`,
    'tpad=stop_mode=clone:stop=' + (picture ? cut.frames[1] - cut.frames[0] : 1),
    `trim=end_frame=${cut.frames[1] - cut.frames[0]}`,
    'setpts=N'
  ].join(',')
}

async function renderCut(
  folder,
  cwd,
  filename,
  cut,
  settings,
  source,
  alternate,
  video,
  audio,
  { signal, picture, onActivity }
) {
  const [start, end] = cut.src ?? [0, cut.duration]
  const frames = cut.frames[1] - cut.frames[0]
  const samples = frames * (rate / settings.fps)
  const useAudio = audio && !cut.mute
  const externalAudio = useAudio && (alternate ?? (picture && source))
  const refs = [picture ?? source]
  if (externalAudio) refs.push(externalAudio)
  const audioInput = useAudio
    ? `[${externalAudio ? 1 : 0}:${audio.index}]aresample=${rate}:async=1:first_pts=0,atrim=end=${time(end - start)},`
    : `anullsrc=r=${rate}:cl=stereo,`
  const filters =
    `[0:${picture ? 0 : video.index}]${videoFilter(cut, settings, picture)}[v];` +
    audioInput +
    // FFmpeg's automatic mono upmix attenuates each channel by 3 dB.
    (useAudio && audio.channels === 1 ? 'pan=stereo|c0=c0|c1=c0,' : '') +
    `aformat=sample_rates=${rate}:channel_layouts=stereo,apad=whole_len=${samples},atrim=end_sample=${samples},asetpts=N/SR/TB[a]`
  await fromFiles(
    'ffmpeg',
    folder,
    refs,
    [
      ...(picture
        ? input('png_pipe', { fps: settings.fps })
        : input(videoFormat(source.path, 'source'), { seek: start })),
      ...(externalAudio ? input(videoFormat(externalAudio.path), { seek: start, alternate: true }) : []),
      '-filter_complex',
      filters,
      '-map',
      '[v]',
      '-map',
      '[a]',
      '-map_metadata',
      '-1',
      '-map_metadata:s',
      '-1',
      '-map_chapters',
      '-1',
      '-c:v',
      'libx264',
      '-preset',
      'fast',
      '-crf',
      '19',
      '-threads',
      '2',
      '-c:a',
      'pcm_s16le',
      '-ar',
      String(rate),
      '-ac',
      '2',
      '-video_track_timescale',
      String(rate),
      '-movie_timescale',
      String(rate),
      '-f',
      'mov',
      '-n',
      filename
    ],
    { cwd, signal, onActivity }
  )
  // A truncated source or timestamp gap must not silently shift later cuts.
  const part = captureVideoInput(cwd, filename, 'source')
  const result = await probe(cwd, part, 'mov', signal)
  const [encodedVideo, encodedAudio] = result.streams
  check(
    Number(encodedVideo?.nb_frames) === frames && Number(encodedAudio?.duration_ts) === samples,
    'Cut did not render the requested video frames and audio samples: ' + cut.id
  )
}

async function assemble(cwd, cuts, settings, { signal, onActivity }) {
  // The concat demuxer takes microseconds. Round absolute boundaries so the
  // error stays under one microsecond across the full sequence.
  const boundary = (frame) => Math.round((frame * 1e6) / settings.fps)
  const list = cuts.map(
    ({ frames: [start, end] }, index) =>
      'file ' + partFile(index) + '\nduration ' + time((boundary(end) - boundary(start)) / 1e6)
  )
  fs.writeFileSync(path.join(cwd, 'parts.txt'), list.join('\n') + '\n', { flag: 'wx', mode: 0o600 })
  const frames = cuts.at(-1).frames[1]
  const samples = frames * (rate / settings.fps)
  await runMedia(
    'ffmpeg',
    [
      '-protocol_whitelist',
      'file',
      '-format_whitelist',
      'concat,mov',
      '-f',
      'concat',
      '-safe',
      '1',
      '-i',
      'parts.txt',
      '-map',
      '0:v:0',
      '-map',
      '0:a:0',
      '-map_metadata',
      '-1',
      '-map_metadata:s',
      '-1',
      '-map_chapters',
      '-1',
      '-c:v',
      'copy',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-ar',
      String(rate),
      '-af',
      `aresample=${rate}:async=1:first_pts=0,apad=whole_len=${samples},atrim=end_sample=${samples}`,
      '-video_track_timescale',
      String(rate),
      '-movie_timescale',
      String(rate),
      '-movflags',
      '+faststart',
      '-f',
      'mp4',
      '-n',
      'movie.mp4'
    ],
    { cwd, signal, onActivity }
  )
  for (const [index] of cuts.entries()) fs.unlinkSync(path.join(cwd, partFile(index)))
  return frames
}

const partFile = (index) => 'part-' + index + '.mov'

async function verifyMedia(folder, ref, settings, frames, { signal, onActivity }) {
  const info = await probe(folder, ref, 'mov', signal)
  const [video, audio] = info.streams ?? []
  const samples = frames * (rate / settings.fps)
  check(
    info.streams?.length === 2 &&
      video?.codec_name === 'h264' &&
      audio?.codec_name === 'aac' &&
      video.width === settings.width &&
      video.height === settings.height &&
      video.sample_aspect_ratio === '1:1' &&
      video.pix_fmt === 'yuv420p' &&
      video.r_frame_rate === settings.fps + '/1' &&
      Number(video.nb_frames) === frames &&
      video.time_base === '1/' + rate &&
      Math.abs(Number(video.duration_ts) - samples) <= 1 &&
      audio.channels === 2 &&
      Number(audio.sample_rate) === rate &&
      audio.time_base === '1/' + rate &&
      Number(audio.duration_ts) === samples &&
      Number(video.start_pts) === 0 &&
      Number(audio.start_pts) === 0,
    'Rendered MP4 has unexpected streams, dimensions, frame count or timing.'
  )
  const decodedFrames = await fromFiles(
    'ffmpeg',
    folder,
    [ref],
    [...input('mov'), '-map', '0:v:0', '-map', '0:a:0', '-fps_mode', 'passthrough', '-f', 'null', '-'],
    { signal, onActivity, countFrames: true }
  )
  check(decodedFrames === frames, 'The decoded video frame count differs from the timeline.')
  return {
    width: video.width,
    height: video.height,
    fps: settings.fps,
    frames,
    duration: frames / settings.fps,
    videoCodec: 'h264',
    audioCodec: 'aac',
    audioSampleRate: rate
  }
}

function reviewFrames(cuts, frames, settings) {
  const requested = settings.proofTimes
  if (requested) {
    check(
      requested.every((seconds) => seconds < frames / settings.fps),
      'Proof time is outside the render.'
    )
    return [
      ...new Set(requested.map((seconds) => Math.min(frames - 1, Math.floor(seconds * settings.fps))))
    ].sort((a, b) => a - b)
  }
  const count = Math.min(12, cuts.length)
  return Array.from({ length: count }, (_, index) => {
    const cut = Math.round((index * (cuts.length - 1)) / Math.max(1, count - 1))
    const [start, end] = cuts[cut].frames
    return Math.floor((start + end - 1) / 2)
  })
}

async function hashFile(folder, ref, signal) {
  signal?.throwIfAborted()
  const { fd } = openVideoInput(folder, ref)
  const digest = createHash('sha256')
  for await (const chunk of fs.createReadStream(null, { fd, signal })) digest.update(chunk)
  assertVideoInput(folder, ref)
  return digest.digest('hex')
}

function localFile(folder, relative) {
  const file = checkedPath(folder, relative)
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })
  check(stat?.isFile(), 'Render file unavailable: ' + relative, 404)
  // PNGs and the manifest share the same descriptor-based read guards as media.
  return { path: relative, fingerprint: fingerprint(stat) }
}

function outputPaths(folder, name) {
  return {
    movie: checkedPath(folder, relativeDraft(name)),
    proofs: checkedPath(folder, relativeProofs(name))
  }
}

export function requireFreshRender(folder, name) {
  verifyInput.parse({ name })
  const targets = outputPaths(folder, name)
  check(
    !fs.existsSync(targets.movie) && !fs.existsSync(targets.proofs),
    'Choose a new render name.',
    409
  )
  return targets
}

function readManifest(folder, name) {
  const ref = localFile(folder, relativeProofs(name) + '/render.json')
  const manifest = manifestInput.parse(readVideoJSON(folder, ref, 16 * 1024 * 1024))
  const { settings, cuts, pictures, reuse } = manifest
  check(settings.name === name, 'Render manifest belongs to a different draft.')
  const timeline = loadVideoTimeline(folder, settings.timeline, settings.revision)
  check(jsonHash(timeline) === manifest.timelineFingerprint, 'The rendered timeline revision changed.')
  check(
    same(manifest.sources, timeline.sources),
    'Render manifest sources do not match the saved timeline.'
  )
  if (timeline.sources) {
    check(
      settings.audio === 'mute' && manifest.audio === 'silence' && !settings.brief,
      'Invalid visual-only render settings.'
    )
    for (const source of timeline.sources) assertVideoInput(folder, source)
  }
  const layouts = new Map(settings.layouts.map((layout) => [layout.segment, layout]))
  const imagePaths = settings.layouts.filter(({ picture }) => picture).map(({ picture }) => picture)
  check(
    same(
      imagePaths,
      pictures.map(({ path }) => path)
    ),
    'Invalid render picture list.'
  )
  let seconds = 0
  let frame = 0
  check(cuts.length === timeline.segments.length, 'Invalid render cut count.')
  for (const [index, { id, src, sourceIndex, duration }] of timeline.segments.entries()) {
    seconds += src ? src[1] - src[0] : duration
    const end = Math.round(seconds * settings.fps)
    const { crop, masks = [], mute = false } = layouts.get(id) ?? {}
    const cut = cuts[index]
    check(
      cut.id === id &&
        same(cut.src, src) &&
        cut.sourceIndex === sourceIndex &&
        cut.duration === duration &&
        end > frame &&
        same(cut.frames, [frame, end]) &&
        same(cut.crop, crop) &&
        same(cut.masks, masks) &&
        cut.mute === (!src || mute || !!timeline.sources),
      'Render manifest has inconsistent settings or timing for ' + id
    )
    frame = end
  }
  check(
    manifest.frames === frame && manifest.proofs.every(({ frame }) => frame < manifest.frames),
    'Invalid render manifest frame range.'
  )
  check(
    !reuse || (reuse.total === cuts.length && reuse.encoded + reuse.reused === reuse.total),
    'Invalid render reuse counts.'
  )
  return { ref, manifest, timeline }
}

export function readVideoRenderManifest(folder, input) {
  return readManifest(folder, verifyInput.parse(input).name).manifest
}

function checkReusedSource(src, source, oldRange, id, patch, layout, audio, protectedRanges) {
  for (const { range, ref, protections } of protectedRanges) {
    if (!same(source, ref)) continue
    const start = Math.max(src[0], range[0])
    const end = Math.min(src[1], range[1])
    if (start >= end || (oldRange && start >= oldRange[0] && end <= oldRange[1])) continue
    for (const [field, value] of protections) {
      if (patch?.[field] !== undefined || same(layout[field], value)) continue
      if (field === 'mute' ? audio === 'mute' : layout.picture) continue
      check(
        false,
        'Segment ' +
          id +
          ' reuses previously protected footage. Specify ' +
          field +
          ' explicitly for this segment.'
      )
    }
  }
}

function resolveSettings(folder, request, timeline) {
  const { inheritFrom, layouts: patches = [], ...overrides } = request
  const previous = inheritFrom ? readManifest(folder, inheritFrom) : undefined
  const prior = previous?.manifest.settings
  check(!prior || prior.timeline === timeline.timeline, 'Inherit from a render of the same timeline.')
  check(
    !previous || same(previous.timeline.sources, timeline.sources),
    'The visual-only source bindings changed.'
  )
  check(
    !prior?.brief || !overrides.brief || overrides.brief === prior.brief,
    'Keep the editing brief of the inherited draft.'
  )
  const patchById = new Map(patches.map((patch) => [patch.segment, patch]))
  check(patchById.size === patches.length, 'Use one layout per segment.')
  const oldLayouts = new Map(prior?.layouts.map((layout) => [layout.segment, layout]))
  const oldSegments = new Map(previous?.timeline.segments.map((segment) => [segment.id, segment]))
  const oldPictures = new Map(
    prior?.layouts
      .filter(({ picture }) => picture)
      .map(({ segment }, index) => [segment, previous.manifest.pictures[index]])
  )
  if (timeline.sources) {
    check(!overrides.audio || overrides.audio === 'mute', 'Visual-only timelines must use muted audio.')
    check(!overrides.brief, 'Visual-only timelines have no transcript brief.')
    check(
      patches.every(({ mute }) => mute !== false),
      'Visual-only timelines must use muted audio.'
    )
  }
  const audio = timeline.sources ? 'mute' : (overrides.audio ?? prior?.audio)
  check(
    audio !== 'alternate' ||
      overrides.audio !== undefined ||
      same(previous.timeline.audio, timeline.audio),
    'Alternate audio changed. Specify audio explicitly for this revision.'
  )
  const protectedRanges = []
  for (const [id, layout] of oldLayouts) {
    const oldSegment = oldSegments.get(id)
    const range = oldSegment?.src
    if (!range) continue
    const protections = layoutFields.flatMap((field) => {
      const value = layout[field]
      return value && (field !== 'masks' || value.length) ? [[field, value]] : []
    })
    if (protections.length)
      protectedRanges.push({ range, ref: shotSource(previous.timeline, oldSegment), protections })
  }
  const layouts = []
  const pinnedPictures = new Map()
  for (const segment of timeline.segments) {
    const { id, src } = segment
    const patch = patchById.get(id)
    const old = oldLayouts.get(id)
    const oldSegment = oldSegments.get(id)
    const source = src && shotSource(timeline, segment)
    const priorSource = oldSegment?.src && shotSource(previous.timeline, oldSegment)
    const changedSource = source && priorSource && !same(source, priorSource)
    const merged = { segment: id, ...old }
    if (src && oldSegment && !oldSegment.src && patch?.mute === undefined) merged.mute = true
    for (const field of layoutFields) {
      if (patch?.[field] === null) delete merged[field]
      else if (patch?.[field] !== undefined) merged[field] = patch[field]
    }
    if (src && changedSource)
      check(
        !old?.crop || patch?.crop !== undefined,
        'The source changed. Specify crop explicitly for segment ' + id
      )
    const outsideMaskedRange =
      src && oldSegment?.src && (src[0] < oldSegment.src[0] || src[1] > oldSegment.src[1])
    check(
      !src ||
        !old?.masks?.length ||
        (!changedSource && !outsideMaskedRange) ||
        patch?.masks !== undefined,
      'The source or masked range changed. Specify masks explicitly for segment ' + id
    )
    if (src)
      checkReusedSource(
        src,
        source,
        changedSource ? undefined : oldSegment?.src,
        id,
        patch,
        merged,
        audio,
        protectedRanges
      )
    if (merged.picture && patch?.picture === undefined) {
      const pinned = oldPictures.get(id)
      try {
        assertVideoInput(folder, pinned)
      } catch {
        throw new Error('Inherited picture changed. Specify picture explicitly for segment ' + id)
      }
      pinnedPictures.set(id, pinned)
    }
    if (layoutFields.some((field) => merged[field] !== undefined)) layouts.push(merged)
    patchById.delete(id)
  }
  check(patchById.size === 0, 'Layout refers to an unknown segment: ' + patchById.keys().next().value)
  return {
    settings: effectiveInput.parse({
      timeline: request.timeline,
      revision: request.revision,
      name: request.name,
      brief: overrides.brief ?? prior?.brief,
      width: overrides.width ?? prior?.width,
      height: overrides.height ?? prior?.height,
      fps: overrides.fps ?? prior?.fps,
      audio,
      layouts,
      proofTimes: overrides.proofTimes
    }),
    pinnedPictures
  }
}

export function validateRenderSettings(folder, timeline, input) {
  resolveSettings(folder, renderInput.parse(input), timeline)
}

export async function renderVideo(
  folder,
  inputSettings,
  { signal, onProgress = () => {}, onActivity = workerProgress } = {}
) {
  signal?.throwIfAborted()
  const request = renderInput.parse(inputSettings)
  const timeline = loadVideoTimeline(folder, request.timeline, request.revision)
  const { settings, pinnedPictures } = resolveSettings(folder, request, timeline)
  const briefRevision = checkBriefCuts(folder, settings.brief, timeline)
  const sources = timeline.sources ?? [timeline.source]
  const alternate = settings.audio === 'alternate' ? timeline.audio : undefined
  check(settings.audio !== 'alternate' || alternate, 'The timeline has no alternate audio.')
  requireFreshRender(folder, settings.name)
  const total = timeline.segments.length + 4
  const progress = (progress, message) => onProgress({ progress, total, message })
  await progress(0, 'Inspecting source media')
  for (const source of sources) assertVideoInput(folder, source)
  const sourceMedia = []
  for (const source of sources) {
    const info = await probe(folder, source, videoFormat(source.path, 'source'), signal)
    const video = info.streams.find(
      (stream) => stream.codec_type === 'video' && !stream.disposition?.attached_pic
    )
    const geometry = sourceGeometry(video)
    check(
      !['smpte2084', 'arib-std-b67'].includes(video.color_transfer),
      'Convert HDR footage to SDR first.'
    )
    const end = duration(info, video)
    check(Number.isFinite(end) && end > 0, 'Source has no usable video duration: ' + source.path)
    sourceMedia.push({
      video,
      geometry,
      end,
      audio: info.streams.find((stream) => stream.codec_type === 'audio')
    })
  }
  const alternateInfo =
    alternate && (await probe(folder, alternate, videoFormat(alternate.path), signal))
  const audio =
    settings.audio === 'mute'
      ? undefined
      : alternateInfo
        ? alternateInfo.streams.find((stream) => stream.codec_type === 'audio')
        : sourceMedia[0].audio
  check(!alternate || audio, 'No usable audio stream in the alternate file.')
  const cuts = cutsFor(
    timeline,
    settings,
    sourceMedia,
    alternate ? duration(alternateInfo, audio) : undefined
  )
  const sampledFrames = reviewFrames(cuts, cuts.at(-1).frames[1], settings)
  const pictures = new Map(
    settings.layouts
      .filter((entry) => entry.picture)
      .map(({ segment, picture }) => [
        segment,
        pinnedPictures.get(segment) ?? captureVideoInput(folder, picture, 'picture')
      ])
  )
  const renders = directory(directory(directory(folder, 'Work'), 'Video'), 'Renders')
  directory(directory(folder, 'Drafts'), 'Video')
  const cwd = fs.mkdtempSync(path.join(renders, '.render-'))
  try {
    const cache = segmentCache(folder)
    const toolchain =
      cache && jsonHash(await runMedia('ffmpeg', ['-version'], { signal, timeout: 60000 }))
    const reuse = { encoded: 0, reused: 0, total: cuts.length }
    for (const [index, cut] of cuts.entries()) {
      const file = partFile(index)
      const picture = pictures.get(cut.id)
      const source = sources[cut.sourceIndex ?? 0]
      const { video } = sourceMedia[cut.sourceIndex ?? 0]
      assertVideoInput(folder, source)
      const key = cache && partKey(toolchain, cut, settings, source, alternate, video, audio, picture)
      const position = index + 1 + ' of ' + cuts.length
      if (await cache?.restore(key, path.join(cwd, file), signal)) {
        reuse.reused++
        await progress(index + 1, 'Reused segment ' + position)
        continue
      }
      await progress(index + 1, 'Rendering segment ' + position)
      await renderCut(folder, cwd, file, cut, settings, source, alternate, video, audio, {
        signal,
        picture,
        onActivity
      })
      reuse.encoded++
      assertVideoInput(folder, source)
      if (alternate) assertVideoInput(folder, alternate)
      if (picture) assertVideoInput(folder, picture)
      await cache?.save(key, cwd, file, signal)
    }
    await progress(total - 3, 'Assembling the MP4')
    const frames = await assemble(cwd, cuts, settings, { signal, onActivity })
    fs.chmodSync(path.join(cwd, 'movie.mp4'), 0o600)
    const movie = captureVideoInput(cwd, 'movie.mp4', 'source')
    await progress(total - 2, 'Verifying video and audio timing')
    const media = await verifyMedia(cwd, movie, settings, frames, { signal, onActivity })
    await progress(total - 1, 'Extracting review frames')
    const proofDir = path.join(cwd, 'proofs')
    fs.mkdirSync(proofDir, { mode: 0o700 })
    const proofs = []
    for (const frame of sampledFrames) {
      const file = proofFile(frame)
      // Seek between the requested frame and the previous one so rounding
      // never skips a frame whose timestamp is just below the seek threshold.
      await fromFiles(
        'ffmpeg',
        cwd,
        [movie],
        [
          ...input('mov', { seek: Math.max(0, (frame - 0.5) / settings.fps) }),
          '-map',
          '0:v:0',
          '-vf',
          "scale='min(iw,1280)':-2",
          '-frames:v',
          '1',
          '-threads',
          '2',
          '-f',
          'image2',
          '-update',
          '1',
          '-c:v',
          'png',
          '-n',
          file
        ],
        { cwd: proofDir, timeout: 60000, signal }
      )
      fs.chmodSync(path.join(proofDir, file), 0o600)
      proofs.push({ frame, sha256: await hashFile(proofDir, localFile(proofDir, file), signal) })
    }
    const manifest = {
      format: 1,
      settings,
      inheritFrom: request.inheritFrom,
      briefRevision,
      reuse,
      pictures: [...pictures.values()],
      ...(timeline.sources && { sources }),
      timelineFingerprint: jsonHash(timeline),
      frames,
      sha256: await hashFile(cwd, movie, signal),
      media,
      cuts,
      audio: audio && cuts.some(({ mute }) => !mute) ? settings.audio : 'silence',
      visualGuidance: cuts.filter(({ visual }) => visual).map(({ id }) => id),
      proofs
    }
    fs.writeFileSync(path.join(proofDir, 'render.json'), JSON.stringify(manifest, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o600
    })
    const publish = () =>
      locked(path.join(renders, '.publish.db'), () => {
        signal?.throwIfAborted()
        for (const source of sources) assertVideoInput(folder, source)
        if (alternate) assertVideoInput(folder, alternate)
        for (const picture of pictures.values()) assertVideoInput(folder, picture)
        assertVideoInput(cwd, movie)
        check(
          jsonHash(loadVideoTimeline(folder, settings.timeline, settings.revision)) ===
            manifest.timelineFingerprint,
          'The rendered timeline revision changed.'
        )
        check(
          checkBriefCuts(folder, settings.brief, timeline) === briefRevision,
          'The editing brief changed during rendering. Render again.',
          409
        )
        const targets = requireFreshRender(folder, settings.name)
        fs.renameSync(proofDir, targets.proofs)
        try {
          fs.linkSync(path.join(cwd, movie.path), targets.movie)
        } catch (error) {
          fs.renameSync(targets.proofs, proofDir)
          throw error
        }
      })
    if (settings.brief) {
      const briefs = videoMetadata(folder, 'briefs')
      check(briefs, 'The editing brief is unavailable.', 409)
      locked(path.join(briefs, 'lock.db'), publish)
    } else publish()
    // The draft has already been published if a progress observer disconnects.
    await Promise.resolve()
      .then(() => progress(total, 'Draft and review frames ready'))
      .catch(() => {})
    return summary(manifest)
  } finally {
    fs.rmSync(cwd, { force: true, recursive: true })
  }
}

function summary({ settings, media, cuts, audio, visualGuidance, proofs, sha256, inheritFrom, reuse }) {
  const base = relativeProofs(settings.name)
  return {
    path: relativeDraft(settings.name),
    manifest: base + '/render.json',
    timeline: settings.timeline,
    revision: settings.revision,
    ...(settings.brief && { brief: settings.brief }),
    ...(inheritFrom && { inheritFrom }),
    sha256,
    media,
    audio,
    segments: cuts.length,
    reuse: reuse ?? { encoded: cuts.length, reused: 0, total: cuts.length },
    visualGuidance,
    proofs: proofs.map(({ frame }) => ({
      time: frame / settings.fps,
      path: base + '/' + proofFile(frame)
    }))
  }
}

export async function verifyRenderMovie(folder, name, sha256, signal) {
  const movie = captureVideoInput(folder, relativeDraft(name), 'source')
  check((await hashFile(folder, movie, signal)) === sha256, 'Rendered video changed.')
  return movie
}

export async function verifyVideoRender(
  folder,
  verifySettings,
  { signal, onProgress = () => {}, onActivity = workerProgress } = {}
) {
  signal?.throwIfAborted()
  const { name } = verifyInput.parse(verifySettings)
  const { ref: manifestRef, manifest, timeline } = readManifest(folder, name)
  const { settings, frames, proofs } = manifest
  await onProgress({ progress: 0, total: 3, message: 'Checking the timeline and source identity' })
  const alternate = settings.audio === 'alternate' ? timeline.audio : undefined
  check(settings.audio !== 'alternate' || alternate, 'The timeline has no alternate audio.')
  for (const source of timeline.sources ?? [timeline.source]) assertVideoInput(folder, source)
  for (const picture of manifest.pictures) assertVideoInput(folder, picture)
  if (alternate) assertVideoInput(folder, alternate)
  const movie = await verifyRenderMovie(folder, name, manifest.sha256, signal)
  await onProgress({ progress: 1, total: 3, message: 'Decoding the draft and checking timing' })
  const media = await verifyMedia(folder, movie, settings, frames, { signal, onActivity })
  await onProgress({ progress: 2, total: 3, message: 'Checking the review frames' })
  const refs = proofs.map(({ frame }) =>
    localFile(folder, relativeProofs(name) + '/' + proofFile(frame))
  )
  for (const [index, { sha256 }] of proofs.entries()) {
    const ref = refs[index]
    check((await hashFile(folder, ref, signal)) === sha256, 'Render proof changed: ' + ref.path)
  }
  for (const ref of [movie, manifestRef, ...refs]) assertVideoInput(folder, ref)
  check(
    jsonHash(loadVideoTimeline(folder, settings.timeline, settings.revision)) ===
      manifest.timelineFingerprint,
    'The rendered timeline revision changed.'
  )
  for (const source of timeline.sources ?? [timeline.source]) assertVideoInput(folder, source)
  for (const picture of manifest.pictures) assertVideoInput(folder, picture)
  if (alternate) assertVideoInput(folder, alternate)
  await onProgress({ progress: 3, total: 3, message: 'Draft verified' })
  return summary({
    ...manifest,
    media,
    cuts: timeline.segments,
    visualGuidance: timeline.segments.filter(({ visual }) => visual).map(({ id }) => id)
  })
}

export function renderOptions(extra) {
  const token = extra?._meta?.progressToken
  return {
    signal: extra?.signal,
    onProgress:
      token === undefined
        ? undefined
        : (progress) =>
            extra
              .sendNotification({
                method: 'notifications/progress',
                params: { progressToken: token, ...progress }
              })
              .catch(() => {})
  }
}

export function videoRenderTools(tool, store) {
  const projectId = z.string().min(1)
  tool(
    'render_video',
    'Encode H.264/AAC from a saved revision with local FFmpeg and reuse matching segments. Specify a fresh name and canvas, or use inheritFrom to carry settings from an earlier render of the same timeline. Supply only changed layout fields. Use null to clear a field explicitly. Pictures are required for silent duration inserts and replace only video for source ranges. Inspect the draft and proofs, then register with register_artifact.',
    { projectId, ...renderInput.shape },
    ({ projectId, ...settings }, extra) =>
      renderVideo(store.projectFolder(projectId), settings, renderOptions(extra))
  )
  tool(
    'verify_video_render',
    'Verify a local rendered MP4, its media timing, source and timeline identity, and PNG review proof hashes. Watch and listen to the draft to assess edits and privacy.',
    { projectId, ...verifyInput.shape },
    ({ projectId, ...settings }, extra) =>
      verifyVideoRender(store.projectFolder(projectId), settings, renderOptions(extra)),
    true
  )
}
