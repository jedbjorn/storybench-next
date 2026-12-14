import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { join, basename, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { homedir } from 'node:os'
import { z } from 'zod'
import { pluginDirectory, pluginName } from './agents.js'
import { prepareProduction } from './production-tools.js'
import { check, directory, writeJSON } from './storage-files.js'

const exec = promisify(execFile)
const app = fileURLToPath(new URL('../', import.meta.url))
const market = 'storybench-local'
const names = ['video-pipeline', 'presentation-pipeline']
const skills = ['storybench-video', 'storybench-slides']
const revision =
  process.platform === 'win32'
    ? '0ca6dd6a9638a651dd613057dc8dea4a265e60bb'
    : '6231acae566ab782a92ac4f11677bcece53772ca'
const schema = z.strictObject({
  action: z.enum(['status', 'install', 'remove']),
  providers: z
    .array(z.enum(['codex', 'claude', 'opencode']))
    .max(3)
    .optional(),
  download: z.boolean().optional()
})
const stat = (file) => lstatSync(file, { throwIfNoEntry: false })
const digest = (value) => createHash('sha256').update(value).digest('hex')
const fileHash = (file) => (stat(file)?.isFile() ? digest(readFileSync(file)) : null)
function read(file) {
  if (!stat(file)) return null
  check(stat(file).isFile(), 'Preserving an unexpected file at ' + file)
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    throw Error('Could not read the installation record at ' + file)
  }
}

function sourcePath({ home, env, base }) {
  const paths = env.STORYBENCH_PLUGINS
    ? [resolve(env.STORYBENCH_PLUGINS)]
    : [
        ...(process.platform === 'darwin' ? [join(base, 'ai-plugins')] : []),
        join(home, 'Repos', 'ai-plugins'),
        ...(home === homedir() ? [resolve(app, '../ai-plugins')] : [])
      ]
  return (
    paths.find((path) =>
      ['channel.py', 'deck.py'].every((tool, i) =>
        existsSync(join(pluginDirectory(path), pluginName(names[i]), 'tools', tool))
      )
    ) || null
  )
}

async function provision(ctx, download) {
  const { home, env } = ctx
  if (ctx.source) return
  check(!env.STORYBENCH_PLUGINS, 'Check the configured STORYBENCH_PLUGINS directory and restart.')
  const checkout = join(home, 'Repos', 'ai-plugins')
  if (!stat(checkout)) {
    check(download, 'Allow the ai-plugins download or provide a trusted checkout in ~/Repos/ai-plugins.')
    const temp = mkdtempSync(join(directory(home, 'Repos'), '.storybench-'))
    const git = async (args) =>
      exec('git', args, {
        cwd: temp,
        env: { ...env, GIT_TERMINAL_PROMPT: '0' },
        timeout: 120000,
        windowsHide: true
      })
    try {
      await git(['clone', '--quiet', '--no-checkout', 'https://github.com/jedbjorn/ai-plugins.git', '.'])
      await git(['checkout', '--detach', revision])
      check(!stat(checkout), 'The destination already exists.')
      renameSync(temp, checkout)
    } catch {
      throw Error(
        'Could not fetch the pinned ai-plugins release. Check Git and internet access or provide ~/Repos/ai-plugins.'
      )
    } finally {
      rmSync(temp, { force: true, recursive: true })
    }
  }
  if (process.platform === 'darwin') {
    const target = join(ctx.base, 'ai-plugins')
    check(
      !stat(join(target, 'plugins', 'macos')),
      'Preserving an incomplete Mac plugin copy. Repair it before continuing.'
    )
    await exec(process.execPath, [join(app, 'scripts/prepare-macos-plugins.js'), checkout, target], {
      cwd: home,
      env,
      timeout: 30000
    })
  }
  ctx.source = sourcePath(ctx)
  check(ctx.source, 'The existing ~/Repos/ai-plugins checkout is incomplete. It was left unchanged.')
}

