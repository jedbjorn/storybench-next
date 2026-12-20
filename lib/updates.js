import { createHash, verify } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import pkg from '../package.json' with { type: 'json' }
import {
  installPlugins,
  pluginBundle,
  pluginHighWater,
  pluginManifest,
  pluginRelease,
  pluginVersion,
  readBundle
} from './plugin-updates.js'

const exec = promisify(execFile)
const repo = 'jedbjorn/storybench-next'
const releases = 'https://github.com/' + repo + '/releases'
const file = 'Storybench-update.json'
const source = 'Storybench-source.tar.gz'
const installer = 'Storybench-Setup-x64.exe'
export const updateKey = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA7VRCH+/2qm8vqhrx4CVVqw75VLZjKj5EHLvBS3HaZhU=
-----END PUBLIC KEY-----`
const tag = /^v(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})(?:-alpha\.(0|[1-9]\d{0,7}))?$/

function compare(a, b) {
  const values = (v) =>
    tag
      .exec(v)
      .slice(1)
      .map((x) => Number(x ?? Infinity))
  const left = values(a)
  const right = values(b)
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return left[i] - right[i]
  return 0
}

export function latestRelease(all, current) {
  return all
    .filter((r) => !r.draft && typeof r.tag_name === 'string' && tag.test(r.tag_name))
    .filter((r) => current.includes('-alpha.') || (!r.prerelease && !r.tag_name.includes('-')))
    .filter((r) => compare(r.tag_name, current) > 0)
    .sort((a, b) => compare(b.tag_name, a.tag_name))[0]
}

// A release may only point at fixed assets of this repository. No application
// paths, project details, CLI configuration or tokens travel with the request.
async function download(url, limit) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(limit > 4_000_000 ? 180000 : 15000),
    headers: { 'User-Agent': 'Storybench-Desktop' }
  })
  if (!response.ok) throw Error('GitHub returned ' + response.status + '. Try again later.')
  const chunks = []
  let length = 0
  for await (const chunk of response.body) {
    length += chunk.length
    if (length > limit) throw Error('Update download exceeded its size limit.')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

// The newest signed plugin release for exactly this app version.
// Never offer a revision below the highest one installed for this app version.
export function latestPlugins(all, current, installed, highWater = 0) {
  const app = current.slice(1)
  const active = pluginRelease(installed)?.revision ?? 0
  return all
    .filter((r) => !r.draft && !r.prerelease && typeof r.tag_name === 'string')
    .map((r) => ({ release: r, info: pluginRelease(r.tag_name) }))
    .filter(
      ({ info }) => info && info.app === app && info.revision > active && info.revision >= highWater
    )
    .sort((a, b) => b.info.revision - a.info.revision)[0]?.release
}

export function managedInstallation() {
  const current = join(homedir(), '.local/share/storybench-next/current')
  return (
    ['darwin', 'linux'].includes(process.platform) &&
    existsSync(join(current, '.storybench-release')) &&
    realpathSync(current) === resolve(import.meta.dirname, '..')
  )
}

export async function installSource(archive, version) {
  if (!managedInstallation()) throw Error('Reopen the current installed app before updating.')
  const cwd = await mkdtemp(join(tmpdir(), 'storybench-update-'))
  try {
    await writeFile(join(cwd, source), archive, { flag: 'wx' })
    await exec('tar', ['-xzf', source], { cwd })
    const meta = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8'))
    if (meta.name !== pkg.name || 'v' + meta.version !== version)
      throw Error('Incorrect source release.')
    await exec('/bin/bash', ['install.sh', '--no-open'], {
      cwd,
      timeout: 300000,
      env: { ...process.env, STORYBENCH_STAGE_UPDATE: '1' }
    })
  } finally {
    await rm(cwd, { force: true, recursive: true })
  }
}

export function updateService({
  current = 'v' + pkg.version,
  key = updateKey,
  get = download,
  platform = process.platform,
  busy = () => false,
  install = managedInstallation() ? installSource : null,
  plugins = pluginVersion,
  highWater = () => pluginHighWater(current.slice(1)),
  refreshPlugins,
  installPluginFiles = existsSync(resolve(import.meta.dirname, '..', '.git')) ? null : installPlugins
} = {}) {
  const windows = platform === 'win32'
  const asset = windows ? installer : source
  let offer,
    pluginOffer,
    checking,
    installing = false
  async function checkPlugins(list) {
    const installed = plugins()
    const status = { current: installed ?? 'bundled' }
    const next = latestPlugins(list, current, installed, highWater())
    if (!next) return status
    const version = next.tag_name
    const details = { ...status, version, url: releases + '/tag/' + version, ready: false }
    if (
      !installPluginFiles ||
      ![pluginManifest, pluginBundle].every((name) => next.assets?.some((a) => a.name === name))
    )
      return details
    const base = releases + '/download/' + version + '/'
    const { manifest, signature } = JSON.parse(await get(base + pluginManifest, 16384))
    if (
      typeof manifest !== 'string' ||
      typeof signature !== 'string' ||
      !verify(null, Buffer.from(manifest), key, Buffer.from(signature, 'base64'))
    )
      throw Error('Invalid Storybench plugin signature.')
    const signed = JSON.parse(manifest)
    const hash = signed.assets?.[pluginBundle]
    if (
      signed.kind !== 'plugins' ||
      signed.repository !== repo ||
      signed.version !== version ||
      'v' + signed.app !== current ||
      typeof hash !== 'string' ||
      !/^[0-9a-f]{64}$/.test(hash)
    )
      throw Error('Invalid Storybench plugin manifest.')
    pluginOffer = { version, hash, url: base + pluginBundle }
    return { ...details, ready: true }
  }
  async function check() {
    offer = undefined
    pluginOffer = undefined
    const list = JSON.parse(
      await get('https://api.github.com/repos/' + repo + '/releases?per_page=100', 4_000_000)
    )
    let pluginStatus
    try {
      pluginStatus = await checkPlugins(list)
    } catch (error) {
      pluginStatus = { current: plugins() ?? 'bundled', error: error.message }
    }
    const next = latestRelease(list, current)
    if (!next) return { current, plugins: pluginStatus }
    const version = next.tag_name
    const details = { current, version, url: releases + '/tag/' + version, windows, ready: false }
    if (!install || ![file, asset].every((name) => next.assets?.some((a) => a.name === name)))
      return { ...details, plugins: pluginStatus }
    const base = releases + '/download/' + version + '/'
    const { manifest, signature } = JSON.parse(await get(base + file, 16384))
    if (
      typeof manifest !== 'string' ||
      typeof signature !== 'string' ||
      !verify(null, Buffer.from(manifest), key, Buffer.from(signature, 'base64'))
    )
      throw Error('Invalid Storybench update signature.')
    const signed = JSON.parse(manifest)
    const hash = signed.assets?.[asset]
    if (
      signed.repository !== repo ||
      signed.version !== version ||
      typeof hash !== 'string' ||
      !/^[0-9a-f]{64}$/.test(hash)
    )
      throw Error('Invalid Storybench update manifest.')
    offer = { version, hash, url: base + asset }
    return { ...details, ready: true, plugins: pluginStatus }
  }
  async function updatePlugins(data) {
    const selected = pluginOffer
    if (!selected || checking || data.version !== selected.version || data.confirm !== true)
      throw Error('Check for updates and confirm the offered plugins first.')
    if (busy()) throw Error('Finish active work before updating plugins.')
    const bytes = await get(selected.url, 16_000_000)
    if (createHash('sha256').update(bytes).digest('hex') !== selected.hash)
      throw Error('Plugin checksum mismatch. The download was discarded.')
    const files = readBundle(bytes, selected.version)
    if (busy()) throw Error('Finish active work before updating plugins.')
    await installPluginFiles(files, selected.version)
    pluginOffer = undefined
    const warnings = await refreshPlugins?.()
    return { plugins: selected.version, ...(warnings?.length && { warnings }) }
  }
  return async (data) => {
    if (installing) throw Error('An update is already in progress.')
    if (data.action === 'check') {
      checking ??= check().finally(() => {
        checking = undefined
      })
      return checking
    }
    if (data.action === 'install-plugins') {
      installing = true
      try {
        return await updatePlugins(data)
      } finally {
        installing = false
      }
    }
    const selected = offer
    if (
      data.action !== 'install' ||
      !selected ||
      checking ||
      data.version !== selected.version ||
      data.confirm !== true
    )
      throw Error('Check for updates and confirm the offered release first.')
    installing = true
    try {
      if (busy()) throw Error('Finish active work before updating.')
      const bytes = await get(selected.url, windows ? 160_000_000 : 32_000_000)
      if (createHash('sha256').update(bytes).digest('hex') !== selected.hash)
        throw Error('Update checksum mismatch. The download was discarded.')
      if (busy()) throw Error('Finish active work before updating.')
      await install(bytes, selected.version)
      offer = undefined
      return { installed: selected.version, windows }
    } finally {
      installing = false
    }
  }
}
