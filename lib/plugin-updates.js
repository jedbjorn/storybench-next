// Signed plugin releases between app releases. A bundle targets exactly one app
// version and replaces only the bundled plugins/ tree. Production code resolves
// the active bundle through nativePlugin(); a source checkout always uses its own files.
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import pkg from '../package.json' with { type: 'json' }

const app = fileURLToPath(new URL('../', import.meta.url))
export const pluginNames = ['storybench-video', 'storybench-slides']
export const pluginBundle = 'Storybench-plugins.json.gz'
export const pluginManifest = 'Storybench-plugins.json'
export const pluginTag =
  /^plugins-v(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.([1-9]\d{0,5})$/
const required = {
  'storybench-video': ['SKILL.md', 'delegation.md', 'skills/setup/SKILL.md', 'tools/channel.py'],
  'storybench-slides': ['SKILL.md', 'delegation.md', 'skills/setup/SKILL.md', 'tools/deck.py']
}
const segment = /^[A-Za-z0-9_][A-Za-z0-9._ -]{0,127}$/
const stat = (file) => lstatSync(file, { throwIfNoEntry: false })
const digest = (value) => createHash('sha256').update(value).digest('hex')

// The app version a plugin tag targets, and its plugin revision.
export function pluginRelease(tag) {
  const match = pluginTag.exec(tag ?? '')
  return match && { app: match.slice(1, 4).join('.'), revision: Number(match[4]) }
}

export function pluginHome(home = homedir()) {
  return join(home, '.local/share/storybench-next/plugins')
}

function tree(root) {
  const files = {}
  function visit(path) {
    const file = join(root, path)
    const info = stat(file)
    if (!info || !(info.isFile() || info.isDirectory())) throw Error('Unexpected plugin path: ' + path)
    if (info.isFile()) files[path.replaceAll('\\', '/')] = digest(readFileSync(file))
    else for (const child of readdirSync(file).sort()) visit(path ? join(path, child) : child)
  }
  visit('')
  return digest(JSON.stringify(files))
}

// Read the active bundle record. Anything unexpected falls back to the bundled plugins.
export function activePlugins({ home = homedir(), version = pkg.version, source = app } = {}) {
  if (existsSync(join(source, '.git'))) return null
  const base = pluginHome(home)
  try {
    const record = JSON.parse(readFileSync(join(base, 'active.json'), 'utf8'))
    const release = pluginRelease(record.version)
    if (!release || release.app !== version || typeof record.hash !== 'string') return null
    const root = join(base, record.version)
    if (!stat(root)?.isDirectory() || tree(root) !== record.hash) return null
    return { version: record.version, root }
  } catch {
    return null
  }
}

let cached
export function pluginRoot() {
  cached ??= activePlugins() ?? { root: join(app, 'plugins') }
  return cached.root
}
export function pluginVersion() {
  pluginRoot()
  return cached.version ?? null
}
export function resetPluginRoot() {
  cached = undefined
}

// Decode a downloaded bundle into { 'storybench-video/SKILL.md': Buffer, ... }.
export function readBundle(bytes, version) {
  let data
  try {
    data = JSON.parse(gunzipSync(bytes, { maxOutputLength: 64_000_000 }).toString('utf8'))
  } catch {
    throw Error('Could not read the plugin bundle.')
  }
  if (data?.format !== 1 || data.version !== version || typeof data.files !== 'object' || !data.files)
    throw Error('Invalid plugin bundle.')
  const files = new Map()
  for (const [path, body] of Object.entries(data.files)) {
    const parts = path.split('/')
    if (
      parts.length < 2 ||
      !pluginNames.includes(parts[0]) ||
      !parts.every((part) => segment.test(part) && !part.endsWith('.') && !part.endsWith(' ')) ||
      typeof body !== 'string' ||
      files.has(path.toLowerCase())
    )
      throw Error('Invalid plugin bundle path: ' + path.slice(0, 200))
    files.set(path.toLowerCase(), [path, Buffer.from(body, 'base64')])
  }
  for (const name of pluginNames)
    for (const file of required[name])
      if (!files.has((name + '/' + file).toLowerCase()))
        throw Error('Incomplete plugin bundle: ' + name + '/' + file)
  return new Map([...files.values()])
}

// Stage the bundle beside the active one, then switch the record. Keep the
// previous bundle so a session that already read its paths can finish.
export function installPlugins(files, version, { home = homedir() } = {}) {
  const base = pluginHome(home)
  mkdirSync(base, { recursive: true })
  const target = join(base, version)
  const stage = mkdtempSync(join(base, '.stage-'))
  try {
    for (const [path, body] of files) {
      const file = join(stage, ...path.split('/'))
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, body, { flag: 'wx' })
    }
    const hash = tree(stage)
    if (stat(target)) {
      if (tree(target) !== hash) {
        rmSync(target, { recursive: true, force: true })
        renameSync(stage, target)
      }
    } else renameSync(stage, target)
    let previous
    try {
      previous = JSON.parse(readFileSync(join(base, 'active.json'), 'utf8')).version
    } catch {
      previous = null
    }
    const record = join(base, '.active-' + process.pid + '.json')
    writeFileSync(record, JSON.stringify({ version, hash }) + '\n')
    renameSync(record, join(base, 'active.json'))
    for (const entry of readdirSync(base))
      if (pluginTag.test(entry) && entry !== version && entry !== previous)
        rmSync(join(base, entry), { recursive: true, force: true })
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
  resetPluginRoot()
}
