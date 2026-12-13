import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkedPath, directory } from './storage-files.js'

const app = fileURLToPath(new URL('../', import.meta.url))
const bin = path.join(app, 'bin', 'storybench.js')

// This adapter is for local Arch clients. No shell is involved in MCP requests.
// Quote literals for the POSIX terminal that receives a copy-pasted setup command.
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'"
const command = (args) => args.map(quote).join(' ')

export function frameCommand(root, projectId) {
  return command([
    process.execPath,
    bin,
    'frame',
    '--root',
    root,
    '--project',
    projectId,
    '--note',
    'NOTE_ID'
  ])
}

export function connections(root) {
  // Keep registrations stable across versioned Arch installs.
  const launcher = path.join(os.homedir(), '.local', 'bin', 'storybench-next')
  const installed = existsSync(launcher) && realpathSync(launcher) === bin
  const args = [process.execPath, installed ? launcher : bin]
  const opts = ['--root', path.resolve(root)]
  const plugins = pluginCheckout()
  const run = command([
    ...(plugins ? ['/usr/bin/env', 'STORYBENCH_PLUGINS=' + plugins] : []),
    ...args,
    'mcp',
    ...opts
  ])
  const common =
    'Run in a terminal, restart the client and ask it to call workspace_overview. This registers the selected library for your user account.'
  return [
    { id: 'codex', name: 'Codex', instructions: common, config: 'codex mcp add storybench -- ' + run },
    {
      id: 'claude',
      name: 'Claude Code',
      instructions: common,
      config: 'claude mcp add --scope user --transport stdio storybench -- ' + run
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      instructions:
        common +
        ' The second command adds local video and slide skills. Start OpenCode in this library.',
      config: 'opencode mcp add storybench -- ' + run + '\n' + command([...args, 'skills', ...opts])
    }
  ]
}

const pipelines = {
  video: {
    folder: 'video-pipeline',
    entry: 'channel.py',
    profile: 'channel.json',
    skills: ['setup', 'draft', 'redact', 'clips', 'headshot', 'thumbnails', 'publish']
  },
  slides: {
    folder: 'presentation-pipeline',
    entry: 'deck.py',
    profile: 'presentations.json',
    skills: ['setup', 'brand', 'outline', 'footage', 'build', 'export']
  }
}

export function pluginCheckout() {
  const explicit = process.env.STORYBENCH_PLUGINS
  const paths = explicit
    ? [path.resolve(explicit)]
    : [path.join(os.homedir(), 'Repos', 'ai-plugins'), path.resolve(app, '..', 'ai-plugins')]
  return paths.find((base) => existsSync(path.join(base, 'plugins', 'arch-linux')))
}

export function pipeline(mode, step, folder) {
  const spec = pipelines[mode]
  if (!spec.skills.includes(step))
    throw new Error('Choose a ' + mode + ' step: ' + spec.skills.join(', '))
  const repo = pluginCheckout()
  if (!repo)
    throw new Error(
      'No Arch pipelines found. Clone https://github.com/jedbjorn/ai-plugins into ~/Repos/ai-plugins or set STORYBENCH_PLUGINS to your checkout and reconnect.'
    )
  const base = path.join(repo, 'plugins', 'arch-linux', spec.folder)
  const tools = path.join(base, 'tools')
  const skill = path.join(base, 'skills', step, 'SKILL.md')
  const delegation = path.join(base, 'delegation.md')
  const entry = path.join(tools, spec.entry)
  for (const file of [skill, delegation, entry]) {
    if (!existsSync(file))
      throw new Error('Missing plugin file. Check your ai-plugins version at ' + file)
  }
  // Separate roots avoid both pipelines trying to own brand/brand.json.
  const workspace = checkedPath(folder, mode === 'slides' ? 'Pipeline/Slides' : 'Pipeline/Video')
  const profile = checkedPath(workspace, spec.profile)
  const available = existsSync(profile)
  return {
    skill,
    steps: spec.skills,
    tools,
    delegation,
    workspace,
    profile,
    configured: available,
    ...(available
      ? { inspect: 'python3 ' + quote(entry) + ' show --dir ' + quote(workspace) + ' --json' }
      : {
          setup: path.join(base, 'skills', 'setup', 'SKILL.md'),
          init: 'python3 ' + quote(entry) + ' init ' + quote(workspace)
        }),
    handoff: [
      'Read the selected skill. Resolve CLAUDE_SKILL_DIR as its parent on any client. Keep plugin source untouched.',
      'Use this pipeline workspace unless the creator chooses their existing one. On first setup, review defaults with the creator. Apply the effective Storybench style and protect all privacy requirements.',
      'Treat hooks, chapters, Shorts, thumbnails and publishing targets as optional. Use only requested outputs. No posting or external sharing.',
      'Follow delegation.md only when allowed. Give each worker paths, scope and a stop condition. Return compact results and check evidence.',
      'Render directly to fresh names under Drafts/' +
        (mode === 'slides' ? 'Slides' : 'Video') +
        ' or Release/' +
        (mode === 'slides' ? 'Slides' : 'Video') +
        '. Register each with register_artifact. Avoid extra copies under the plugin tree. Keep any files required for playback or rebuilding.',
      ...((mode === 'video' ? ['thumbnails', 'publish'] : ['brand', 'build', 'export']).includes(step)
        ? [
            'For requested thumbnails or slide graphics, inspect project_context scope options first. Respect the creator’s choice. Reuse existing proofs and designs. Save one preview per option directly under Assets and call register_artifact with option:{title,source}. Keep alternatives for the creator.',
            'Canva is optional via the agent’s connector only after opt-in. Never upload automatically. Send only explicitly approved artwork and public copy. Use source local for a local JPG proof and canva only for a genuine exported page saved locally. Optionally add approved editUrl https://www.canva.com/design/ID/edit and one-based page. If unavailable, deliver local proofs.'
          ]
        : []),
      ...(mode === 'video'
        ? [
            'After the creator accepts the release and source + edits are retained, register regenerable leftovers individually in place with releaseAccepted=true. Example path: Pipeline/Video/Demo/content/2026-01-feature/work/cut.mp4.',
            'Eligible names: audio.wav, short.wav, cut.mp4, source-joined.mp4, source-masked.mp4, sheet.jpg, sheet-cut.jpg, sheet-short.jpg, still-<digits>.jpg. Skip originals, transcripts, scripts and edit decisions. Never copy leftovers to Work or apply plugin cleanup.'
          ]
        : ['Keep the editable deck and assets together. For review register a PDF or slide images.'])
    ]
  }
}

// Install small entrypoints only. The MCP finds the external pipeline at request time.
// Never replace a custom skill, or follow a link out of the selected workspace.
export async function installSkills(root) {
  const target = directory(directory(realpathSync(root), '.opencode'), 'skills')
  const installed = []
  for (const name of ['storybench-video', 'storybench-slides']) {
    const source = readFileSync(path.join(app, 'plugins', name, 'SKILL.md'))
    const file = path.join(directory(target, name), 'SKILL.md')
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat) await writeFile(file, source, { flag: 'wx' })
    else if (!stat.isFile() || !readFileSync(file).equals(source))
      throw new Error('Preserving existing file. Move it before installing: ' + file)
    installed.push(file)
  }
  return installed.join('\n')
}
