// The desktop app owns one server. Terminal and MCP instances never listen
// on the desktop control socket, so quitting here cannot stop either of them.
import { fork, spawn } from 'node:child_process'
import { lstatSync, mkdirSync, unlinkSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { probe } from '../../lib/instance.js'
import { openLocal, rootPath } from '../../lib/platform.js'

const base = join(homedir(), '.local/share/storybench-next')
const socket = join(base, 'desktop.sock')
const root = rootPath()
const port = Number(process.env.SC_DEV_PORT ?? 4716)
const action = process.argv[2] || 'open'

function remote(command) {
  return new Promise((resolve, reject) => {
    const stat = lstatSync(socket, { throwIfNoEntry: false })
    if (!stat) return resolve(false)
    if (!stat.isSocket() || stat.uid !== process.getuid()) throw Error('Unexpected file at ' + socket)
    const client = createConnection(socket)
    client.setTimeout(8000, () => client.destroy(Error('Storybench is busy. Please try again.')))
    client.on('connect', () => client.write(command + '\n'))
    client.on('data', (data) =>
      data.toString() === 'ok' ? resolve(true) : reject(Error(data.toString()))
    )
    client.on('error', (error) => {
      if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT') {
        // Only discard the original, abandoned socket after an unclean exit.
        if (lstatSync(socket, { throwIfNoEntry: false })?.ino === stat.ino) unlinkSync(socket)
        resolve(false)
      } else reject(error)
    })
    client.on('close', () => reject(Error('Lost connection to Storybench.')))
  })
}

async function serve() {
  process.umask(0o077)
  const { start } = await import('../../lib/server.js')
  const { url, server } = await start(root, port)
  let tray
  const control = createServer((client) => {
    client.on('error', () => {})
    client.setTimeout(5000, () => client.destroy())
    client.once('data', (data) => {
      const command = data.toString().trim()
      if (command === 'quit') {
        client.setTimeout(0)
        return quit(() => client.end('ok'))
      }
      if (command === 'ping') return client.end('ok')
      if (command !== 'library') return client.end('Unknown command')
      openLocal(root).then(
        () => client.end('ok'),
        (error) => client.end(error.message)
      )
    })
  })
  function quit(done) {
    control.close()
    tray?.kill()
    server.close(done)
  }
  await new Promise((ok, fail) => control.once('error', fail).listen(socket, ok))
  process.once('SIGINT', () => quit())
  process.once('SIGTERM', () => quit())
  tray = spawn('/usr/bin/python', ['-IBu', join(import.meta.dirname, 'tray.py')], {
    stdio: ['pipe', 'pipe', 'inherit']
  })
  tray.on('error', () => console.error('Install python-gobject for the Storybench tray icon.'))
  createInterface({ input: tray.stdout }).on('line', (command) => {
    if (command === 'quit') quit()
    else if (command === 'open' || command === 'library')
      openLocal(command === 'open' ? url : root).catch(console.error)
  })
  process.send('ready')
  process.disconnect()
}

function launch() {
  return new Promise((resolve, reject) => {
    const child = fork(import.meta.filename, ['serve'], {
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    })
    child.on('error', reject)
    child.on('exit', () => reject(Error('Storybench could not start.')))
    child.once('message', (status) => {
      if (status.error) return reject(Error(status.error))
      child.unref()
      resolve()
    })
  })
}

async function main() {
  if (action === 'serve' && process.send) return serve()
  if (action === 'quit') return remote('quit')
  if (action === 'library') {
    if (!(await remote('library'))) {
      mkdirSync(root, { recursive: true })
      await openLocal(root)
    }
    return
  }
  if (action !== 'open') throw Error('Expected open, library or quit.')
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid desktop port.')
  if ((await probe(root, port)) === 'start') {
    mkdirSync(base, { recursive: true, mode: 0o700 })
    if (Buffer.byteLength(socket) > 107) throw Error('Home directory path too long for desktop socket.')
    if (await remote('ping'))
      throw Error(
        'A different Storybench desktop session is active. Quit it before opening this library.'
      )
    await launch()
  }
  await openLocal('http://127.0.0.1:' + port)
}
try {
  await main()
} catch (error) {
  console.error(error.message)
  if (process.send) process.send({ error: error.message }, () => process.exit(1))
  else
    spawn('notify-send', ['Storybench Next', error.message], { stdio: 'ignore' }).on('error', () => {})
  process.exitCode = 1
}
