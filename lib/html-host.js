import http from 'node:http'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { check } from './storage-files.js'
import { htmlFolder } from './html-folder.js'

// Unlike the deck player, these pages can run arbitrary scripts. Give each
// document an opaque origin even when opened directly in another browser tab.
export async function createHtmlHost(store, send, parent) {
  const sessions = new Map()
  let origin
  const server = http.createServer(async (req, res) => {
    try {
      check('http://' + req.headers.host === origin && ['GET', 'HEAD'].includes(req.method))
      const url = new URL(req.url, origin)
      const [, token, ...parts] = url.pathname.split('/')
      const session = sessions.get(token)
      check(url.origin === origin && session)
      const name = decodeURIComponent(parts.join('/'))
      const fileId = session.files.get(name)
      check(fileId)
      // Recheck the manifest and reject links or renamed paths on every read.
      const file = await store.path(session.projectId, fileId)
      check(file === path.join(session.folder, name))
      const scope = origin + '/' + token + '/'
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('X-DNS-Prefetch-Control', 'off')
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Referrer-Policy', 'no-referrer')
      // Modules, fonts and fetch() use CORS from the sandbox's null origin.
      res.setHeader('Access-Control-Allow-Origin', 'null')
      res.setHeader(
        'Content-Security-Policy',
        [
          'sandbox allow-scripts',
          "default-src 'none'",
          `script-src ${scope} 'unsafe-inline' 'wasm-unsafe-eval' blob: data:`,
          `style-src ${scope} 'unsafe-inline' data:`,
          `img-src ${scope} data: blob:`,
          `media-src ${scope} data: blob:`,
          `font-src ${scope} data:`,
          `connect-src ${scope} data: blob:`,
          'worker-src blob:',
          `base-uri ${scope}`,
          "form-action 'none'",
          `frame-ancestors ${parent}`
        ].join('; ')
      )
      return await send(req, res, file)
    } catch {
      if (res.headersSent) return res.destroy()
      res.writeHead(404).end()
    }
  })
  await new Promise((ok, fail) => {
    server.once('error', fail)
    server.listen(0, '127.0.0.1', ok)
  })
  origin = 'http://127.0.0.1:' + server.address().port
  return {
    origin,
    close() {
      server.close()
      server.closeAllConnections()
      sessions.clear()
    },
    async open(projectId, fileId) {
      const project = await store.get(projectId)
      const entry = project.files.find((f) => f.id === fileId)
      check(
        entry && /\.html?$/i.test(entry.name) && !/^Drafts\/Slides\//i.test(entry.path),
        'Choose an HTML asset.',
        404
      )
      const files = new Map([[entry.name, fileId]])
      // A loose page must not be able to read an entire collection. Only
      // include siblings and descendants when the page has its own folder.
      const bundle = htmlFolder(entry)
      if (bundle) {
        const prefix = bundle + '/'
        for (const f of project.files)
          if (f.path.startsWith(prefix)) files.set(f.path.slice(prefix.length), f.id)
      }
      const folder = path.join(store.root, project.folder, path.posix.dirname(entry.path))
      const token = randomBytes(24).toString('hex')
      if (sessions.size >= 128) sessions.delete(sessions.keys().next().value)
      sessions.set(token, { projectId, folder, files })
      return { url: origin + '/' + token + '/' + encodeURIComponent(entry.name) }
    }
  }
}
