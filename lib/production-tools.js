import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { runtimeEnv } from './platform.js'

const exec = promisify(execFile)
const windows = process.platform === 'win32'
const brewPrefixes =
  process.arch === 'x64' ? ['/usr/local', '/opt/homebrew'] : ['/opt/homebrew', '/usr/local']
export const macPath = brewPrefixes
  .flatMap((prefix) => [prefix + '/opt/python@3.14/libexec/bin', prefix + '/bin'])
  .join(':')
export const whisperArgs = ['run', '--python', '3.12', '--with', 'faster-whisper']
const loadModel = `from faster_whisper import WhisperModel
def load(offline):
    return WhisperModel("large-v3-turbo", device="cpu", compute_type="int8", local_files_only=offline)
try:
    model = load(True)
except (OSError, ValueError, RuntimeError):
    model = load(False)
`

// Run outside the checkout and production. uv and the pipeline checks otherwise
// search parent directories for Python projects and channel profiles.
export async function prepareProduction(
  tools = fileURLToPath(new URL('../plugins', import.meta.url)),
  env = runtimeEnv(),
  progress = () => {}
) {
  const cwd = await mkdtemp(join(tmpdir(), 'storybench-tools-'))
  const video = join(tools, 'storybench-video', 'tools')
  const slides = join(tools, 'storybench-slides', 'tools')
  const python = windows ? 'python' : 'python3'
  const repair = windows
    ? 'Run the Windows installer with production tools selected.'
    : 'Run ./install.sh --deps --plugins from the Storybench source.'
  async function run(label, program, args) {
    progress(label)
    try {
      await exec(program, args, {
        cwd,
        env: { ...env, PWD: cwd, UV_NO_PROJECT: '1' },
        windowsHide: true,
        timeout: 1800000
      })
    } catch (error) {
      const problem = error.stdout
        ?.split(/\r?\n/)
        .filter((line) => /^(MISSING|FAILED|OLD)/.test(line))
        .join(' ')
      throw Error(
        label +
          ' failed. ' +
          (problem || error.stderr?.trim().split(/\r?\n/).at(-1)?.slice(0, 300) || error.code) +
          ' ' +
          repair
      )
    }
  }
  try {
    if (!existsSync(join(video, 'transcribe.py')))
      throw Error('Missing transcribe.py. Check the video pipeline source.')
    await run('Video tools', python, ['-B', join(video, 'channel.py'), 'check'])
    await run('Slide rendering', python, ['-B', join(slides, 'deck.py'), 'check', '--deep'])
    await run('Whisper speech model (large-v3-turbo, about 1.6 GB on first download)', 'uv', [
      ...whisperArgs,
      'python',
      '-c',
      loadModel
    ])
    await run('Screen text and speech recognition', python, [
      '-B',
      join(video, 'channel.py'),
      'check',
      '--deep'
    ])
  } finally {
    await rm(cwd, { force: true, recursive: true })
  }
}

if (import.meta.main) {
  try {
    await prepareProduction(process.argv[2], runtimeEnv(), console.log)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
