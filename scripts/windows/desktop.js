import { windowsUpdate } from './update.js'
import { probe } from '../../lib/instance.js'
import { openLocal, rootPath } from '../../lib/platform.js'
import { start } from '../../lib/server.js'

// Only the tray that launched a server can close it. A second launch can
// reopen an existing library, including one managed by the CLI.
const root = rootPath()
const port = 4716
const url = 'http://127.0.0.1:' + port
try {
  const reuse = (await probe(root, port)) === 'open'
  if (!reuse) {
    const { server } = await start(root, port, undefined, {
      install: windowsUpdate,
      shutdown() {
        process.stdin.destroy()
        stop()
      }
    })
    const stop = () => {
      server.close()
      server.closeAllConnections()
    }
    process.stdin.once('end', stop).resume()
    if (process.stdin.readableEnded) stop()
  }
  if (!process.argv.includes('--no-open')) {
    await openLocal(url).catch(() => console.error('Open ' + url + ' in your browser.'))
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
