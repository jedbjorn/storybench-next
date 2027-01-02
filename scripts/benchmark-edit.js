// Explicitly opt in to one paid model run. No project or chat content is used.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import {
  fixtureEnv,
  frozenBenchmark,
  mcpArguments,
  nativeBinary,
  nativeIdentity,
  repo,
  scratch,
  withMcp,
  withServer
} from './benchmark-runtime.mjs'

const script = fileURLToPath(import.meta.url)
import { fixture, inputs, score } from '../test/video-fixture.js'
export { fixture, inputs, score }
// Same isolated shell in both arms. No host home, inherited secrets or network.
function shell(dir, command) {
  const r = spawnSync(
    'bwrap',
    [
      '--unshare-all',
      '--die-with-parent',
      '--new-session',
      '--clearenv',
      '--setenv',
      'PATH',
      '/usr/bin',
      '--ro-bind',
      '/usr',
      '/usr',
      '--symlink',
      'usr/lib',
      '/lib',
      '--symlink',
      'usr/lib',
      '/lib64',
      '--symlink',
      'usr/bin',
      '/bin',
      '--proc',
      '/proc',
      '--dev',
      '/dev',
      '--tmpfs',
      '/tmp',
      '--bind',
      dir,
      '/production',
      '--chdir',
      '/production',
      '/bin/bash',
      '-c',
      command
    ],
    { encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024 }
  )
  return { code: r.status, output: ((r.error?.message || '') + r.stdout + r.stderr).slice(-6000) }
}
async function lab() {
  const server = new McpServer({ name: 'lab', version: '1' })
  server.registerTool(
    'shell',
    {
      description:
        'Run bash with Python 3, ffmpeg and ffprobe in this temporary production. Use relative paths. No network.',
      inputSchema: { command: z.string() }
    },
    ({ command }) => ({
      content: [{ type: 'text', text: JSON.stringify(shell(process.argv[3], command)) }]
    })
  )
  await server.connect(new StdioServerTransport())
}
async function offline(binary, root, project, dir, env) {
  const before = inputs(dir)
  const name = 'berry-rough-cut'
  const ranges = [1, 4, 17, 9, 11].map((take) => [5 * take + 0.4, 5 * take + 4.4])
  const cut = await withMcp(binary, root, project.id, env, (call) =>
    call('video_rough_cut', {
      name,
      ranges,
      source: 'Source/test.mp4',
      transcript: 'Source/transcript.json',
      width: 320,
      height: 180,
      fps: 25
    })
  )
  assert.equal(cut.rendered, true, JSON.stringify(cut.validation))
  assert.equal(cut.registered, true)
  assert.equal(cut.decoded, true)
  assert.equal(cut.timeline, name)
  assert.equal(cut.revision, 1)
  const quality = score(dir, before, name)
  console.log(JSON.stringify({ ...nativeIdentity(binary), cut, score: quality }, null, 2))
  assert(quality.pass, 'Native edit failed the synthetic media score')
}

async function trial(mode, checkout) {
  const binary = nativeBinary(checkout)
  const trial = scratch('benchmark-edit')
  const root = join(trial, 'Library')
  const env = fixtureEnv(join(trial, 'Home'), true)
  let retain = false
  try {
    const project = await withServer(binary, root, env, (_url, post) =>
      post('create', { name: 'Berry test', template: 'blank' })
    )
    const dir = join(root, project.folder)
    fixture(dir)
    if (mode === '--offline') return await offline(binary, root, project, dir, env)
    console.log(JSON.stringify(nativeIdentity(binary)))
    console.log('Fixture', dir)
    retain = true
    if (mode === '--live') liveTrial(binary, root, project, dir, env)
  } finally {
    if (!retain) rmSync(trial, { recursive: true, force: true, maxRetries: 5 })
  }
}

