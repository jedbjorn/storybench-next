import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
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
import { promisify } from 'node:util'
import { z } from 'zod'
import { nativePlugin } from './agents.js'
import { check, directory, writeJSON, writeText } from './storage-files.js'

const exec = promisify(execFile)
const market = 'storybench-native'
const legacyMarket = 'storybench-local'
const legacyNames = ['video-pipeline', 'presentation-pipeline']
const names = ['storybench-video', 'storybench-slides']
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

// A local, skills-only catalog. Copy the pipeline resources, never a source
// checkout's connector declarations, install hooks, account files or symlinks.
const resources = [
  'tools',
  'skills',
  'templates',
  'engine',
  'delegation.md',
  'runtime.md',
  'LICENSE',
  'NOTICE',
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
function sourceVersion(root, name) {
  const guide = join(root, 'SKILL.md')
  check(
    [
      guide,
      join(root, 'skills', 'setup', 'SKILL.md'),
      join(root, 'delegation.md'),
      join(root, 'LICENSE'),
      join(root, 'NOTICE')
    ].every((file) => stat(file)?.isFile()),
    'Incomplete bundled Storybench plugin: ' + name
  )
  return '1.0.0-sb.' + digest(JSON.stringify([1, inventory(root, true), fileHash(guide)])).slice(0, 12)
}
function ensureCatalog({ packages, versions }, catalog) {
  const base = dirname(catalog)
  directory(dirname(base), basename(base))
  const marker = catalog + '.sha256'
  const previous = stat(catalog)
  if (previous) {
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
  const stage = mkdtempSync(join(base, '.catalog-'))
  const backup = stage + '-previous'
  let published = false
  try {
    for (const name of names) {
      const src = packages[name]
      const out = join(stage, name)
      mkdirSync(out)
      for (const path of resources) {
        const origin = join(src, path)
        if (!stat(origin)) continue
        const target = path === 'skills' ? join(directory(out, 'resources'), 'steps') : join(out, path)
        cpSync(origin, target, {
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
      cpSync(join(src, 'SKILL.md'), join(out, 'skills', name, 'SKILL.md'), {
        errorOnExist: true,
        force: false
      })
      const description =
        name === 'storybench-video'
          ? 'Edit, redact and package videos. Create interactive HTML assets. Manage, archive and restore video productions.'
          : 'Build and review offline slide decks. Create interactive HTML assets. Manage, archive and restore slide productions.'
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
      published = true
      writeText(marker, hash)
    } catch (error) {
      if (published) renameSync(catalog, stage)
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
  check(
    state.owned && typeof state.owned === 'object' && !Array.isArray(state.owned),
    'Preserving an invalid plugin installation record at ' + file
  )
  const save = () => writeJSON(file, state)
  return { state, save }
}

function openCode(ctx, action) {
  const { state, save } = record(ctx, 'opencode', ctx.root)
  const versions = []
  let count = 0,
    updateAvailable = false,
    custom = false
  for (const name of names) {
    let target = ctx.root
    for (const part of ['.opencode', 'skills', name]) {
      target = action === 'install' ? directory(target, part) : join(target, part)
      check(
        !stat(target) || stat(target).isDirectory(),
        'Preserving an unexpected skill directory at ' + target
      )
    }
    const file = join(target, 'SKILL.md')
    const source = join(ctx.packages[name], 'SKILL.md')
    if (
      state.owned[name] &&
      fileHash(file) === state.owned[name] &&
      state.owned[name] !== fileHash(source)
    ) {
      updateAvailable = true
      if (action === 'refresh') {
        writeText(file, readFileSync(source))
        state.owned[name] = fileHash(file)
        save()
      } else if (action === 'install') unlinkSync(file)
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
      versions.push(versionLabel(names.indexOf(name), hash.slice(0, 10)))
    }
  }
  return {
    installed: count === 2,
    versions: versions.join(' · '),
    updateAvailable,
    managed: names.some((name) => !!state.owned[name]),
    detail: custom
      ? 'Existing custom skills were preserved.'
      : count === 2
        ? 'Both skills are available in this library.'
        : 'Library skills are not both installed.'
  }
}

function registeredCatalog(entry, catalog) {
  const location = entry?.root || entry?.path
  if (typeof location !== 'string') return false
  const compare = (file) => (process.platform === 'win32' ? resolve(file).toLowerCase() : resolve(file))
  return compare(location) === compare(catalog)
}

function cachedPlugin(profile, marketplace, name, version) {
  check(/^\d+\.\d+\.\d+-sb\.[a-f0-9]{12}$/.test(version), 'Unknown managed plugin version.')
  let target = profile
  for (const part of ['plugins', 'cache', marketplace, name, version]) {
    target = join(target, part)
    check(!stat(target) || stat(target).isDirectory(), 'Preserving an unexpected plugin path: ' + target)
  }
  return target
}

function cacheStatus(profile, marketplace, name, saved, row) {
  if (row && row.version !== saved.version) return 'changed'
  const target = cachedPlugin(profile, marketplace, name, saved.version)
  const files = stat(target) ? inventory(target) : {}
  if (Object.keys(files).some((path) => files[path] !== saved.files[path])) return 'changed'
  return Object.keys(files).length === Object.keys(saved.files).length ? 'intact' : 'missing'
}

// A separate native marketplace leaves all legacy registrations available
// until both native plugins are enabled. Retire only provably unchanged copies.
async function retireLegacy(ctx, client, scope, profile, entry, list, run) {
  const catalog = join(ctx.base, 'marketplace', client.id)
  if (!registeredCatalog(entry, catalog)) return
  let legacy
  try {
    legacy = record(ctx, client.id, scope)
    const marker = catalog + '.sha256'
    if (
      !legacy.state.market ||
      !stat(marker)?.isFile() ||
      treeHash(catalog) !== readFileSync(marker, 'utf8')
    )
      return
  } catch {
    return
  }
  const codex = client.id === 'codex'
  const rows = await list([legacyMarket])
  for (const name of legacyNames) {
    const saved = legacy.state.owned[name]
    const key = name + '@' + legacyMarket
    const row = rows.find((item) => item.key === key)
    if (!saved || !row?.enabled || (!codex && row.scope !== 'user')) continue
    let intact = false
    try {
      intact = cacheStatus(profile, legacyMarket, name, saved, row) === 'intact'
    } catch {
      // Preserve a legacy installation when ownership cannot be verified.
    }
    if (!intact) continue
    if (codex) await run('remove', key)
    else await run('uninstall', key, '--scope', 'user', '--keep-data')
    delete legacy.state.owned[name]
    legacy.save()
  }
  if (
    Object.keys(legacy.state.owned).length ||
    (await list([legacyMarket])).some((row) => row.key.endsWith('@' + legacyMarket))
  )
    return
  await run('marketplace', 'remove', legacyMarket, ...(codex ? [] : ['--scope', 'user']))
  legacy.state.market = false
  legacy.save()
}

async function native(ctx, client, action) {
  const { env, home } = ctx
  const catalog = join(ctx.base, 'marketplace', client.id + '-native')
  const codex = client.id === 'codex'
  const scope = codex
    ? env.CODEX_HOME || join(home, '.codex')
    : env.CLAUDE_CONFIG_DIR || join(home, '.claude')
  const profile = resolve(home, scope)
  const { state, save } = record(ctx, client.id + '-native', scope)
  const refresh = action === 'refresh'
  const stale = (name) => state.owned[name] && state.owned[name].version !== ctx.versions[name]
  // Most launches need no CLI subprocesses. Never register a new marketplace
  // or revive a plugin removed or disabled outside Storybench.
  if (refresh && (!state.market || !names.some(stale))) return
  const run = async (...args) => {
    try {
      const { stdout } = await ctx.execute(client.executable, ['plugin', ...args], {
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
  // An unfiltered Codex list can wait on its online catalog. Query just the
  // two local marketplace names that this setup can manage.
  const marketList = await json('marketplace', 'list')
  const markets = codex ? marketList.marketplaces : marketList
  const entry = markets.find((row) => row.name === market)
  if (refresh && !entry) return
  const legacy = markets.find((row) => row.name === legacyMarket)
  const list = async (marketplaces) => {
    const rows = codex
      ? (await Promise.all(marketplaces.map((name) => json('list', '--marketplace', name)))).flatMap(
          (data) => data.installed
        )
      : await json('list')
    return rows.map((row) => ({
      key: codex ? row.pluginId : row.id,
      enabled: row.enabled,
      scope: row.scope,
      version: row.version
    }))
  }
  const rows = entry ? await list([market]) : []
  const key = (name) => name + '@' + market
  const ours = (name, installed = rows) => installed.find((row) => row.key === key(name))
  const changed = new Set(),
    missing = new Set()
  for (const name of names) {
    const saved = state.owned[name]
    if (!saved) continue
    const health = cacheStatus(profile, market, name, saved, ours(name))
    if (health === 'changed') changed.add(name)
    if (health === 'missing') missing.add(name)
  }
  const managed = !!state.market
  if (action === 'status') {
    const installed = names.every((name) => ours(name)?.enabled)
    return {
      installed: installed && !changed.size && !missing.size,
      versions: names
        .map((name, i) => {
          const version = ours(name)?.version
          return version && versionLabel(i, version)
        })
        .filter(Boolean)
        .join(' · '),
      updateAvailable: names.some(
        (name) =>
          state.owned[name] &&
          ours(name) &&
          ctx.versions[name] &&
          ctx.versions[name] !== state.owned[name].version
      ),
      managed,
      detail: changed.size
        ? 'Plugin files changed. Local edits will be preserved.'
        : missing.size
          ? 'Reinstall to restore missing managed files.'
          : installed
            ? 'Both Storybench plugins are enabled.' + (legacy ? ' Older plugins were preserved.' : '')
            : 'Storybench video and slide plugins are available to install.'
    }
  }
  if (action === 'remove' && !managed) return
  // Claude can retain a catalog record after its user declaration is removed.
  const cached = !codex && state.market === false && action === 'install'
  if (entry) {
    check(
      (managed || cached) && registeredCatalog(entry, catalog),
      'Preserving an existing marketplace named ' + market + '.'
    )
  }
  if (action === 'install' || refresh) {
    const targets = refresh
      ? names.filter((name) => {
          const row = ours(name)
          return (
            stale(name) &&
            row?.enabled &&
            (codex || row.scope === 'user') &&
            !changed.has(name) &&
            !missing.has(name)
          )
        })
      : names
    if (!targets.length) return
    ensureCatalog(ctx, catalog)
    if (!entry || cached) {
      await run('marketplace', 'add', catalog)
      state.market = true
      save()
    }
    for (const name of targets) {
      const saved = state.owned[name]
      const existing = ours(name)
      if (
        changed.has(name) ||
        (existing && (!saved || !existing.enabled || (!codex && existing.scope !== 'user')))
      )
        continue
      const version = ctx.versions[name]
      const target = cachedPlugin(profile, market, name, version)
      const src = join(catalog, name)
      const files = inventory(src)
      if (saved?.version === version && missing.has(name)) {
        // Restore only the files that are missing. Changed files were excluded above.
        cpSync(src, target, { recursive: true, force: false })
      }
      check(
        !stat(target) || treeHash(target) === treeHash(src),
        'Preserving locally edited plugin files in ' + target
      )
      if (existing && saved?.version === version) continue
      if (codex) await run('add', key(name))
      else await run(existing ? 'update' : 'install', key(name), '--scope', 'user')
      if (refresh) {
        const row = ours(name, await list([market]))
        check(
          row?.enabled &&
            (codex || row.scope === 'user') &&
            cacheStatus(profile, market, name, { version, files }, row) === 'intact',
          'Could not verify the updated plugin ' + key(name)
        )
      }
      state.owned[name] = { version, files }
      save()
    }
    if (refresh) return
    const installed = await list([market])
    if (
      names.every((name) => {
        const row = ours(name, installed)
        const saved = state.owned[name]
        return (
          saved &&
          row?.enabled &&
          (codex || row.scope === 'user') &&
          cacheStatus(profile, market, name, saved, row) === 'intact'
        )
      })
    )
      await retireLegacy(ctx, client, scope, profile, legacy, list, run)
    return
  }
  check(
    !changed.size,
    'Preserving locally edited plugins. Check ' + [...changed].map(key).join(', ') + '.'
  )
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
  if (entry) {
    check(
      !(await list([market])).some((row) => row.key.endsWith('@' + market)),
      'Preserving other plugins in this marketplace.'
    )
    await run('marketplace', 'remove', market, ...(codex ? [] : ['--scope', 'user']))
  }
  state.market = false
  save()
}

let busy = false
export async function pluginSetup(options, data) {
  const parsed = schema.safeParse(data)
  check(parsed.success, 'Invalid plugin setup request.')
  return runSetup(options, parsed.data)
}

// Internal only. Automatic refresh never opts a client into installation.
export async function refreshInstalledPlugins(options) {
  const result = await runSetup(options, {
    action: 'refresh',
    providers: options.clients.map((c) => c.id)
  })
  if (result.error) return [result.error]
  return result.providers.filter((p) => p.error).map((p) => p.name + ' — ' + p.error)
}

async function runSetup(
  { root, home, env, clients, packagePath = nativePlugin, execute = exec },
  { action, providers }
) {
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
      execute,
      versions: {},
      packages: {}
    }
    let locationError, packageError
    try {
      for (const name of names) {
        ctx.packages[name] = packagePath(name)
        ctx.versions[name] = sourceVersion(ctx.packages[name], name)
      }
    } catch (e) {
      packageError = e.message
    }
    try {
      const create =
        action === 'install' &&
        !packageError &&
        clients.some((client) => client.executable && providers.includes(client.id))
      let target = home
      for (const part of ['.local', 'share', 'storybench-next']) {
        target = create ? directory(target, part) : join(target, part)
        check(
          !stat(target) || stat(target).isDirectory(),
          'Preserving an unexpected plugin setup directory at ' + target
        )
      }
    } catch (e) {
      locationError = e.message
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
      if (executable && !locationError) {
        const apply = (mode) => (id === 'opencode' ? openCode(ctx, mode) : native(ctx, client, mode))
        if ((!packageError || action === 'remove') && changing && providers.includes(id)) {
          try {
            await apply(action)
          } catch (e) {
            result.error = e.message
          }
        }
        try {
          if (action !== 'refresh') Object.assign(result, await apply('status'))
        } catch (e) {
          result.error ??= e.message
          result.detail = 'Could not inspect plugins.'
        }
      }
      results.push(result)
    }
    const ready = names.every((name) => !!ctx.versions[name])
    const error = locationError || packageError
    return {
      ready,
      source: ready ? dirname(ctx.packages[names[0]]) : null,
      providers: results,
      ...(error && { error })
    }
  } finally {
    if (changing) busy = false
  }
}
