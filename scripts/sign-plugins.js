// Run on the release workstation from a clean checkout of a plugins-vA.B.C.N tag.
// The bundle holds the committed plugins/ tree for app vA.B.C. Refuse any app change.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash, sign, verify } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { gzipSync } from 'node:zlib'
import { updateKey } from '../lib/updates.js'
import { pluginBundle, pluginManifest, pluginRelease, readBundle } from '../lib/plugin-updates.js'
import pkg from '../package.json' with { type: 'json' }

const [dir, key] = process.argv.slice(2)
if (!dir || !key) throw Error('Usage: node scripts/sign-plugins.js OUTPUT_DIRECTORY PRIVATE_KEY')
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
if (git('status', '--porcelain')) throw Error('Commit or stash local changes first')
const tags = git('tag', '--points-at', 'HEAD')
  .split('\n')
  .filter((tag) => pluginRelease(tag)?.app === pkg.version)
if (tags.length !== 1) throw Error('Tag HEAD with exactly one plugins-v' + pkg.version + '.N')
const [version] = tags
const app = 'v' + pkg.version
const changed = git('diff', '--name-only', '--no-renames', app, 'HEAD')
  .split('\n')
  .filter((file) => file && !/^(plugins|test|tests|docs)\//.test(file))
if (changed.length)
  throw Error('Release the app instead. Changed since ' + app + ': ' + changed.join(', '))

const paths = execFileSync('git', ['ls-tree', '-rz', '--name-only', 'HEAD', 'plugins/'], {
  encoding: 'utf8',
  maxBuffer: 64_000_000
})
const files = {}
for (const path of paths.split('\0').filter(Boolean)) {
  const body = execFileSync('git', ['show', 'HEAD:' + path], { maxBuffer: 64_000_000 })
  files[path.slice('plugins/'.length)] = body.toString('base64')
}
const bytes = gzipSync(JSON.stringify({ format: 1, version, files }), { level: 9 })
readBundle(bytes, version)
const manifest = JSON.stringify({
  repository: 'jedbjorn/storybench-next',
  kind: 'plugins',
  version,
  app: pkg.version,
  commit: git('rev-parse', 'HEAD'),
  assets: { [pluginBundle]: createHash('sha256').update(bytes).digest('hex') }
})
const signature = sign(null, Buffer.from(manifest), readFileSync(key))
if (!verify(null, Buffer.from(manifest), updateKey, signature)) throw Error('Unexpected release key')
mkdirSync(dir, { recursive: true })
writeFileSync(join(dir, pluginBundle), bytes, { flag: 'wx' })
writeFileSync(
  join(dir, pluginManifest),
  JSON.stringify({ manifest, signature: signature.toString('base64') }) + '\n',
  { flag: 'wx' }
)
console.log(manifest)
