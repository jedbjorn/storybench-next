import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  readdir,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const run = promisify(execFile)
const appName = 'Storybench Next.app'
const installer = resolve('scripts/install-macos.sh')
const plist = (app) => join(app, 'Contents/Info.plist')
const resources = (app) => join(app, 'Contents/Resources')
const cli = (app) => join(app, 'Contents/MacOS/storybench')
const menuName = 'StorybenchMenu'
const menu = (app) => join(app, 'Contents/MacOS', menuName)
const install = (env, args) => run('/bin/bash', [installer, ...args], { env })

async function scratch(t) {
  const temp = await mkdtemp(join(tmpdir(), 'storybench-mac-$-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  return temp
}

async function fixture(t) {
  const home = await scratch(t)
  const tools = join(home, 'tools')
  await mkdir(tools)
  const script = (name, body) =>
    writeFile(join(tools, name), '#!/bin/bash\nset -eu\n' + body + '\n', { mode: 0o700 })
  await script('uname', 'if [[ "$1" == -s ]]; then echo Darwin; else echo x86_64; fi')
  await script('codesign', 'test -e "${!#}"')
  await script('ditto', 'cp -pR "$1" "$2"')
  await script(
    'lipo',
    `if [[ $# == 2 && "$1" == -archs && -x "$2" ]]; then
  echo 'arm64 x86_64'
elif [[ $# == 3 && -x "$1" && "$2" == -verify_arch && ( "$3" == arm64 || "$3" == x86_64 ) ]]; then
  slice="\${1##*/} $3"
  [[ "$slice" != "\${FIXTURE_MISSING_SLICE:-}" ]] || exit 1
  echo "verified $slice"
else
  echo 'Expected lipo INPUT -verify_arch ARCH' >&2
  exit 1
fi`
  )
  await script(
    'cargo',
    'while [[ "$1" != --target-dir ]]; do shift; done; mkdir -p "$2/release"; cp "$FIXTURE_CLI" "$2/release/storybench"'
  )
  await script(
    'clang',
    '[[ "$*" == *"-arch arm64 -arch x86_64"* ]]; while [[ "$1" != -o ]]; do shift; done; cp "$FIXTURE_MENU" "$2"'
  )
  await script('sips', 'cp "$4" "$6"')
  await script('iconutil', 'cp "$FIXTURE_ICON" "$4"')
  await script(
    'mv',
    'if [[ "$1" == -fh && "$FIXTURE_SYSTEM" != Darwin ]]; then shift; exec /bin/mv -fT "$@"; fi; exec /bin/mv "$@"'
  )
  await writeFile(
    join(tools, 'plist-fixture.cjs'),
    `
    const { readFileSync, writeFileSync } = require('node:fs')
    const [mode, key, ...args] = process.argv.slice(2)
    const file = args.at(-1)
    const xml = readFileSync(file, 'utf8')
    const entry = new RegExp('(<key>' + key + '</key>\\\\s*<string>)([^<]*)(</string>)')
    if (!entry.test(xml)) process.exit(1)
    if (mode === 'read') console.log(xml.match(entry)[2])
    else writeFileSync(file, xml.replace(entry, '$1' + args[0] + '$3'))
  `
  )
  await script(
    'PlistBuddy',
    'exec "$FIXTURE_NODE" "$FIXTURE_TOOLS/plist-fixture.cjs" read "${2#Print :}" "$3"'
  )
  await script('plutil', 'exec "$FIXTURE_NODE" "$FIXTURE_TOOLS/plist-fixture.cjs" write "$2" "$4" "$5"')
  const native = join(home, 'fixture-cli')
  await writeFile(
    native,
    `#!/bin/bash
case "${'${1:-}'}" in
  --help)
    [[ ! -e "${'${0%/*}'}/../Resources/fail-help" ]] || exit 1
    printf 'storybench Library: %s/Storybench\\n' "$HOME" ;;
  production-tools) echo 'production-tools fixture' ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o755 }
  )
  const menuFixture = join(home, 'fixture-menu')
  await writeFile(menuFixture, '#!/bin/bash\necho "AppKit menu fixture"\n', { mode: 0o755 })
  const icon = join(home, 'fixture-icon')
  await writeFile(icon, 'iconutil fixture')
  const env = {
    HOME: home,
    PATH: tools + ':' + process.env.PATH,
    FIXTURE_CLI: native,
    FIXTURE_ICON: icon,
    FIXTURE_MENU: menuFixture,
    FIXTURE_NODE: process.execPath,
    FIXTURE_TOOLS: tools,
    CARGO_TARGET_DIR: join(home, 'cargo-target'),
    FIXTURE_SYSTEM: process.platform === 'darwin' ? 'Darwin' : 'Linux'
  }
  return { home, env, native, script }
}

async function buildFixture(t) {
  const { home, env, native, script } = await fixture(t)
  const output = join(home, 'unsigned build')
  await run('/bin/bash', ['scripts/macos/build-app.sh', '--binary', native, '--output', output], {
    env
  })
  return { home, env, script, bundle: join(output, appName) }
}

async function setVersion(app, version) {
  await writeFile(
    plist(app),
    (await readFile(plist(app), 'utf8')).replace(
      /(<key>StorybenchReleaseVersion<\/key>\s*<string>)[^<]+/,
      (_, start) => start + version
    )
  )
  const metadata = join(resources(app), 'package.json')
  const pkg = JSON.parse(await readFile(metadata, 'utf8'))
  await writeFile(metadata, JSON.stringify({ ...pkg, version }))
}

test(
  'macOS bundle keeps the AppKit and Rust executables distinct on case-insensitive volumes',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { bundle, env, home } = await buildFixture(t)
    const executables = await readdir(dirname(cli(bundle)))
    assert.equal(
      new Set(executables.map((name) => name.toLowerCase())).size,
      executables.length,
      'Bundle executable basenames must be unique when compared case-insensitively'
    )
    assert.deepEqual(executables.sort(), [menuName, 'storybench'].sort())
    const contents = await readFile(plist(bundle), 'utf8')
    const declaredMenu = contents.match(
      /<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/
    )?.[1]
    assert.equal(declaredMenu, menuName)
    assert.equal((await run(menu(bundle), [], { env })).stdout.trim(), 'AppKit menu fixture')
    assert.equal(
      (await run(cli(bundle), ['--help'], { env })).stdout.trim(),
      `storybench Library: ${home}/Storybench`
    )

    const payload = resources(bundle)
    for (const file of [
      'web/index.html',
      'examples/line-atlas/source/deck.json',
      'plugins/storybench-video/SKILL.md',
      'plugins/storybench-slides/SKILL.md',
      'lib/templates.js',
      'lib/arc-choice.js',
      'node_modules/lucide/dist/umd/lucide.min.js',
      'node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2',
      'node_modules/@fontsource-variable/manrope/files/manrope-latin-wght-normal.woff2',
      'scripts/install-macos.sh',
      'scripts/macos/cli',
      'Storybench.icns',
      'StorybenchTemplate.png'
    ]) {
      assert.ok((await lstat(join(payload, file))).isFile(), file)
    }
    assert.deepEqual((await readdir(join(payload, 'lib'))).sort(), ['arc-choice.js', 'templates.js'])
    await assert.rejects(lstat(join(payload, 'bin')), { code: 'ENOENT' })
    assert.equal(JSON.parse(await readFile(join(payload, 'package.json'), 'utf8')).version, '4.0.0')
    assert.match(contents, /<string>dev\.storybench\.next<\/string>/)
  }
)

test(
  'macOS source install builds the app and prepares optional tools through the native CLI',
  {
    skip: process.platform === 'win32'
  },
  async (t) => {
    const { home, env } = await fixture(t)
    const { stdout } = await install(env, ['--plugins'])
    assert.match(stdout, /production-tools fixture/)
    assert.match(stdout, /Installed Storybench 4\.0\.0/)
    const app = join(home, 'Applications', appName)
    assert.ok((await lstat(cli(app))).mode & 0o111)
    await install(env, ['--verify'])
    await install(env, ['--uninstall'])
    await assert.rejects(lstat(app), { code: 'ENOENT' })
  }
)

test(
  'macOS managed install and upgrade preserve the CLI, previous release and libraries',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { home, env, bundle } = await buildFixture(t)
    const base = join(home, '.local/share/storybench-next')
    const current = join(base, 'current')
    const app = join(home, 'Applications', appName)
    const launcher = join(home, '.local/bin/storybench-next')
    const library = join(home, 'Storybench')
    await mkdir(library)
    await writeFile(join(library, 'keep'), 'library')
    await mkdir(dirname(app))
    await writeFile(app, 'unrelated')
    await assert.rejects(() => install(env, ['--install-app', bundle]), /Preserving unrelated item/)
    assert.equal(await readFile(app, 'utf8'), 'unrelated')
    await rm(app)
    await cp(bundle, app, { recursive: true })
    await install(env, ['--install-app', app])
    assert.ok(!(await lstat(app)).isSymbolicLink())
    const firstRelease = join(base, await readlink(current))
    const linkTarget = await readlink(launcher)
    assert.equal(linkTarget, join(current, 'scripts/macos/cli'))
    const alt = join(home, 'client home')
    const { stdout: help } = await run(launcher, ['--help'], {
      env: { HOME: alt, PATH: '/usr/bin:/bin' },
      encoding: 'utf8'
    })
    assert.match(help, /storybench Library:/)
    assert.ok(help.includes(join(alt, 'Storybench')))

    const next = join(home, 'new build', appName)
    await cp(bundle, next, { recursive: true })
    await setVersion(next, '4.0.1')
    const update = (version) =>
      install(env, ['--update-app', join(firstRelease, appName), next, version])
    await assert.rejects(() => update('4.0.2'), /Incorrect Storybench update version/)
    await writeFile(join(resources(next), 'fail-help'), '')
    await assert.rejects(() => update('4.0.1'), /Command failed/)
    assert.equal(join(base, await readlink(current)), firstRelease)
    assert.match(await readFile(plist(app), 'utf8'), /<string>4\.0\.0<\/string>/)
    assert.deepEqual((await readdir(base)).sort(), ['current', firstRelease.split('/').at(-1)].sort())
    await rm(join(resources(next), 'fail-help'))
    await update('4.0.1')
    assert.notEqual(join(base, await readlink(current)), firstRelease)
    assert.equal(await readlink(launcher), linkTarget)
    assert.match(await readFile(plist(app), 'utf8'), /<string>4\.0\.1<\/string>/)
    assert.match(await readFile(plist(join(firstRelease, appName)), 'utf8'), /<string>4\.0\.0<\/string>/)
    await assert.rejects(() => update('4.0.1'), /Reopen the current installed app/)

    await install(env, ['--verify'])
    await mkdir(join(firstRelease, '.storybench'))
    const edited = join(app, 'custom-file')
    await writeFile(edited, 'preserve')
    await assert.rejects(() => install(env, ['--uninstall']), /changed application/)
    assert.equal(await readFile(edited, 'utf8'), 'preserve')
    await rm(edited)
    await install(env, ['--uninstall'])
    for (const item of [launcher, app, current]) await assert.rejects(lstat(item), { code: 'ENOENT' })
    assert.equal(await readFile(join(library, 'keep'), 'utf8'), 'library')
    assert.ok((await lstat(join(firstRelease, '.storybench'))).isDirectory())
  }
)

test(
  'macOS manually upgrades managed 3.19.0 from the mounted 4.0.0 app',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { home, env, bundle } = await buildFixture(t)
    const base = join(home, '.local/share/storybench-next')
    const current = join(base, 'current')
    const previous = join(base, 'release-3.19.0.fixture')
    const oldBundle = join(previous, appName)
    const app = join(home, 'Applications', appName)
    const launcher = join(home, '.local/bin/storybench-next')
    const entry = join(current, 'scripts/macos/cli')
    const library = join(home, 'Work Storybench')
    const saved = join(library, 'keep')

    // 3.19.0 recorded ownership in the two matching bundles, before app-path.
    await mkdir(resources(oldBundle), { recursive: true })
    await mkdir(dirname(menu(oldBundle)))
    await cp(menu(bundle), join(dirname(menu(oldBundle)), 'applet'))
    await writeFile(
      plist(oldBundle),
      '<plist><dict><key>CFBundleShortVersionString</key><string>3.19.0</string></dict></plist>'
    )
    await writeFile(join(resources(oldBundle), 'storybench-launcher'), base + '\n')
    await writeFile(join(previous, '.storybench-release'), `storybench-next:${previous}\n`)
    await mkdir(join(previous, 'scripts/macos'), { recursive: true })
    await writeFile(
      join(previous, 'scripts/macos/cli'),
      "#!/bin/bash\necho 'Storybench 3.19.0 fixture'\n",
      { mode: 0o755 }
    )
    await mkdir(dirname(app))
    await cp(oldBundle, app, { recursive: true })
    await mkdir(dirname(launcher), { recursive: true })
    await symlink('release-3.19.0.fixture', current)
    await symlink(entry, launcher)
    await mkdir(library)
    await writeFile(saved, 'library')
    assert.equal((await run(launcher, ['--help'], { env })).stdout.trim(), 'Storybench 3.19.0 fixture')

    const mounted = join(home, 'Volumes', 'Storybench Next', appName)
    await cp(bundle, mounted, { recursive: true })
    const { stdout } = await run(
      '/bin/bash',
      [join(resources(mounted), 'scripts/install-macos.sh'), '--install-app', mounted],
      { env }
    )
    assert.match(stdout, /Installed Storybench 4\.0\.0/)
    assert.match(await readlink(current), /^release-4\.0\.0\./)
    assert.equal(await readlink(launcher), entry)
    assert.ok((await lstat(app)).isDirectory())
    const installedPlist = await readFile(plist(mounted), 'utf8')
    assert.equal(await readFile(plist(app), 'utf8'), installedPlist)
    assert.equal(await readFile(plist(join(current, appName)), 'utf8'), installedPlist)
    assert.equal(await readFile(join(resources(oldBundle), 'storybench-launcher'), 'utf8'), base + '\n')
    await rm(dirname(mounted), { recursive: true })
    assert.equal(
      (await run(launcher, ['--help'], { env })).stdout.trim(),
      `storybench Library: ${home}/Storybench`
    )
    assert.equal(await readFile(saved, 'utf8'), 'library')
  }
)

test(
  'macOS drag update stages until the calling server exits',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { home, env, bundle } = await buildFixture(t)
    const app = join(home, 'Drag install', appName)
    await cp(bundle, app, { recursive: true })
    const next = join(home, 'Mounted volume', appName)
    await cp(bundle, next, { recursive: true })
    await setVersion(next, '4.0.2')
    const server = spawn(
      '/bin/bash',
      [
        '-c',
        '/bin/bash "$@" && { echo staged; read -r done; }',
        'server-fixture',
        installer,
        '--update-app',
        app,
        next,
        '4.0.2'
      ],
      {
        env: { ...env, STORYBENCH_STAGE_UPDATE: '1' },
        stdio: ['pipe', 'pipe', 'inherit']
      }
    )
    t.after(() => server.kill())
    const done = once(server, 'exit')
    const [message] = await once(server.stdout, 'data')
    assert.equal(message.toString().trim(), 'staged')
    assert.match(await readFile(plist(app), 'utf8'), /<string>4\.0\.0<\/string>/)
    await rm(dirname(next), { recursive: true })
    server.stdin.end('quit\n')
    assert.deepEqual(await done, [0, null])
    for (let attempt = 0; attempt < 50; attempt++) {
      if ((await readdir(dirname(app))).length === 1) break
      await delay(100)
    }
    assert.deepEqual(await readdir(dirname(app)), [appName])
    assert.match(await readFile(plist(app), 'utf8'), /<string>4\.0\.2<\/string>/)
  }
)

test(
  'macOS release helpers verify each slice of both executables in separate lipo calls',
  {
    skip: process.platform === 'win32'
  },
  async (t) => {
    const { bundle, env, home, script } = await buildFixture(t)
    const dmg = join(home, 'Storybench-macOS.dmg')
    const image = 'disk image fixture'
    await writeFile(dmg, image)

    // Stop before real signing or after the mounted architecture checks.
    await script(
      'codesign',
      `
    if [[ "$1" == --force || "$*" == *'--deep'* ]]; then exit 42; fi
    if [[ "$1" == --display ]]; then printf '%s\\n' 'Signature fixture' 'Timestamp=fixture' >&2; fi
  `
    )
    await script('spctl', 'exit 0')
    await script('xcrun', '[[ "$*" == stapler\\ validate\\ * ]]')
    await script(
      'shasum',
      `exec "$FIXTURE_NODE" -e '
    const { readFileSync } = require("node:fs")
    const { createHash } = require("node:crypto")
    console.log(createHash("sha256").update(readFileSync(0)).digest("hex") + "  -")'
  `
    )
    await script(
      'hdiutil',
      `
    if [[ "$1" == attach ]]; then
      while [[ "$1" != -mountpoint ]]; do shift; done
      cp -pR "$FIXTURE_BUNDLE" "$2/"
      ln -s /Applications "$2/Applications"
    fi
  `
    )

    const team = 'TESTTEAM01'
    const slices = [
      'StorybenchMenu arm64',
      'StorybenchMenu x86_64',
      'storybench arm64',
      'storybench x86_64'
    ]
    for (const [helper, args] of [
      ['sign-release.sh', [bundle, join(home, 'signed'), 'fixture identity', 'fixture profile', team]],
      ['verify-release.sh', [dmg, team, createHash('sha256').update(image).digest('hex')]]
    ]) {
      const source = await readFile(join('scripts/macos', helper), 'utf8')
      const copy = join(home, helper)
      await writeFile(
        copy,
        source
          .replace(/^export PATH=.*$/m, 'export PATH="$FIXTURE_TOOLS:$PATH"')
          .replace(
            /\/usr\/(?:bin|sbin|libexec)\/(uname|PlistBuddy|lipo|ditto|codesign|xcrun|hdiutil|spctl|shasum)\b/g,
            '$1'
          )
      )
      for (const missing of ['', ...slices]) {
        const verified = missing ? slices.slice(0, slices.indexOf(missing)) : slices
        await assert.rejects(
          run('/bin/bash', [copy, ...args], {
            env: {
              ...env,
              FIXTURE_BUNDLE: bundle,
              FIXTURE_MISSING_SLICE: missing,
              TMPDIR: home
            }
          }),
          (error) => {
            assert.equal(error.code, missing ? 1 : 42, `${helper}: ${error.stderr}`)
            assert.equal(error.stdout.trim(), verified.map((slice) => `verified ${slice}`).join('\n'))
            return true
          }
        )
      }
    }
  }
)

test(
  'macOS builds distinct universal Mach-O executables with the native toolchain',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    const temp = await scratch(t)
    const source = join(temp, 'cli.c')
    const binary = join(temp, 'storybench')
    const output = join(temp, 'unsigned build')
    await writeFile(
      source,
      '#include <stdio.h>\nint main(void) { puts("native CLI fixture"); return 0; }\n'
    )
    await run('/usr/bin/clang', [
      '-arch',
      'arm64',
      '-arch',
      'x86_64',
      '-mmacosx-version-min=11.0',
      source,
      '-o',
      binary
    ])
    await run('/bin/bash', ['scripts/macos/build-app.sh', '--binary', binary, '--output', output])
    const bundle = join(output, appName)
    const { stdout } = await run('/usr/libexec/PlistBuddy', [
      '-c',
      'Print :CFBundleExecutable',
      plist(bundle)
    ])
    assert.equal(stdout.trim(), menuName)
    const menuFile = await lstat(menu(bundle))
    const cliFile = await lstat(cli(bundle))
    assert.notEqual(menuFile.ino, cliFile.ino)
    for (const executable of [menu(bundle), cli(bundle)]) {
      for (const arch of ['arm64', 'x86_64']) {
        await run('/usr/bin/lipo', [executable, '-verify_arch', arch])
      }
    }
    assert.equal((await run(cli(bundle), [])).stdout.trim(), 'native CLI fixture')
  }
)

async function freePort() {
  const listener = createServer()
  await new Promise((ok, fail) => listener.once('error', fail).listen(0, '127.0.0.1', ok))
  const { port } = listener.address()
  await new Promise((ok) => listener.close(ok))
  return port
}

async function verifyInstalledServer(t, launcher, env) {
  const root = join(env.HOME, 'Storybench')
  const port = await freePort()
  const args = ['--root', root, '--port', String(port)]
  const probe = async () =>
    (await run(launcher, ['probe', ...args], { env, encoding: 'utf8' })).stdout.trim()
  assert.equal(await probe(), 'start')
  const server = spawn(launcher, ['serve', ...args, '--shutdown-on-stdin-close'], {
    env,
    stdio: ['pipe', 'ignore', 'inherit']
  })
  t.after(() => server.kill())
  const done = once(server, 'exit')
  const url = `http://127.0.0.1:${port}`
  let identity
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      identity = await (await fetch(url + '/api/identity')).json()
      break
    } catch {
      await delay(100)
    }
  }
  assert.equal(await (await fetch(url)).status, 200)
  assert.equal(identity?.app, 'storybench-next')
  assert.equal(await probe(), 'open')
  server.stdin.end()
  assert.deepEqual(await done, [0, null])
}

const signedDmg = process.env.STORYBENCH_TEST_MACOS_DMG
test(
  'macOS installs and runs the signed download under a disposable home',
  {
    skip: process.platform !== 'darwin' || !signedDmg,
    timeout: 180_000
  },
  async (t) => {
    const home = await scratch(t)
    const env = { HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }
    const launcher = join(home, '.local/bin/storybench-next')
    const installFrom = async (image, action) => {
      const mount = join(home, 'mounted')
      await mkdir(mount)
      await run('/usr/bin/hdiutil', [
        'attach',
        '-nobrowse',
        '-readonly',
        '-mountpoint',
        mount,
        resolve(image)
      ])
      try {
        const candidate = join(mount, appName)
        const helper = join(resources(candidate), 'scripts/install-macos.sh')
        return await action(helper, candidate)
      } finally {
        await run('/usr/bin/hdiutil', ['detach', mount])
        await rm(mount, { recursive: true })
      }
    }
    await run('/bin/bash', [
      'scripts/macos/verify-release.sh',
      signedDmg,
      process.env.STORYBENCH_TEST_MACOS_TEAM,
      process.env.STORYBENCH_TEST_MACOS_SHA256
    ])
    const previous = process.env.STORYBENCH_TEST_MACOS_PREVIOUS_DMG
    await installFrom(previous || signedDmg, (helper, app) =>
      run('/bin/bash', [helper, '--install-app', app], { env })
    )
    if (previous) {
      await verifyInstalledServer(t, launcher, env)
      const app = join(home, 'Applications', appName)
      const helper = join(resources(app), 'scripts/install-macos.sh')
      await installFrom(signedDmg, async (_, candidate) => {
        const { stdout } = await run(
          '/usr/libexec/PlistBuddy',
          ['-c', 'Print :StorybenchReleaseVersion', plist(candidate)],
          { encoding: 'utf8' }
        )
        await run('/bin/bash', [helper, '--update-app', app, candidate, stdout.trim()], { env })
      })
    }
    await verifyInstalledServer(t, launcher, env)
    await install(env, ['--uninstall'])
    await assert.rejects(lstat(launcher), { code: 'ENOENT' })
    assert.ok((await lstat(join(home, 'Storybench'))).isDirectory())
  }
)
