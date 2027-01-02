import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  lstat,
  readlink,
  rename,
  rm,
  stat,
  symlink
} from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'

const exec = promisify(execFile)
const repo = resolve(import.meta.dirname, '..')
const target = resolve(process.env.CARGO_TARGET_DIR || join(repo, 'target'))
const binaryOverride = process.env.STORYBENCH_BIN
const binary = resolve(binaryOverride || join(target, 'release/storybench'))
const archive = process.env.STORYBENCH_TEST_ARCHIVE && resolve(process.env.STORYBENCH_TEST_ARCHIVE)
const skip =
  process.platform !== 'linux'
    ? 'requires Linux'
    : process.getuid() === 0
      ? 'requires a non-root account'
      : !archive && !binaryOverride && !existsSync(binary)
        ? 'requires cargo build --locked --release --bin storybench'
        : false

async function until(check) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await check()) return
    await sleep(30)
  }
  assert.fail('Timed out waiting for the desktop session')
}

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'storybench $-'))
  const pkg = join(home, 'package')
  const base = join(home, '.local/share/storybench-next')
  const launcher = join(home, '.local/bin/storybench-next')
  const desktopPath = join(base, 'current/scripts/linux/desktop.py')
  const root = join(home, 'Test library')
  const children = []
  const env = {
    PATH: home + ':/usr/bin:/bin',
    HOME: home,
    TMPDIR: home,
    XDG_DATA_HOME: join(home, 'Desktop data'),
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=' + join(home, 'no-bus'),
    STORYBENCH_ROOT: root
  }
  const run = (tool, args, extraEnv = {}, timeout = 20_000) =>
    exec(tool, args, { env: { ...env, ...extraEnv }, timeout })
  const install = (...args) => run('/bin/bash', [join(pkg, 'install.sh'), ...args])
  const desktop = (...args) => run('/usr/bin/python3', ['-IB', desktopPath, ...args])

  t.after(async () => {
    try {
      if (existsSync(desktopPath)) await desktop('quit')
    } finally {
      for (const { child, done } of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill()
        await done
      }
      await rm(home, { recursive: true, force: true })
    }
  })

  const sockets = [createServer(), createServer()]
  let ports
  try {
    for (const socket of sockets) {
      await new Promise((ok, fail) => socket.once('error', fail).listen(0, '127.0.0.1', ok))
    }
    ports = sockets.map((socket) => socket.address().port)
  } finally {
    await Promise.all(sockets.map((socket) => new Promise((ok) => socket.close(ok))))
  }
  const [port, otherPort] = ports
  env.SC_DEV_PORT = String(port)
  await mkdir(pkg)
  if (archive) {
    await run('tar', ['-xzf', archive, '-C', pkg])
  } else {
    await exec(
      '/bin/bash',
      [
        '-euo',
        'pipefail',
        '-c',
        'source scripts/linux/payload.sh; native_binary=$1; version=$(package_version "$PWD"); stage_source "$PWD" "$2"',
        'stage',
        binary,
        pkg
      ],
      { cwd: repo }
    )
  }
  async function script(name, contents) {
    await writeFile(join(home, name), '#!/bin/bash\n' + contents + '\n', { mode: 0o700 })
  }
  await script('notify-send', 'exit 0')
  await script('xdg-open', 'echo "$1" >> "$HOME/opened"')
  for (const tool of ['node', 'npm', 'cargo']) {
    await script(tool, 'echo "Unexpected build tool during prebuilt installation: $0" >&2; exit 97')
  }

  const probe = async (library = root) =>
    (
      await run(join(pkg, 'storybench'), ['probe', '--root', library, '--port', String(port)])
    ).stdout.trim()
  const opened = async () => {
    try {
      return (await readFile(join(home, 'opened'), 'utf8')).trim().split('\n').filter(Boolean)
    } catch (error) {
      if (error.code === 'ENOENT') return []
      throw error
    }
  }
  async function cli(library) {
    const child = spawn(launcher, ['serve', '--root', library, '--port', String(port)], {
      env,
      stdio: 'ignore'
    })
    const done = once(child, 'exit')
    children.push({ child, done })
    await until(async () => (await probe(library)) === 'open')
    return async () => {
      child.kill()
      await done
    }
  }
  return {
    home,
    pkg,
    base,
    launcher,
    desktopPath,
    root,
    otherPort,
    desktop,
    install,
    run,
    probe,
    opened,
    cli,
    url: 'http://127.0.0.1:' + port,
    app: join(env.XDG_DATA_HOME, 'applications/storybench-next.desktop')
  }
}

