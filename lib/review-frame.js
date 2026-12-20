import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants, open, realpath, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Store } from './store.js'
import { runtimeEnv } from './platform.js'
import { pdfImage } from './review-pdf.js'

const formats = {
  '.mp4': 'mov',
  '.mov': 'mov',
  '.m4v': 'mov',
  '.webm': 'matroska',
  '.mkv': 'matroska',
  '.png': 'png_pipe',
  '.pdf': 'png_pipe',
  '.webp': 'webp_pipe',
  '.jpg': 'jpeg_pipe',
  '.jpeg': 'jpeg_pipe'
}

function filters(box, preview) {
  if (preview)
    return "scale='min(iw,384)':'min(ih,384)':force_original_aspect_ratio=decrease,format=rgb24"
  const scale = "scale='min(iw,1600)':'min(ih,1600)':force_original_aspect_ratio=decrease,format=rgb24"
  if (box == null) return scale
  // The manifest can be edited outside the app. Never insert arbitrary text into a filter.
  const { x, y, w, h } = box
  if (
    ![x, y, w, h].every(Number.isFinite) ||
    x < 0 ||
    y < 0 ||
    w <= 0 ||
    h <= 0 ||
    x + w > 1.000011 ||
    y + h > 1.000011
  )
    throw new Error('Invalid review box')
  return scale + `,drawbox=x=iw*${x}:y=ih*${y}:w='max(1,iw*${w})':h='max(1,ih*${h})':color=0xFF3423:t=3`
}

// FFmpeg gets one already-open regular file on stdin (seekable for long videos),
// or the selected PDF page as a PNG. No file names, URLs or playlist demuxers.
async function render(file, note, preview = false) {
  const ext = path.extname(file).toLowerCase()
  const format = formats[ext]
  if (!format) throw new Error('Use an MP4, MOV, WebM, PDF, PNG, JPEG or WebP draft.')
  const time = note.time ?? 0
  if (!Number.isFinite(time) || time < 0) throw new Error('Invalid review time')
  const protocol = ext === '.pdf' ? 'pipe' : 'fd'
  const video = format === 'mov' || format === 'matroska'
  if (video && note.fromFileId && note.time == null) throw new Error('No time marked on this note.')
  const args = [
    '-v',
    'error',
    '-nostdin',
    '-max_alloc',
    '268435456',
    '-max_pixels',
    '67108864',
    '-threads',
    '2',
    '-protocol_whitelist',
    protocol,
    '-codec_whitelist',
    'h264,hevc,vp8,vp9,av1,libdav1d,mpeg4,mjpeg,png,webp',
    '-f',
    format,
    ...(format === 'mov' ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []),
    ...(video ? ['-ss', String(time)] : []),
    '-i',
    protocol + ':',
    '-map',
    '0:v:0',
    '-frames:v',
    '1',
    '-filter_threads',
    '2',
    '-vf',
    filters(note.box, preview),
    '-threads',
    '2',
    '-f',
    'image2pipe',
    '-vcodec',
    'png',
    'pipe:1'
  ]
  const page = ext === '.pdf' ? await pdfImage(file, note.slide ?? 1) : null
  const source = page ? null : await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    return await new Promise((resolve, reject) => {
      const process = spawn('ffmpeg', args, {
        env: runtimeEnv(),
        stdio: [source?.fd ?? 'pipe', 'pipe', 'ignore'],
        timeout: 20000,
        killSignal: 'SIGKILL',
        windowsHide: true
      })
      const chunks = []
      let size = 0
      process.on('error', reject)
      process.stdout.on('error', reject)
      process.stdout.on('data', (chunk) => {
        size += chunk.length
        if (size > 10 * 1024 * 1024) process.kill('SIGKILL')
        else chunks.push(chunk)
      })
      if (page) {
        process.stdin.on('error', reject)
        process.stdin.end(page)
      }
      process.on('close', (code) => {
        if (code !== 0 || !chunks.length)
          reject(new Error('Could not decode the selected review frame. Check the draft and timestamp.'))
        else resolve(Buffer.concat(chunks))
      })
    })
  } finally {
    await source?.close()
  }
}

export function sourceThumbnail(file, time) {
  return render(file, { time }, true)
}

export async function captureFrame(store, projectId, draft, note) {
  return draft.path.endsWith('/index.html') && draft.mode === 'slides'
    ? (await import('./deck-frame.js')).deckFrame(store, projectId, draft, note)
    : render(await store.path(projectId, draft.id), note)
}

export function noteFrame(project, noteId, fileId) {
  const note = project.notes.find((n) => n.id === noteId && (!fileId || n.fileId === fileId))
  if (!note) throw new Error('Review note not found')
  const draft = project.files.find((f) => f.id === (note.fromFileId ?? note.fileId))
  if (draft?.kind !== 'draft') throw new Error('Review draft unavailable')
  if (draft.changedAt > note.createdAt) throw new Error('The draft changed on disk after this note.')
  return { draft, note }
}

export async function reviewFrame(root, projectId, noteId, output) {
  const store = new Store(root)
  const { draft, note } = noteFrame(await store.get(projectId), noteId)
  const requested = path.resolve(output ?? path.join(os.tmpdir(), 'storybench-' + randomUUID() + '.png'))
  if (!/\.png$/i.test(requested)) throw new Error('Choose a new .png output file')
  const parent = await realpath(path.dirname(requested))
  const relative = path.relative(store.root, parent)
  if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) {
    throw new Error('Choose an output outside the library')
  }
  const target = path.join(parent, path.basename(requested))
  const png = await captureFrame(store, projectId, draft, note)
  await writeFile(target, png, { flag: 'wx', mode: 0o600 })
  // Keep the requested absolute spelling (macOS /var is an alias for /private/var).
  return requested
}
