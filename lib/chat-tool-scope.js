import fs from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { windowsEnvValue } from './platform.js'

// Iteration roles that inspect existing evidence or make editorial decisions
// use Storybench's scoped tools. The assembly stage and ordinary assignments
// can still use native file and shell tooling through the normal permission path.
export function administrative(mcp) {
  return ['library', 'project'].includes(mcp?.env?.STORYBENCH_CHAT_MODE)
}

export function evidenceTools({ stage, mcp }) {
  const context = mcp?.env
  return (
    administrative(mcp) ||
    ['research', 'design', 'review'].includes(stage) ||
    !!context?.STORYBENCH_ARC ||
    context?.STORYBENCH_CHAT_PAGE === 'arcs'
  )
}

function configRecord(file) {
  let fd
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)
    const info = fs.fstatSync(fd)
    if (!info.isFile() || info.size > 2 * 1024 * 1024) return
    const buffer = Buffer.alloc(info.size)
    let offset = 0
    while (offset < buffer.length) {
      const read = fs.readSync(fd, buffer, offset, buffer.length - offset, null)
      if (!read) return
      offset += read
    }
    return JSON.parse(buffer.toString('utf8').replace(/^\uFEFF/, ''))
  } catch {
    // Let Claude diagnose missing or invalid settings. Never echo their values.
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

export function claudeToolSettings(cwd, env = process.env) {
  const variable = (key) => (process.platform === 'win32' ? windowsEnvValue(env, key) : env[key])
  const home = variable('HOME') || variable('USERPROFILE') || homedir()
  const config = path.resolve(cwd, variable('CLAUDE_CONFIG_DIR') || path.join(home, '.claude'))
  const plugins = new Set()
  const add = (record) => {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return
    for (const id of Object.keys(record))
      if (/^[\w.-]{1,100}@[\w.-]{1,100}$/.test(id) && !id.endsWith('@builtin')) plugins.add(id)
  }
  add(configRecord(path.join(config, 'plugins', 'installed_plugins.json'))?.plugins)
  add(configRecord(path.join(config, 'settings.json'))?.enabledPlugins)
  for (let folder = cwd; folder; folder = path.dirname(folder)) {
    for (const name of ['settings.json', 'settings.local.json'])
      add(configRecord(path.join(folder, '.claude', name))?.enabledPlugins)
    if (folder === path.dirname(folder) || fs.existsSync(path.join(folder, '.git'))) break
  }
  return {
    disableClaudeAiConnectors: true,
    syncClaudeAiSkills: false,
    syncClaudeAiPlugins: false,
    ...(plugins.size && {
      enabledPlugins: Object.fromEntries([...plugins].sort().map((id) => [id, false]))
    })
  }
}