test('Arch application menu, staged update, repair and safe uninstall', { skip }, async (t) => {
  const { base, app, launcher, pkg, root, url, run, install, desktop, probe, opened } = await fixture(t)
  await install()
  await install('--verify')
  const entry = join(base, 'current/storybench')
  assert.equal(await readlink(launcher), entry)
  const { stdout } = await run(launcher, ['help'])
  assert.match(stdout, /\bmcp\b/)
  assert.match(stdout, /\bframe\b/)
  const old = await readlink(join(base, 'current'))
  assert.match(old, /^release-4\.0\.0\./)
  assert.equal(
    (await readFile(join(base, old, '.storybench-release'), 'utf8')).trim(),
    'storybench-next:' + join(base, old)
  )
  for (const path of ['bin/storybench.js', 'lib/server.js', 'lib/store.js']) {
    await assert.rejects(lstat(join(base, old, path)), { code: 'ENOENT' })
  }
  assert.match(await readFile(app, 'utf8'), /Actions=Library;Quit;/)
  assert.equal(await probe(), 'open')
  if (spawnSync('gio', ['version']).status === 0) await run('gio', ['launch', app])
  else await desktop()
  await desktop('library')
  await until(async () => (await opened()).length === 3)
  assert.deepEqual((await opened()).sort(), [url, url, root].sort())

  // An in-app update moves current while the older desktop process keeps serving.
  await run('/bin/bash', [join(pkg, 'install.sh'), '--no-open'], { STORYBENCH_STAGE_UPDATE: '1' })
  const updated = await readlink(join(base, 'current'))
  assert.notEqual(updated, old)
  assert.equal(await probe(), 'open')
  await desktop('quit')
  assert.equal(await probe(), 'start')

  // Verify detects missing static assets even when the executable can print help.
  await rm(join(base, updated, 'node_modules/lucide/dist/umd/lucide.min.js'))
  await assert.rejects(install('--verify'), /Incomplete Storybench runtime/)
  await install('--no-open')
  assert.equal(await probe(), 'start')

  // The legacy managed launcher can be replaced during a manual upgrade.
  await rm(launcher)
  await symlink(join(base, 'current/bin/storybench.js'), launcher)
  await install()
  assert.equal(await readlink(launcher), entry)
  assert.equal(await probe(), 'open')

  await mkdir(join(base, old, '.storybench'))
  await rm(app)
  await writeFile(app, 'unrelated')
  await assert.rejects(install('--uninstall'), /Preserving unrelated desktop/)
  assert.equal(await readFile(app, 'utf8'), 'unrelated')
  await rm(app)
  await install('--no-open')
  assert.equal(await probe(), 'start')
  await install()
  await run('/bin/bash', [join(base, 'current/scripts/install-arch.sh'), '--uninstall'])
  assert.equal(await probe(), 'start')
  for (const path of [app, join(base, 'current'), launcher]) {
    await assert.rejects(lstat(path), { code: 'ENOENT' })
  }
  assert((await stat(join(base, old, '.storybench'))).isDirectory())
  assert((await stat(join(root, '.storybench'))).isDirectory())
})

test(
  'desktop reuses the same CLI library and leaves other CLI sessions running',
  { skip },
  async (t) => {
    const { home, root, url, install, desktop, probe, cli, opened } = await fixture(t)
    await install('--no-open')
    const stop = await cli(root)
    await desktop()
    await desktop('quit')
    assert.equal(await probe(), 'open')
    await stop()
    const other = join(home, 'Other')
    const stopOther = await cli(other)
    await assert.rejects(desktop(), /Port .* busy/)
    await desktop('quit')
    assert.equal(await probe(other), 'open')
    await until(async () => (await opened()).length === 1)
    assert.deepEqual(await opened(), [url])
    await stopOther()
  }
)

