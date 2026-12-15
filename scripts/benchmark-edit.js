// Explicitly opt in to one paid model run. No project or chat content is used.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { Store } from '../lib/store.js'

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
async function trial(checkout, live) {
  const root = mkdtempSync(join(tmpdir(), 'storybench-edit-'))
  const store = new Store(root)
  const project = await store.create({ name: 'Berry test', template: 'blank' })
  store.close()
  const dir = join(root, project.folder)
  fixture(dir)
  console.log('Fixture', dir)
  if (!live) return
  const before = inputs(dir)
  const verify = shell(dir, 'python3 -V && ffmpeg -version && ffprobe -version')
  if (verify.code !== 0) throw Error(verify.output)
  // The creator task stays fixed. Use the same short editing guidance that
  // the checkout provides for real sidebar workers, if present.
  const { videoEditingHint } = await import(pathToFileURL(resolve(checkout, 'lib/chat-context.js')))
  const prompt =
    (videoEditingHint ? videoEditingHint + '\n' : '') +
    `You are the sole video editor in Storybench project ${project.id}. Work only in this synthetic production. No publishing or delegation. Use the available Storybench tools when helpful. The lab shell provides local fallback commands. All media and transcript prep is complete. No plugins or downloads needed.
Revise Assets/previous.json into ONE 19–21 second landscape rough cut in Drafts/Video from Source/test.mp4 at original 320x180, 25fps, original audio. Preserve the previous edit and sources. Keep exactly five complete takes in this order: hook question, the two containers and controlled condition, corrected tray result (clean take), sealed result, limitation. No outtakes, private information, false claims or extra commentary. Keep the existing handles where appropriate. Source/transcript.json contains word times. Source/audio.wav is the same audio. Calibration tones stand in for spoken lines. Check audio boundaries, avoid clipping or long gaps, verify the exported file and register it. Use a reusable edit plan. No graphics needed. Finish with one sentence on the editorial choice and one on verification.`
  const config = {
    mcpServers: {
      storybench: {
        command: process.execPath,
        args: [resolve(checkout, 'bin/storybench.js'), 'mcp', '--root', root, '--project', project.id],
        env: { STORYBENCH_WORKER: '1' }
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
    tools,
    result: last?.result,
    status: last?.subtype,
    modelUsage: last?.modelUsage,
    usage: last?.usage,
    turns: last?.num_turns,
    score: score(dir, before)
  }
  writeFileSync(join(root, 'report.json'), JSON.stringify(report, null, 2))
  console.log(report)
  if (result.status !== 0 || !report.score.pass) {
    console.error(result.stderr.slice(-500))
    process.exitCode = 1
  }
}
if (process.argv[1] === script) {
  const [mode, checkout = '.'] = process.argv.slice(2)
  if (mode === '--lab') await lab()
  else if (mode === '--score') {
    const report = score(resolve(checkout), process.argv[4] && inputs(resolve(process.argv[4])))
    console.log(report)
    if (!report.pass) process.exitCode = 1
  } else if (mode === '--fixture' || mode === '--live') await trial(checkout, mode === '--live')
  else console.log('Use --fixture for synthetic data or --live [checkout] for one metered Claude trial.')
}
