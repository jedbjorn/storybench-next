// Run with node --test test/managed-updater.test.js after the local Linux build.
// The frozen updater executes installSource itself. No GitHub or release key access.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, verify } from 'node:crypto'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const repo = resolve(import.meta.dirname, '..')
const baseline = 'c5abffbb47078b78bdf1b21f54b0803768b90a78'
const source = 'Storybench-source.tar.gz'
const windows = 'Storybench-Setup-x64.exe'
const linux = 'Storybench-Linux-x64.tar.gz'
const mac = 'Storybench-macOS.dmg'
const envelope = 'Storybench-update.json'
const version = JSON.parse(fs.readFileSync(join(repo, 'package.json'))).version
const tag = 'v' + version
const binary = resolve(
  process.env.STORYBENCH_BIN ||
    join(process.env.CARGO_TARGET_DIR || join(repo, 'target'), 'release/storybench')
)
const skip = process.platform !== 'linux' || process.arch !== 'x64' || process.getuid() === 0

function executable(file, script) {
  fs.writeFileSync(file, '#!/bin/bash\nset -eu\n' + script + '\n', { mode: 0o700 })
}

test(
  'managed 3.19.0 installs the signed native update without a build toolchain',
  { skip },
  async (t) => {
    const home = fs.mkdtempSync(join(tmpdir(), 'managed update-'))
    t.after(() => fs.rmSync(home, { recursive: true, force: true }))
    const run = (cmd, args, options = {}) =>
      execFileSync(cmd, args, {
        cwd: repo,
        encoding: 'utf8',
        stdio: 'pipe',
        env: { HOME: home, TMPDIR: home, PATH: '/usr/bin:/bin' },
        ...options
      })
    const directory = (name) => {
      const path = join(home, name)
      fs.mkdirSync(path, { recursive: true })
      return path
    }
    const base = directory('.local/share/storybench-next')
    const old = directory('.local/share/storybench-next/release-3.19.0.fixture')
    const current = join(base, 'current')
    const cli = join(directory('.local/bin'), 'storybench-next')
    fs.symlinkSync(basename(old), current)
    fs.symlinkSync(join(current, 'bin/storybench.js'), cli)
    fs.symlinkSync(
      join(current, 'storybench-next.desktop'),
      join(directory('.local/share/applications'), 'storybench-next.desktop')
    )
    fs.writeFileSync(join(old, '.storybench-release'), 'storybench-next:' + old + '\n')
    fs.mkdirSync(join(old, 'lib'))
    for (const file of ['package.json', 'lib/updates.js', 'lib/plugin-updates.js'])
      fs.writeFileSync(join(old, file), run('git', ['show', baseline + ':' + file]))
    const library = join(directory('Storybench'), '.storybench.json')
    fs.writeFileSync(library, 'original library')
    const mcpRoot = directory('Work Storybench')
    // Managed 3.19.0 registered Node with the stable launcher as its script.
    const legacyMcp = {
      command: process.execPath,
      args: [cli, 'mcp', '--root', mcpRoot],
      env: { HOME: home }
    }

    const release = directory('release')
    const payload = directory('payload')
    run('/bin/bash', [
      '-euc',
      `
    source scripts/linux/payload.sh
    asset_files_present "$PWD" && test -s node_modules/lucide/LICENSE || exit 1
    native_binary=$1
    version=$(package_version "$PWD")
    stage_source "$PWD" "$2"
    check_payload "$2"
  `,
      'stage',
      binary,
      payload
    ])
    run('tar', ['-czf', join(release, linux), '-C', payload, ...fs.readdirSync(payload)])
    fs.writeFileSync(join(release, windows), 'fixture EXE')
    fs.writeFileSync(join(release, mac), 'fixture DMG')

    // Use real Git tree and archive operations without creating commits or tags.
    const candidate = directory('candidate')
    for (const file of ['package.json', 'install.sh', 'scripts', 'lib', 'src/updates'])
      fs.cpSync(join(repo, file), join(candidate, file), { recursive: true })
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const key = join(home, 'test.pem')
    fs.writeFileSync(key, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
    const signerLib = join(candidate, 'lib/updates.js')
    const pem = publicKey.export({ type: 'spki', format: 'pem' }).trim()
    fs.writeFileSync(
      signerLib,
      fs
        .readFileSync(signerLib, 'utf8')
        .replace(/-----BEGIN PUBLIC KEY-----[^-]+-----END PUBLIC KEY-----/, pem)
    )
    const git = (...args) => run('git', args, { cwd: candidate }).trim()
    git('init', '-q')
    git('add', '.')
    const tree = git('write-tree')
    const installer = fs.readFileSync(join(candidate, 'install.sh'))
    const help = run('/bin/bash', [join(candidate, 'install.sh'), '--help'])
    // Neither installer in the signed export should come from the working tree.
    for (const file of ['install.sh', 'src/updates/managed.sh'])
      fs.writeFileSync(join(candidate, file), 'exit 96\n')
    const tools = directory('tools')
    executable(
      join(tools, 'git'),
      `
    if [[ $1 == rev-parse && $2 == HEAD ]]; then echo "$HEAD_TREE"; exit; fi
    if [[ $1 == rev-parse && $2 == '${tag}^{commit}' ]]; then echo '${tree}'; exit; fi
    exec /usr/bin/git "$@"
  `
    )
    const sign = (dir, head = tree) =>
      run(process.execPath, ['scripts/sign-update.js', dir, key], {
        cwd: candidate,
        env: { HOME: home, PATH: tools + ':/usr/bin:/bin', HEAD_TREE: head }
      })
    assert.throws(() => sign(release, 'unrelated'), /Release tag does not match HEAD/)
    sign(release)
    const { manifest, signature } = JSON.parse(fs.readFileSync(join(release, envelope)))
    assert.ok(verify(null, Buffer.from(manifest), publicKey, Buffer.from(signature, 'base64')))
    const digest = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex')
    assert.deepEqual(JSON.parse(manifest), {
      repository: 'jedbjorn/storybench-next',
      version: tag,
      assets: Object.fromEntries(
        [source, windows, linux, mac].map((name) => [name, digest(join(release, name))])
      )
    })
    const unpacked = directory('unpacked')
    run('tar', ['-xzf', join(release, source), '-C', unpacked])
    assert.deepEqual(fs.readFileSync(join(unpacked, 'source/install.sh')), installer)
    assert.equal(run('/bin/bash', [join(unpacked, 'install.sh'), '--help']), help)
    assert.equal(
      fs.readFileSync(join(unpacked, 'release.txt'), 'utf8'),
      `${tag} ${digest(join(release, linux))} ${digest(join(release, mac))}\n`
    )

    // Only runtime prerequisites are visible during extraction and installation.
    const bin = directory('runtime')
    for (const name of 'bash node npm tar gzip mkdir dirname uname sha256sum cp chmod install readlink ln mv mktemp cmp flock rmdir rm ffmpeg ffprobe pdftoppm pdfinfo xdg-open'.split(
      ' '
    ))
      fs.symlinkSync('/usr/bin/' + name, join(bin, name))
    executable(
      join(bin, 'curl'),
      `
    case "$(uname -s)" in
      Linux) asset=${linux} ;;
      Darwin) asset=${mac} ;;
    esac
    [[ \${!#} == "https://github.com/jedbjorn/storybench-next/releases/download/${tag}/$asset" ]]
    while [[ $1 != --output ]]; do shift; done
    cp "$HOME/release/$asset" "$2"
  `
    )
    const scratch = directory('scratch')
    const original = process.env
    const originalHome = original.HOME
    // os.homedir() reads the OS environment. Pass only fixture variables to children.
    process.env.HOME = home
    process.env = { HOME: home, TMPDIR: scratch, PATH: bin }
    t.after(() => {
      process.env = original
      process.env.HOME = originalHome
    })
    const { managedInstallation, updateService } = await import(
      pathToFileURL(join(old, 'lib/updates.js'))
    )
    assert.ok(managedInstallation())
    const updater = (dir) =>
      updateService({
        key: publicKey,
        get(url) {
          if (url.startsWith('https://api.github.com/'))
            return JSON.stringify([
              {
                tag_name: tag,
                assets: fs.readdirSync(dir).map((name) => ({ name }))
              }
            ])
          return fs.readFileSync(join(dir, basename(url)))
        }
      })
    const check = { action: 'check' }
    const install = { action: 'install', version: tag, confirm: true }
    for (const files of [[windows], [windows, linux], [windows, mac]]) {
      const partial = directory('partial-' + files.at(-1))
      for (const name of files) fs.linkSync(join(release, name), join(partial, name))
      sign(partial)
      const manual = updater(partial)
      const details = await manual(check)
      assert.equal(details.ready, false)
      assert.equal(details.url, 'https://github.com/jedbjorn/storybench-next/releases/tag/' + tag)
      await assert.rejects(manual(install), /confirm the offered release/)
      const signed = JSON.parse(JSON.parse(fs.readFileSync(join(partial, envelope))).manifest)
      assert.deepEqual(
        Object.keys(signed.assets).sort(),
        [...files, `Storybench-source-${tag}.tar.gz`].sort()
      )
    }

    const update = updater(release)
    const offer = await update(check)
    assert.equal(offer.current, 'v3.19.0')
    assert.equal(offer.ready, true)
    await assert.rejects(update({ ...install, confirm: false }), /confirm the offered release/)
    assert.equal(fs.realpathSync(current), old)
    // Exercise the Mac selection and checksum before any disk image can mount.
    fs.unlinkSync(join(bin, 'uname'))
    executable(join(bin, 'uname'), 'if [[ $1 == -s ]]; then echo Darwin; else echo arm64; fi')
    executable(join(bin, 'shasum'), '[[ $1 == -a && $2 == 256 ]]; exec sha256sum "$3"')
    fs.appendFileSync(join(release, mac), 'tampered')
    await assert.rejects(update(install), /checksum mismatch/)
    fs.unlinkSync(join(bin, 'uname'))
    fs.symlinkSync('/usr/bin/uname', join(bin, 'uname'))
    const archive = join(release, linux)
    const size = fs.statSync(archive).size
    fs.appendFileSync(archive, 'tampered')
    await assert.rejects(update(install), /checksum mismatch/)
    assert.equal(fs.realpathSync(current), old)
    fs.truncateSync(archive, size)
    assert.deepEqual(await update(install), { installed: tag, windows: false })
    assert.equal(fs.readlinkSync(cli), join(current, 'storybench'))
    assert.equal(digest(cli), digest(join(payload, 'storybench')))
    assert.equal(JSON.parse(fs.readFileSync(join(current, 'package.json'))).version, version)
    assert.equal(fs.readFileSync(library, 'utf8'), 'original library')
    assert.ok(fs.existsSync(join(old, '.storybench-release')))

    assert.throws(() => run(legacyMcp.command, legacyMcp.args, { timeout: 5000 }), { status: 1 })
    const [command, ...args] = legacyMcp.args
    const client = new Client({ name: 'managed-upgrade', version: '1' })
    try {
      await client.connect(new StdioClientTransport({ ...legacyMcp, command, args }), {
        timeout: 10000
      })
      assert.equal(client.getServerVersion()?.version, version)
      const result = await client.callTool({ name: 'workspace_overview', arguments: {} }, undefined, {
        timeout: 10000
      })
      assert.ok(!result.isError, JSON.stringify(result.content))
      assert.equal(JSON.parse(result.content[0].text).root, mcpRoot)
    } finally {
      await client.close()
    }
    assert.deepEqual(fs.readdirSync(scratch), [])
  }
)