test('concurrent menu launches share one desktop session', { skip }, async (t) => {
  const { url, root, otherPort, run, install, desktop, desktopPath, probe, opened } = await fixture(t)
  await install('--no-open')
  await Promise.all([desktop(), desktop()])
  await until(async () => (await opened()).length === 2)
  assert.deepEqual(await opened(), [url, url])
  const other = { SC_DEV_PORT: String(otherPort), STORYBENCH_ROOT: root + ' other' }
  await assert.rejects(
    run('/usr/bin/python3', ['-IB', desktopPath], other),
    /A different Storybench desktop session is active/
  )
  await desktop('quit')
  assert.equal(await probe(), 'start')
})

test('managed desktop waits for its server through a slow startup', { skip }, async (t) => {
  const { base, url, run, install, desktop, desktopPath, probe, opened } = await fixture(t)
  await install('--no-open')
  const installed = join(base, 'current/storybench')
  await rename(installed, installed + '.native')
  // Hold the listener past both former startup deadlines, like plugin refresh before HTTP starts.
  await writeFile(
    installed,
    `#!/usr/bin/python3 -IB
import os, select, socket, sys

if sys.argv[1] == "serve":
    port = int(sys.argv[sys.argv.index("--port") + 1])
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", port))
        listener.listen()
        if select.select([sys.stdin], [], [], 36)[0]:
            sys.exit("Startup was interrupted")
native = __file__ + ".native"
os.execv(native, [native, *sys.argv[1:]])
`,
    { mode: 0o755 }
  )
  await run('/usr/bin/python3', ['-IB', desktopPath], {}, 60_000)
  assert.equal(await probe(), 'open')
  await until(async () => (await opened()).length === 1)
  assert.deepEqual(await opened(), [url])
  await desktop('quit')
  assert.equal(await probe(), 'start')
})

test('tray registers on a private session bus and drives the desktop server', { skip }, async (t) => {
  if (
    spawnSync('dbus-run-session', [
      '--',
      '/usr/bin/python3',
      '-IBc',
      'from gi.repository import Gio, GLib'
    ]).status !== 0
  )
    return t.skip('requires dbus-run-session and python-gobject')
  const { url, root, run, desktopPath, install, probe, opened } = await fixture(t)
  await install('--no-open')
  await run('dbus-run-session', [
    '--',
    '/usr/bin/python3',
    '-IBc',
    `
import os, subprocess, sys
from gi.repository import Gio, GLib
bus = Gio.bus_get_sync(Gio.BusType.SESSION)
loop = GLib.MainLoop()
watcher = "org.kde.StatusNotifierWatcher"
menu = "com.canonical.dbusmenu"
item = "org.kde.StatusNotifierItem"
seen = []
def register(bus,sender,path,interface,method,params,invocation):
    seen.append(params.unpack()[0])
    invocation.return_value(None)
    loop.quit()
info = Gio.DBusNodeInfo.new_for_xml(f'<node><interface name="{watcher}"><method name="RegisterStatusNotifierItem"><arg type="s" direction="in"/></method></interface></node>')
bus.register_object('/StatusNotifierWatcher',info.interfaces[0],register,None,None)
subprocess.run(sys.argv[1:], check=True)
Gio.bus_own_name_on_connection(bus,watcher,Gio.BusNameOwnerFlags.NONE,None,None)
GLib.timeout_add_seconds(5,loop.quit)
loop.run()
assert len(seen)==1, seen
def call(path,interface,method,signature,values):
    return bus.call_sync(seen[0],path,interface,method,GLib.Variant(signature,values),None,Gio.DBusCallFlags.NONE,3000).unpack()
labels = call('/MenuBar',menu,'GetLayout','(iias)',(0,-1,[]))[1][2]
assert [row[1]['label'] for row in labels]==['Open Storybench','Show Library','Quit'], labels
props = call('/StatusNotifierItem','org.freedesktop.DBus.Properties','GetAll','(s)',(item,))[0]
assert props['Status']=='Active' and os.path.isfile(props['IconName']), props
assert len(props['IconPixmap'][0][2]) == 34*34*4
for index in [1,2,3]:
    call('/MenuBar',menu,'Event','(isvu)',(index,'clicked',GLib.Variant('i',0),0))
`,
    '/usr/bin/python3',
    '-IB',
    desktopPath
  ])
  await until(async () => (await probe()) === 'start')
  await until(async () => (await opened()).length === 3)
  assert.deepEqual((await opened()).sort(), [url, url, root].sort())
})
