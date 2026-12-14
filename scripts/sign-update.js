// Run on the release workstation after the signed Windows artifact passes QA.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash, sign, verify } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { updateKey } from '../lib/updates.js'
import pkg from '../package.json' with { type: 'json' }

const [dir, key] = process.argv.slice(2)
if (!dir || !key) throw Error('Usage: node scripts/sign-update.js RELEASE_DIRECTORY PRIVATE_KEY')
const version = 'v' + pkg.version
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
if (git('rev-parse', 'HEAD') !== git('rev-parse', version + '^{commit}'))
  throw Error('Release tag does not match HEAD')
const source = 'Storybench-source.tar.gz'
git('archive', '--format=tar.gz', '--output=' + join(dir, source), version)
const assets = {}
for (const name of [source, 'Storybench-Setup-x64.exe']) {
  assets[name] = createHash('sha256')
    .update(readFileSync(join(dir, name)))
    .digest('hex')
}
const manifest = JSON.stringify({ repository: 'jedbjorn/storybench-next', version, assets })
const signature = sign(null, Buffer.from(manifest), readFileSync(key))
if (!verify(null, Buffer.from(manifest), updateKey, signature)) throw Error('Unexpected release key')
writeFileSync(
  join(dir, 'Storybench-update.json'),
  JSON.stringify({ manifest, signature: signature.toString('base64') }) + '\n'
)
console.log(manifest)
