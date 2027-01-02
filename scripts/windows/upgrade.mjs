// Build-only. Inno gets hashes of obsolete 3.19.0 files, never a directory glob.
// Regenerate the source inventory with "node scripts/windows/upgrade.mjs --inventory".
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const revision = 'c5abffbb47078b78bdf1b21f54b0803768b90a78'
const inventory = join(import.meta.dirname, 'upgrade-3.19.json')
const hash = (data) => createHash('sha256').update(data).digest('hex')

function snapshot() {
  const git = (...args) =>
    execFileSync('git', args, { cwd: resolve(import.meta.dirname, '../..'), encoding: 'utf8' })
  const read = (file) => git('show', revision + ':' + file)
  const paths = git('ls-tree', '-r', '--name-only', revision, '--', 'bin', 'lib').trim().split('\n')
  paths.push(
    'package-lock.json',
    ...['desktop', 'update', 'production'].map((name) => `scripts/windows/${name}.js`)
  )
  const files = {}
  for (const path of paths) {
    if (path === 'lib/templates.js' || path === 'lib/arc-choice.js') continue
    const text = read(path)
    files[path] = [hash(text), hash(text.replace(/\r?\n/g, '\r\n'))]
  }
  const packages = {}
  for (const [path, entry] of Object.entries(JSON.parse(read('package-lock.json')).packages)) {
    if (path && !entry.dev) packages[path] = entry.integrity
  }
  return { files, packages }
}

function receipt(work) {
  const { files, packages } = JSON.parse(readFileSync(inventory))
  const previous = []
  function add(path, digest) {
    if (!existsSync(join(work, 'stage', path))) previous.push(digest + ' ' + path.replaceAll('/', '\\'))
  }
  for (const [file, hashes] of Object.entries(files)) {
    for (const digest of hashes) add('app/' + file, digest)
  }
  for (const file of ['node.exe', 'LICENSE']) {
    add('runtime/' + file, hash(readFileSync(join(work, 'node-v24.24.0-win-x64', file))))
  }

  // This fresh, script-free npm ci uses the same production packages and Node
  // distribution as 3.19.0. Only inventory packages with the original integrity.
  const deps = join(work, 'dependencies')
  const lock = 'node_modules/.package-lock.json'
  const text = readFileSync(join(deps, lock), 'utf8')
  const installed = JSON.parse(text).packages
  function visit(path) {
    for (const entry of readdirSync(join(deps, path), { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue // nested packages have their own integrity
      const child = path + '/' + entry.name
      if (entry.isDirectory()) visit(child)
      if (entry.isFile()) add('app/' + child, hash(readFileSync(join(deps, child))))
    }
  }
  for (const [path, integrity] of Object.entries(packages)) {
    if (installed[path]?.integrity === integrity) visit(path)
  }
  const original = text.replace(/"version": "[^"]+"/, '"version": "3.19.0"')
  for (const newline of ['\n', '\r\n']) add('app/' + lock, hash(original.replace(/\r?\n/g, newline)))
  return previous.join('\r\n') + '\r\n'
}

const work = process.argv[2]
if (work === '--inventory') writeFileSync(inventory, JSON.stringify(snapshot(), null, 2) + '\n')
else writeFileSync(join(work, 'upgrade-3.19.txt'), receipt(work))