// A local, skills-only catalog. Copy the pipeline resources, never a source
// checkout's connector declarations, install hooks, account files or symlinks.
const resources = [
  'tools',
  'skills',
  'templates',
  'agents',
  'engine',
  'delegation.md',
  'runtime.md',
  'LICENSE',
  'README.md'
]
function inventory(root, source = false) {
  const files = Object.create(null)
  function visit(path) {
    const file = join(root, path)
    const info = stat(file)
    check(info && (info.isFile() || info.isDirectory()), 'Preserving an unexpected plugin path: ' + file)
    if (info.isFile()) files[path] = fileHash(file)
    else
      for (const child of readdirSync(file).sort()) {
        if (['__pycache__', '.DS_Store'].includes(child)) continue
        if (
          source &&
          ((!path && !resources.includes(child)) || child.startsWith('.') || child.endsWith('.pyc'))
        )
          continue
        // Claude leaves a millisecond expiry timestamp in its cache on uninstall.
        if (!path && child === '.orphaned_at') {
          const marker = join(file, child)
          if (
            stat(marker)?.isFile() &&
            stat(marker).size === 13 &&
            /^\d{13}$/.test(readFileSync(marker, 'utf8'))
          )
            continue
        }
        visit(join(path, child))
      }
  }
  visit('')
  return files
}
const treeHash = (root) => digest(JSON.stringify(inventory(root)))
const versionLabel = (index, version) => (index ? 'Slides ' : 'Video ') + version
const guide = (name) => join(app, 'plugins', skills[names.indexOf(name)], 'SKILL.md')
function sourceVersion(ctx, name) {
  if (!ctx.source) return
  const root = join(pluginDirectory(ctx.source), pluginName(name))
  const version = read(join(root, '.claude-plugin/plugin.json'))?.version
  // Prepared Mac trees intentionally omit upstream marketplace manifests.
  const base = /^\d+\.\d+\.\d+$/.test(version) ? version : '1.0.0'
  return (
    base + '-sb.' + digest(JSON.stringify(inventory(root, true)) + fileHash(guide(name))).slice(0, 12)
  )
}
function ensureCatalog({ source, versions }, catalog) {
  const base = dirname(catalog)
  const marker = catalog + '.sha256'
  const previous = stat(catalog)
  if (stat(catalog)) {
    check(
      stat(marker)?.isFile() && treeHash(catalog) === readFileSync(marker, 'utf8'),
      'Preserving a modified marketplace. Check ' + catalog
    )
    if (
      names.every(
        (name) => read(join(catalog, name, '.claude-plugin/plugin.json'))?.version === versions[name]
      )
    )
      return
  }
  directory(dirname(base), basename(base))
  const stage = mkdtempSync(join(base, '.catalog-'))
  const backup = stage + '-previous'
  try {
    for (const name of names) {
      const src = join(pluginDirectory(source), pluginName(name))
      const out = join(stage, name)
      mkdirSync(out)
      for (const path of resources) {
        const origin = join(src, path)
        if (!stat(origin)) continue
        cpSync(origin, join(out, path), {
          recursive: true,
          filter: (file) => {
            if (
              basename(file).startsWith('.') ||
              basename(file) === '__pycache__' ||
              file.endsWith('.pyc')
            )
              return false
            const info = stat(file)
            check(info.isDirectory() || info.isFile(), 'Unsupported pipeline resource at ' + file)
            return true
          }
        })
      }
      check(
        existsSync(join(out, 'skills/setup/SKILL.md')) && existsSync(join(out, 'delegation.md')),
        'Missing resources in ' + src
      )
      cpSync(guide(name), join(out, 'skills', skills[names.indexOf(name)], 'SKILL.md'), {
        errorOnExist: true,
        force: false
      })
      const description =
        name === 'video-pipeline'
          ? 'Edit, redact and package videos.'
          : 'Build and review offline slide decks.'
      const info = { name, description, version: versions[name], license: 'Apache-2.0' }
      writeJSON(join(directory(out, '.claude-plugin'), 'plugin.json'), info)
      writeJSON(join(directory(out, '.codex-plugin'), 'plugin.json'), { ...info, skills: './skills/' })
    }
    writeJSON(join(directory(stage, '.claude-plugin'), 'marketplace.json'), {
      name: market,
      owner: { name: 'Storybench' },
      plugins: names.map((name) => ({ name, source: './' + name }))
    })
    writeJSON(join(directory(directory(stage, '.agents'), 'plugins'), 'marketplace.json'), {
      name: market,
      plugins: names.map((name) => ({
        name,
        source: { source: 'local', path: './' + name },
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
        category: 'Productivity'
      }))
    })
    const hash = treeHash(stage)
    if (previous) renameSync(catalog, backup)
    try {
      check(!stat(catalog), 'Marketplace appeared during setup.')
      renameSync(stage, catalog)
      writeFileSync(stage + '.sha256', hash, { flag: 'wx' })
      renameSync(stage + '.sha256', marker)
    } catch (error) {
      if (previous && !stat(catalog)) renameSync(backup, catalog)
      throw error
    }
    if (previous) rmSync(backup, { recursive: true })
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

function record(ctx, id, scope) {
  const file = join(ctx.base, id + '-' + digest(scope) + '.json')
  const state = read(file) || { owned: {} }
  const save = () => writeJSON(file, state)
  return { state, save }
}

function openCode(ctx, action) {
  const { state, save } = record(ctx, 'opencode', ctx.root)
  const versions = []
  let count = 0,
    updateAvailable = false,
    custom = false
  for (const name of skills) {
    let target = ctx.root
    for (const part of ['.opencode', 'skills', name]) {
      target = action === 'install' ? directory(target, part) : join(target, part)
      check(
        !stat(target) || stat(target).isDirectory(),
        'Preserving an unexpected skill directory at ' + target
      )
    }
    const file = join(target, 'SKILL.md')
    const source = join(app, 'plugins', name, 'SKILL.md')
    if (
      state.owned[name] &&
      fileHash(file) === state.owned[name] &&
      state.owned[name] !== fileHash(source)
    ) {
      updateAvailable = true
      if (action === 'install') unlinkSync(file)
    }
    if (action === 'install' && !stat(file)) {
      writeFileSync(file, readFileSync(source), { flag: 'wx' })
      state.owned[name] = fileHash(file)
      save()
    }
    if (action === 'remove' && state.owned[name]) {
      if (fileHash(file) === state.owned[name]) unlinkSync(file)
      delete state.owned[name]
      save()
    }
    if (stat(file)) {
      const hash = fileHash(file)
      if (!hash || hash !== (state.owned[name] || fileHash(source))) {
        custom = true
        continue
      }
      count++
      versions.push(versionLabel(skills.indexOf(name), hash.slice(0, 10)))
    }
  }
  return {
    installed: count === 2,
    versions: versions.join(' · '),
    updateAvailable,
    managed: skills.some((name) => !!state.owned[name]),
    detail: custom
      ? 'Existing custom skills were preserved.'
      : count === 2
        ? 'Both skills are available in this library.'
        : 'Library skills are not both installed.'
  }
}

async function native(ctx, client, action) {
  const { env, home } = ctx
  const catalog = join(ctx.base, 'marketplace', client.id)
  const codex = client.id === 'codex'
  const profile = codex
    ? env.CODEX_HOME || join(home, '.codex')
    : env.CLAUDE_CONFIG_DIR || join(home, '.claude')
  const { state, save } = record(ctx, client.id, profile)
  const run = async (...args) => {
    try {
      const { stdout } = await exec(client.executable, ['plugin', ...args], {
        env,
        cwd: home,
        timeout: 20000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true
      })
      return stdout
    } catch {
      throw Error(
        'Could not run ' +
          client.id +
          ' plugin ' +
          args.slice(0, args[0] === 'marketplace' ? 2 : 1).join(' ') +
          '. Check the CLI in Terminal.'
      )
    }
  }
  const json = async (...args) => {
    const output = await run(...args, '--json')
    try {
      return JSON.parse(output)
    } catch {
      throw Error('Could not read ' + client.name + ' plugin status. Check the installed CLI version.')
    }
  }
  // An unfiltered Codex list also waits on its online catalog. Inspect each
  // registered marketplace locally so offline setup still sees custom plugins.
  const markets = codex ? (await json('marketplace', 'list')).marketplaces : null
  const list = async () => {
    const rows = []
    if (codex) {
      for (const { name } of markets) {
        const { installed } = await json('list', '--marketplace', name)
        rows.push(...installed)
      }
    } else rows.push(...(await json('list')))
    return rows.map((item) => ({
      key: codex ? item.pluginId : item.id,
      enabled: item.enabled,
      scope: item.scope,
      version: item.version
    }))
  }
  const rows = await list()
  const key = (name) => name + '@' + market
  const matches = (row, name) =>
    row.key.startsWith(name + '@') || row.key.startsWith(pluginName(name) + '@')
  const external = (name) => rows.some((r) => matches(r, name) && r.key !== key(name))
  const ours = (name) => rows.find((r) => r.key === key(name))
  const enabled = (name) => rows.some((r) => matches(r, name) && r.enabled)
  const cache = (name, version) => {
    check(/^\d+\.\d+\.\d+-sb\.[a-f0-9]{12}$/.test(version), 'Unknown managed plugin version.')
    return join(profile, 'plugins', 'cache', market, name, version)
  }
  const changed = new Set(),
    missing = new Set()
  for (const name of names) {
    const saved = state.owned[name]
    if (!saved) continue
    const target = cache(name, saved.version)
    const files = stat(target) ? inventory(target) : {}
    if (
      Object.keys(files).some((path) => files[path] !== saved.files[path]) ||
      (ours(name) && ours(name).version !== saved.version)
    )
      changed.add(name)
    else if (Object.keys(files).length !== Object.keys(saved.files).length) missing.add(name)
  }
  const managed = !!state.market
  if (action === 'status') {
    const installed = names.every(enabled)
    const versions = names
      .map((name, i) => {
        const row = ours(name) || rows.find((r) => matches(r, name))
        return row?.version && versionLabel(i, row.version)
      })
      .filter(Boolean)
      .join(' · ')
    const updateAvailable = names.some(
      (name) =>
        state.owned[name] &&
        ours(name) &&
        ctx.versions[name] &&
        ctx.versions[name] !== state.owned[name].version
    )
    return {
      installed: installed && !changed.size && !missing.size,
      versions,
      updateAvailable,
      managed,
      detail: changed.size
        ? 'Plugin files changed. Local edits will be preserved.'
        : missing.size
          ? 'Reinstall to restore missing managed files.'
          : installed
            ? managed
              ? 'Both plugins are enabled.'
              : 'Using existing plugins.'
            : names.some((name) => external(name) || ours(name))
              ? 'Existing plugins are preserved. Check disabled plugins in your CLI.'
              : 'Video and slide plugins are available to install.'
    }
  }
  if (action === 'remove' && !managed) return
  check(
    !changed.size,
    'Preserving locally edited plugins. Check ' + [...changed].map(key).join(', ') + '.'
  )
  const eligible = (name) =>
    !external(name) &&
    (!ours(name) ||
      (state.owned[name] &&
        ours(name).enabled &&
        ours(name).version === state.owned[name].version &&
        (codex || ours(name).scope === 'user')))
  if (action === 'install' && !names.some(eligible)) return
  const entry = (markets ?? (await json('marketplace', 'list'))).find((row) => row.name === market)
  // Claude retains the local directory in its cache after removing the user
  // declaration. Only reattach a marketplace we previously released here.
  const cached = !codex && state.market === false && action === 'install'
  if (entry)
    check(
      (managed || cached) && (entry.root || entry.path) === catalog,
      'Preserving an existing marketplace named ' + market + '.'
    )
  if (action === 'install') {
    ensureCatalog(ctx, catalog)
    if (!entry || cached) {
      await run('marketplace', 'add', catalog)
      state.market = true
      save()
    }
    for (const name of names) {
      if (!eligible(name)) continue
      const version = ctx.versions[name]
      const target = cache(name, version)
      const src = join(catalog, name)
      const files = inventory(src)
      if (state.owned[name]?.version === version && missing.has(name)) {
        // A missing managed file may be restored, never replace an edited one.
        cpSync(src, target, { recursive: true, force: false })
      }
      check(
        !stat(target) || treeHash(target) === treeHash(src),
        'Preserving locally edited plugin files in ' + target
      )
      if (codex) await run('add', key(name))
      else await run(ours(name) ? 'update' : 'install', key(name), '--scope', 'user')
      state.owned[name] = { version, files }
      save()
    }
  } else {
    for (const name of names) {
      if (!state.owned[name]) continue
      if (ours(name)) {
        check(
          (codex || ours(name).scope === 'user') && ours(name).version === state.owned[name].version,
          'Preserving a changed plugin. Review ' + key(name) + ' in your CLI.'
        )
        if (codex) await run('remove', key(name))
        else await run('uninstall', key(name), '--scope', 'user', '--keep-data')
      }
      delete state.owned[name]
      save()
    }
    check(
      !(await list()).some((r) => r.key.endsWith('@' + market)),
      'Preserving other plugins in this marketplace.'
    )
    if (entry) await run('marketplace', 'remove', market, ...(codex ? [] : ['--scope', 'user']))
    state.market = false
    save()
  }
}

let busy = false
export async function pluginSetup({ root, home, env, clients, prepare = prepareProduction }, data) {
  const parsed = schema.safeParse(data)
  check(parsed.success, 'Invalid plugin setup request.')
  const { action, providers, download } = parsed.data
  const changing = action !== 'status'
  if (changing) {
    check(providers?.length, 'Select at least one client.')
    check(!busy, 'Plugin setup is already in progress.', 409)
    busy = true
  }
  try {
    const base = join(home, '.local/share/storybench-next')
    const ctx = {
      root,
      home,
      env: { ...env, HOME: home, PWD: home },
      base,
      versions: {}
    }
    ctx.source = sourcePath(ctx)
    let error
    const selected = clients.filter((c) => c.executable && providers?.includes(c.id))
    if (action === 'install' && selected.length) {
      try {
        await provision(ctx, download)
        await prepare(pluginDirectory(ctx.source), ctx.env)
        mkdirSync(base, { recursive: true })
      } catch (e) {
        error = e.message
      }
    }
    if (ctx.source && action !== 'remove') {
      try {
        for (const name of names) ctx.versions[name] = sourceVersion(ctx, name)
      } catch (e) {
        error = e.message
      }
    }
    const results = []
    for (const client of clients) {
      const { id, name, executable } = client
      const result = {
        id,
        name,
        available: !!executable,
        installed: false,
        versions: '',
        updateAvailable: false,
        managed: false,
        detail: 'CLI not detected.'
      }
      if (executable) {
        const apply = (mode) => (id === 'opencode' ? openCode(ctx, mode) : native(ctx, client, mode))
        if (!error && changing && providers.includes(id)) {
          try {
            await apply(action)
          } catch (e) {
            result.error = e.message
          }
        }
        try {
          Object.assign(result, await apply('status'))
        } catch (e) {
          result.error ??= e.message
          result.detail = 'Could not inspect plugins.'
        }
      }
      results.push(result)
    }
    return { ready: !!ctx.source, source: ctx.source, providers: results, ...(error && { error }) }
  } finally {
    if (changing) busy = false
  }
}
