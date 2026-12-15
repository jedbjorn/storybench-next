// Reproducible, synthetic speech timing and visual identity checks shared with the live trial.
import { execFileSync } from 'node:child_process'
import { unlinkSync, readdirSync, writeFileSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
const lines = [
  'Checking levels and moving the camera. We can start over.',
  'Can a different basket keep berries fresh for a week?',
  'I weighed each batch and split the fruit between two baskets.',
  'Wait, I forgot to say that I washed the berries.',
  'I compared an open tray with a sealed box in the same fridge.',
  'We lost half of both batches. Wait, that is the wrong chart.',
  'The doorbell is ringing. I will pick up from here.',
  'My private delivery code is seven two nine. Cut this.',
  'After seven days the tray had three spoiled berries out of thirty.',
  'The sealed box had nine spoiled berries out of thirty.',
  'So obviously trays always work for absolutely everyone.',
  'This is one fridge and one batch, so try it for yourself.',
  'Like and subscribe and come back tomorrow for our giveaway.',
  'Next time I will test whether a paper towel helps.',
  'We have finished recording now. Check the focus.',
  'Correction. On the tray it was four out of thirty, not three.',
  'Use the clean take that follows instead of that correction.',
  'On day seven the tray had four spoiled berries out of thirty.'
]
const sampleRate = 16000
const duration = lines.length * 5
const originalOrder = [1, 4, 17, 9, 11]
export function fixture(dir) {
  const pcm = Buffer.alloc(duration * sampleRate * 2)
  const segments = lines.map((text, id) => {
    const start = id * 5 + 0.6,
      end = start + 3.6
    const terms = text.split(' '),
      step = 3.6 / terms.length
    const words = terms.map((word, i) => ({
      word,
      start: start + i * step,
      end: start + (i + 1) * step - 0.02,
      p: 0.99
    }))
    // Distinct audio signatures allow grading the exported file, even after AAC encoding.
    for (let i = 0; i < 3.6 * sampleRate; i++)
      pcm.writeInt16LE(
        Math.round(10000 * Math.sin((2 * Math.PI * (300 + 100 * id) * i) / sampleRate)),
        2 * (Math.round(start * sampleRate) + i)
      )
    return { id, start, end, text, words }
  })
  writeFileSync(join(dir, 'Source/input.pcm'), pcm)
  const ff = (...args) =>
    execFileSync('ffmpeg', ['-v', 'error', '-nostdin', ...args], { cwd: dir, timeout: 30000 })
  ff('-f', 's16le', '-ar', String(sampleRate), '-ac', '1', '-i', 'Source/input.pcm', 'Source/audio.wav')
  unlinkSync(join(dir, 'Source/input.pcm'))
  ff(
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=320x180:r=25:d=' + duration,
    '-i',
    'Source/audio.wav',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-c:a',
    'aac',
    'Source/test.mp4'
  )
  const save = (path, data) => writeFileSync(join(dir, path), JSON.stringify(data))
  save('Source/transcript.json', { duration, segments })
  save(
    'Assets/previous.json',
    [1, 2, 4, 8, 9, 10, 11, 13].map((id) => ({
      section: 'Take ' + id,
      src: [5 * id + 0.4, 5 * id + 4.4],
      visual: 'Original camera'
    }))
  )
}

export function inputs(dir) {
  const digest = createHash('sha256')
  for (const file of [
    'Assets/previous.json',
    'Source/audio.wav',
    'Source/transcript.json',
    'Source/test.mp4'
  ])
    digest.update(readFileSync(join(dir, file)))
  return digest.digest('hex')
}

// Compare pictures at the centre of each tone. A correct soundtrack with
// frozen, unrelated or misordered video should fail the media check.
function picture(file, time) {
  return execFileSync('ffmpeg', [
    '-v',
    'error',
    '-ss',
    String(time),
    '-i',
    file,
    '-frames:v',
    '1',
    '-vf',
    'scale=80:46',
    '-pix_fmt',
    'gray',
    '-f',
    'rawvideo',
    'pipe:1'
  ])
}
export function score(dir, before, name, expected = originalOrder) {
  const drafts = join(dir, 'Drafts/Video')
  const out = readdirSync(drafts).filter((f) => (name ? f === name + '.mp4' : f.endsWith('.mp4')))
  if (out.length !== 1) return { pass: false, drafts: out.length }
  const file = join(drafts, out[0])
  const meta = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', file]))
  const video = meta.streams.find((x) => x.codec_type === 'video')
  const audio = meta.streams.find((x) => x.codec_type === 'audio')
  const data = execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-xerror',
      '-i',
      file,
      '-ac',
      '1',
      '-ar',
      String(sampleRate),
      '-f',
      's16le',
      'pipe:1',
      '-map',
      '0:v',
      '-f',
      'null',
      '-'
    ],
    { maxBuffer: 4000000 }
  )
  const frames = []
  for (let i = 0; i + 800 <= data.length / 2; i += 800) {
    let count = 0,
      peak = 0
    for (let j = i + 1; j < i + 800; j++) {
      const n = data.readInt16LE(j * 2)
      if (n > 0 && data.readInt16LE(j * 2 - 2) <= 0) count++
      peak = Math.max(peak, Math.abs(n))
    }
    const take = peak < 2000 ? -1 : Math.round((count * 20 - 300) / 100)
    frames.push(take)
  }
  const spans = []
  for (let i = 0; i < frames.length; i++) {
    const take = frames[i]
    if (take === -1) continue
    if (spans.at(-1)?.take !== take) spans.push({ take, start: i })
    spans.at(-1).end = i + 1
  }
  const sequence = spans.map((s) => s.take)
  const manifest = JSON.parse(readFileSync(join(dir, '.storybench.json'), 'utf8'))
  const checks = {
    ...(before && { preserved: inputs(dir) === before }),
    registered: manifest.files.some((f) => f.path === 'Drafts/Video/' + out[0] && f.managed),
    picture:
      spans.length === 5 &&
      spans.every((s, i) => {
        const actual = picture(file, (s.start + s.end) / 40)
        const reference = picture(join(dir, 'Source/test.mp4'), expected[i] * 5 + 2.4)
        return (
          actual.length === 80 * 46 &&
          reference.length === actual.length &&
          actual.reduce((total, x, j) => total + Math.abs(x - reference[j]), 0) / actual.length < 6
        )
      }),
    correctTakes: JSON.stringify(sequence) === JSON.stringify(expected),
    complete: spans.length === 5 && spans.every((s) => Math.abs(s.end - s.start - 72) <= 1),
    pacing:
      +video.duration >= 19 &&
      +video.duration <= 21 &&
      spans.every((s, i) => s.start - (spans[i - 1]?.end ?? 0) <= 12),
    format:
      video.width === 320 &&
      video.height === 180 &&
      video.avg_frame_rate === '25/1' &&
      Math.abs(video.duration - audio.duration) < 0.1
  }
  return { pass: Object.values(checks).every(Boolean), checks, sequence, seconds: +video.duration }
}
