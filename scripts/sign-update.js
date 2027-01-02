// Run on the release workstation with the verified desktop artifacts.
import { createReadStream, existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash, sign, verify } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { updateKey } from '../lib/updates.js'
import pkg from '../package.json' with { type: 'json' }

const [dir, key] = process.argv.slice(2)
if (!dir || !key) throw Error('Usage: node scripts/sign-update.js RELEASE_DIRECTORY PRIVATE_KEY')
const version = 'v' + pkg.version
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })
const commit = git('rev-parse', version + '^{commit}').trim()
if (git('rev-parse', 'HEAD').trim() !== commit) throw Error('Release tag does not match HEAD')
const metadata = git('show', commit + ':package.json')
if (JSON.parse(metadata).version !== pkg.version) throw Error('Incorrect tagged package version')

async function digest(name) {
  const sha256 = createHash('sha256')
  for await (const chunk of createReadStream(join(dir, name))) sha256.update(chunk)
  return sha256.digest('hex')
}

const windows = 'Storybench-Setup-x64.exe'
const mac = 'Storybench-macOS.dmg'
const linux = 'Storybench-Linux-x64.tar.gz'
const native = { [windows]: await digest(windows) }
for (const name of [mac, linux]) {
  if (existsSync(join(dir, name))) native[name] = await digest(name)
}

// 3.19 offers the same fixed filename on both Unix platforms. Its signed
// download must fit in 32 MB and contain package.json and install.sh at root.
// Otherwise use a versioned source name so it displays the release link.
const manual = `Storybench-source-${version}.tar.gz`
let source = manual
const options = []
if (native[linux] && native[mac]) {
  source = 'Storybench-source.tar.gz'
  options.push(
    '--add-virtual-file=package.json:' + metadata,
    '--add-virtual-file=install.sh:' + git('show', commit + ':src/updates/managed.sh'),
    `--add-virtual-file=release.txt:${version} ${native[linux]} ${native[mac]}\n`,
    '--prefix=source/'
  )
}
git('archive', '--format=tar.gz', '--output=' + join(dir, source), ...options, commit)
if (source !== manual && statSync(join(dir, source)).size > 32_000_000) {
  renameSync(join(dir, source), join(dir, manual))
  source = manual
}
const assets = { [source]: await digest(source), ...native }
const manifest = JSON.stringify({ repository: 'jedbjorn/storybench-next', version, assets })
const signature = sign(null, Buffer.from(manifest), readFileSync(key))
if (!verify(null, Buffer.from(manifest), updateKey, signature)) throw Error('Unexpected release key')
writeFileSync(
  join(dir, 'Storybench-update.json'),
  JSON.stringify({ manifest, signature: signature.toString('base64') }) + '\n'
)
console.log(manifest)