function liveTrial(binary, root, project, dir, env) {
  const before = inputs(dir)
  const verify = shell(dir, 'python3 -V && ffmpeg -version && ffprobe -version')
  if (verify.code !== 0) throw Error(verify.output)
  // Pin the guidance as part of the task so prompt edits do not affect comparisons.
  const guidance =
    'For straightforward cuts of privacy-safe footage, use video_transcript (optional plan path for prior ranges) then video_rough_cut with ordered ranges. This saves an editable timeline, checks every boundary, decodes and registers the export, and reports levels and pauses. Use that evidence directly. Run additional checks for flagged issues, visual quality, privacy or missing evidence. Use video_timeline and render_video for advanced edits. Never skip requested creative work.'
  const prompt =
    guidance +
    '\n' +
    `You are the sole video editor in Storybench project ${project.id}. Work only in this synthetic production. No publishing or delegation. Use the available Storybench tools when helpful. The lab shell provides local fallback commands. All media and transcript prep is complete. No plugins or downloads needed.
Revise Assets/previous.json into ONE 19–21 second landscape rough cut in Drafts/Video from Source/test.mp4 at original 320x180, 25fps, original audio. Preserve the previous edit and sources. Keep exactly five complete takes in this order: hook question, the two containers and controlled condition, corrected tray result (clean take), sealed result, limitation. No outtakes, private information, false claims or extra commentary. Keep the existing handles where appropriate. Source/transcript.json contains word times. Source/audio.wav is the same audio. Calibration tones stand in for spoken lines. Check audio boundaries, avoid clipping or long gaps, verify the exported file and register it. Use a reusable edit plan. No graphics needed. Finish with one sentence on the editorial choice and one on verification.`
  const config = {
    mcpServers: {
      storybench: {
        command: binary,
        args: mcpArguments(root, project.id),
        env: { ...env, STORYBENCH_WORKER: '1' }
      },
      lab: { command: process.execPath, args: [script, '--lab', dir] }
    }
  }
  const result = spawnSync(
    'claude',
    [
      '-p',
      '--restricted',
      '--strict-mcp-config',
      '--mcp-config',
      JSON.stringify(config),
      '--tools',
      '',
      '--allowedTools',
      'mcp__lab__shell,mcp__storybench',
      '--permission-mode',
      'dontAsk',
      '--no-session-persistence',
      '--model',
      'opus',
      '--effort',
      'medium',
      '--max-budget-usd',
      '2',
      '--max-turns',
      '16',
      '--output-format',
      'stream-json',
      '--verbose'
    ],
    { cwd: dir, input: prompt, encoding: 'utf8', timeout: 240000, maxBuffer: 10_000_000 }
  )
  if (result.error) throw result.error
  const events = result.stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((s) => JSON.parse(s))
  const last = events.at(-1)
  const tools = events
    .flatMap((e) => e.message?.content || [])
    .filter((x) => x.type === 'tool_use')
    .map((x) => x.name)
  const report = {
    ...nativeIdentity(binary),
    tools,
    result: last?.result,
    status: last?.subtype,
    modelUsage: last?.modelUsage,
    usage: last?.usage,
    turns: last?.num_turns,
    score: score(dir, before)
  }
  const reportPath = join(root, 'report.json')
  writeFileSync(reportPath, JSON.stringify(report, null, 2))
  console.log('Report', reportPath)
  console.log(report)
  if (result.status !== 0 || !report.score.pass) {
    console.error(result.stderr.slice(-500))
    process.exitCode = 1
  }
}
if (import.meta.main) {
  const [mode, checkout = repo] = process.argv.slice(2)
  if (mode === '--lab') await lab()
  else if (mode === '--score') {
    const report = score(resolve(checkout), process.argv[4] && inputs(resolve(process.argv[4])))
    console.log(report)
    if (!report.pass) process.exitCode = 1
  } else if (mode === '--legacy') {
    const [option, ...args] = process.argv.slice(3)
    const paths = args.map((path) => resolve(path))
    if (option === '--live' && paths[0] === repo) paths[0] = '.'
    if (option === '--live' && paths[0] && paths[0] !== '.')
      console.error('Historical backend ' + paths[0])
    await frozenBenchmark('benchmark-edit.js', [option ?? '--fixture', ...paths])
  } else if (mode === '--live' && !existsSync(join(checkout, 'Cargo.toml'))) {
    console.error('Historical backend ' + resolve(checkout))
    await frozenBenchmark('benchmark-edit.js', [mode, resolve(checkout)])
  } else if (['--fixture', '--offline', '--live'].includes(mode)) {
    await trial(mode, mode === '--live' ? resolve(checkout) : repo)
  } else
    console.log(
      'Use --fixture, --offline, --score PRODUCTION [CLEAN], or --live [checkout]. Prefix a historical trial with --legacy.'
    )
}
