import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, readFile, lstat, readlink, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { start } from '../lib/server.js'
import { probe } from '../lib/instance.js'

const exec = promisify(execFile)
const linux = process.platform === 'linux'
const launcher = resolve('scripts/linux/desktop.js')

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'storybench $-'))
  const server = createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  const root = join(home, 'Test library')
  const env = {
    PATH: home + ':' + dirname(process.execPath) + ':/usr/bin:/bin',
    HOME: home,
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=' + join(home, 'no-bus'),
    SC_DEV_PORT: String(port),
    STORYBENCH_ROOT: root
  }
  async function script(name, contents) {
    await writeFile(join(home, name), '#!/bin/bash\n' + contents + '\n', { mode: 0o700 })
  }
  await script('notify-send', 'exit 0')
  await script('xdg-open', 'echo "$1" >> "$HOME/opened"')
  // Reuse dependencies from this checkout. No network or changes to the real installation.
  await script('npm', 'ln -s "$OLDPWD/node_modules" node_modules')
  const run = (tool, ...args) => exec(tool, args, { env, timeout: 20000 })
  const desktop = (...args) => run(process.execPath, launcher, ...args)
  t.after(async () => {
    await desktop('quit').catch(() => {})
    await rm(home, { recursive: true, force: true })
  })
  return { home, port, root, run, desktop }
}

test(
  'Arch application menu, updates without a tray, and safe uninstall',
  { skip: !linux || process.getuid() === 0 },
  async (t) => {
    const { home, port, root, run, desktop } = await fixture(t)
    const install = (...args) => run('./install.sh', ...args)
    const base = join(home, '.local/share/storybench-next')
    const app = join(home, '.local/share/applications/storybench-next.desktop')
    await install()
    await install('--verify')
    const old = await readlink(join(base, 'current'))
    // The launcher can print --help even when the server cannot start.
    await rm(join(base, old, 'node_modules'))
    await assert.rejects(install('--verify'), /Cannot load the Storybench runtime/)
    assert.match(await readFile(app, 'utf8'), /Actions=Library;Quit;/)
    assert.equal(await probe(root, port), 'open')
    if (spawnSync('gio', ['version']).status === 0) await run('gio', 'launch', app)
    else await desktop()
    await desktop('library')
    const opened = join(home, 'opened')
    for (let i = 0; i < 60 && (await readFile(opened, 'utf8')).trim().split('\n').length < 3; i++)
      await sleep(20)
    const url = 'http://127.0.0.1:' + port
    assert.deepEqual((await readFile(opened, 'utf8')).trim().split('\n').sort(), [url, url, root].sort())
    await install('--no-open')
    assert.equal(await probe(root, port), 'start')
    assert.notEqual(await readlink(join(base, 'current')), old)
    await mkdir(join(base, old, '.storybench'))
    await rm(app)
    await writeFile(app, 'unrelated')
    await assert.rejects(install('--uninstall'), /Preserving unrelated desktop/)
    assert.equal(await readFile(app, 'utf8'), 'unrelated')
    await rm(app)
    await install()
    await install('--uninstall')
    assert.equal(await probe(root, port), 'start')
    for (const path of [app, join(base, 'current'), join(home, '.local/bin/storybench-next')])
      await assert.rejects(lstat(path), { code: 'ENOENT' })
    assert((await stat(join(base, old, '.storybench'))).isDirectory())
    assert((await stat(join(root, '.storybench'))).isDirectory())
  }
)

test(
  'desktop reuses the same CLI library and refuses to open or stop other libraries',
  { skip: !linux },
  async (t) => {
    const { home, port, root, desktop } = await fixture(t)
    const { server } = await start(root, port)
    t.after(() => server.close())
    await desktop()
    await desktop('quit')
    assert.equal(await probe(root, port), 'open')
    await new Promise((resolve) => server.close(resolve))
    const other = await start(join(home, 'Other'), port)
    t.after(() => other.server.close())
    await assert.rejects(desktop(), /Port .* busy/)
    await desktop('quit')
    assert.equal(await probe(join(home, 'Other'), port), 'open')
    assert.equal((await readFile(join(home, 'opened'), 'utf8')).trim(), 'http://127.0.0.1:' + port)
  }
)

test(
  'tray registers on a private session bus and drives the desktop server',
  { skip: !linux },
  async (t) => {
    if (
      spawnSync('dbus-run-session', [
        '--',
        '/usr/bin/python',
        '-IBc',
        'from gi.repository import Gio, GLib'
      ]).status !== 0
    )
      return t.skip('requires dbus-run-session and python-gobject')
    const { home, port, root, run } = await fixture(t)
    await run(
      'dbus-run-session',
      '--',
      '/usr/bin/python',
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
      process.execPath,
      launcher
    )
    for (let i = 0; i < 60 && (await probe(root, port)) === 'open'; i++) await sleep(20)
    assert.equal(await probe(root, port), 'start')
    const url = 'http://127.0.0.1:' + port
    assert.deepEqual(
      (await readFile(join(home, 'opened'), 'utf8')).trim().split('\n').sort(),
      [url, url, root].sort()
    )
  }
)
