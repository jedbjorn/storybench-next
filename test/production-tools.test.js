import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { prepareProduction } from '../lib/production-tools.js'
import { shellFixture } from './test-platform.js'

test(
  'production setup requests the CPU Whisper model and both deep checks outside the project',
  shellFixture,
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'Storybench dependencies '))
    t.after(() => rm(root, { recursive: true, force: true }))
    const video = join(root, 'storybench-video/tools')
    await mkdir(video, { recursive: true })
    const log = join(root, 'commands')
    const env = { PATH: root, LOG: log }
    await assert.rejects(prepareProduction(root, env), /transcribe.py/)
    await writeFile(join(video, 'transcribe.py'), '')
    for (const cli of ['python3', 'uv']) {
      await writeFile(
        join(root, cli),
        `#!/bin/sh
[ "$UV_NO_PROJECT" = 1 ] && [ "$PWD" != "$PATH" ] || exit 1
echo "$0 $*" >> "$LOG"
if [ "$FAIL" = "${cli}" ]; then echo "FAILED ${cli}" ; exit 1; fi
`,
        { mode: 0o700 }
      )
    }
    await prepareProduction(root, env)
    const commands = await readFile(log, 'utf8')
    assert.match(commands, /deck.py check --deep/)
    assert.match(commands, /uv run --python 3.12 --with faster-whisper python -c/)
    assert.match(commands, /WhisperModel\("large-v3-turbo", device="cpu"/)
    assert.match(commands, /channel.py check --deep/)
    await assert.rejects(
      prepareProduction(root, { ...env, FAIL: 'uv' }),
      /Whisper speech model.*FAILED uv/
    )
    await assert.rejects(
      prepareProduction(root, { ...env, FAIL: 'python3' }),
      /Video tools.*FAILED python3/
    )
  }
)
