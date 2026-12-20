import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { realpathSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { sep } from 'node:path'
import { check } from './storage-files.js'
const exec = promisify(execFile)
const catalogs = {
  codex: async (input) => (await import('./chat-codex.js')).codexModels(input),
  claude: async (input) => (await import('./chat-claude.js')).claudeModels(input),
  opencode: async (input) => (await import('./chat-opencode.js')).openCodeModels(input)
}
const identifier = /^(?!-)[^\s\x00-\x1f\x7f]{1,160}$/u
export const validModel = (value) =>
  typeof value === 'string' && (value === '' || identifier.test(value))
export const validEffort = (value) => validModel(value) && value.length <= 64

// Recheck the actual target of a launcher. Native installers often replace a
// symlink while the desktop workspace remains open.
function fingerprint(file) {
  const target = realpathSync.native(file)
  const { dev, ino, size, mtimeNs } = statSync(target, { bigint: true })
  return createHash('sha256').update([target, dev, ino, size, mtimeNs].join(';')).digest('hex')
}
async function command(input, args, timeout = 10000) {
  const { executable, cwd, env } = input
  const { stdout, stderr } = await exec(executable, args, {
    env,
    cwd,
    timeout,
    maxBuffer: 512000,
    windowsHide: true
  })
  return stdout + '\n' + stderr
}
async function versionOf(input) {
  try {
    // OpenCode 2 prints a v prefix, as in "opencode v2.6.3".
    return (await command(input, ['--version'])).match(/\bv?(\d+\.\d+\.\d+(?:-[\w.-]+)?)/)?.[1]
  } catch {
    return undefined
  }
}
// Only the CLI's own update verb, never a command or package supplied by a
// browser, provider, or production. Unsupported installations remain manual.
async function updateVerb(id, input) {
  // Windows npm clients run their native binary directly. The package shim
  // owns the updater's package-manager settings.
  if (process.platform === 'win32' && input.executable.toLowerCase().split(sep).includes('node_modules'))
    return
  const verb = id === 'opencode' ? 'upgrade' : 'update'
  try {
    const help = await command(input, ['--help'])
    if (!new RegExp('(?:^|\\n)\\s*(?:' + id + '\\s+)?' + verb + '(?:\\s|\\||,)').test(help)) return
    const details = await command(input, [verb, '--help'])
    if (/upgrade|update/i.test(details)) return verb
  } catch {
    return undefined
  }
}
export function clientManager({ home, env, listModels }) {
  const cache = new Map(),
    busy = new Set()
  const input = (file) => ({ cwd: home, env: { ...env, PWD: home }, executable: file })
  async function inspect(client, refresh = false) {
    const { id, executable } = client
    check(!busy.has(id), 'Update in progress. Try again shortly.', 409)
    const stamp = fingerprint(executable)
    const last = cache.get(id)
    if (!refresh && last?.stamp === stamp && Date.now() - last.at < 60000) return last.value
    const options = input(executable)
    const value = (async () => {
      let signInRequired = false,
        error
      const [version, verb, models] = await Promise.all([
        versionOf(options),
        updateVerb(id, options),
        Promise.resolve()
          .then(() =>
            (listModels || catalogs[id])({
              ...options,
              // OpenCode starts a server and can migrate its data on first start.
              signal: AbortSignal.timeout(id === 'opencode' ? 60000 : 20000),
              onSignInRequired() {
                signInRequired = true
              }
            })
          )
          .catch((failure) => {
            // Only an adapter's own user-facing message. Never raw CLI output.
            if (failure?.expose && typeof failure.message === 'string')
              error = failure.message.slice(0, 240)
            return null
          })
      ])
      const entries = Array.isArray(models)
        ? models
            .filter((m) => m?.id && validModel(m.id))
            .map((m) => ({
              id: m.id,
              name: String(m.name || m.id).slice(0, 200),
              default: !!m.default,
              efforts: (Array.isArray(m.efforts) ? m.efforts : []).filter((v) => v && validEffort(v)),
              defaultEffort: validEffort(m.defaultEffort) ? m.defaultEffort : undefined
            }))
        : []
      return {
        id,
        executable,
        stamp,
        version,
        models: entries,
        ...(signInRequired && { signInRequired: true }),
        ...(error && { error }),
        update: version && verb ? verb : undefined
      }
    })()
    cache.set(id, { stamp, value, at: Date.now() })
    return value
  }
  async function update(client, stamp) {
    const { id, executable } = client
    const cached = cache.get(id)
    check(
      cached && cached.stamp === stamp && Date.now() - cached.at < 300000,
      'Refresh the CLI details before updating.',
      409
    )
    const current = await cached.value
    check(
      current.update &&
        current.executable === executable &&
        fingerprint(executable) === stamp &&
        !busy.has(id),
      'CLI changed. Refresh its details first.',
      409
    )
    busy.add(id)
    try {
      await command(input(executable), [current.update], 180000)
    } catch {
      throw Error(
        'The CLI updater did not finish. Check your installation or update through its package manager, then refresh.'
      )
    } finally {
      busy.delete(id)
      cache.delete(id)
    }
    return { previous: current.version, version: await versionOf(input(executable)) }
  }
  return { inspect, update, busy }
}
