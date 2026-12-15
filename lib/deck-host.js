import http from 'node:http'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { check, checkedPath } from './storage-files.js'

// Pin the two unmodified scripts shipped by the supported presentation engines.
// Never grant arbitrary draft JS the privileges of the Storybench UI.
const engine = new Map([
  ['deck.js', 'a7f98927726184236965b5fd36ed2814adb43322d148485dd2694e8464694ffc'],
  ['presenter.js', '5a27b1d43ce661c5901bdc3e1a38100ea5a9c5cd677b45b4323cd5b8fff56ff1']
])
const bridge = await readFile(new URL('./deck-bridge.js', import.meta.url), 'utf8')
const invalid =
  'Use an offline presentation built by the supported slide plugin. Other decks can be reviewed as PDFs.'
export const isDeckPath = (name) => /^Drafts\/Slides\/[^/]+\/index\.html$/.test(name)

export function deckFiles(project, id) {
  const entry = project.files.find((f) => f.id === id)
  check(entry && isDeckPath(entry.path), 'Select an interactive slide draft', 404)
  const folder = entry.path.slice(0, -'index.html'.length)
  return { folder, files: project.files.filter((f) => f.path.startsWith(folder)) }
}

async function source(base, name) {
  const target = checkedPath(base, name)
  const info = await lstat(target)
  check(info.isFile() && info.size <= 16 * 1024 * 1024, invalid)
  return readFile(target)
}

async function runtime(base) {
  const scripts = new Map()
  for (const [name, hash] of engine) {
    // Git on Windows can check out the engine with CRLF line endings.
    const bytes = (await source(base, name)).toString('utf8').replaceAll('\r\n', '\n')
    check(createHash('sha256').update(bytes).digest('hex') === hash, invalid)
    scripts.set(name, bytes)
  }
  return scripts
}

// Review and publishing accept the same decks: a supported plugin build
// with its unmodified engine, presenter window and registered dependencies.
export async function verifyDeck(root, project, fileId) {
  const { folder, files } = deckFiles(project, fileId)
  const relative = project.folder + '/' + folder.slice(0, -1)
  const base = checkedPath(root, relative)
  const allowed = new Set(files.map((f) => f.path.slice(folder.length)))
  check(
    ['deck.js', 'presenter.js', 'presenter.html'].every((name) => allowed.has(name)),
    invalid
  )
  return { relative, allowed, scripts: await runtime(base) }
}

// One capability per reviewed version. No API, directory listings, library
// credentials or arbitrary scripts on the presentation origin.
export async function createDeckHost(store, send, parent = null) {
  const sessions = new Map()
  let origin
  const server = http.createServer(async (req, res) => {
    try {
      check(
        'http://' + req.headers.host === origin && ['GET', 'HEAD'].includes(req.method),
        'Unavailable'
      )
      const url = new URL(req.url, origin)
      const [, token, ...parts] = url.pathname.split('/')
      const session = sessions.get(token)
      check(url.origin === origin && session, 'Unavailable')
      const name = decodeURIComponent(parts.join('/'))
      const { relative, scripts } = session
      const base = checkedPath(store.root, relative)
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Referrer-Policy', 'no-referrer')
      res.setHeader('Cross-Origin-Resource-Policy', 'same-site')
      res.setHeader('X-DNS-Prefetch-Control', 'off')
      const page = name === 'index.html' || name === 'presenter.html'
      res.setHeader(
        'Content-Security-Policy',
        page
          ? "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; media-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors " +
              (parent || "'none'")
          : "default-src 'none'; sandbox; frame-ancestors 'none'"
      )
      if (scripts.has(name)) {
        res.setHeader('Content-Type', 'text/javascript')
        return res.end(scripts.get(name))
      }
      if (page) {
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        const html = await source(base, name)
        return res.end(
          name === 'index.html' && parent
            ? html
                .toString('utf8')
                .replace('</head>', '<script defer src="storybench-bridge.js"></script></head>')
            : html
        )
      }
      check(
        session.allowed.has(name) &&
          /\.(?:css|png|jpe?g|webp|gif|svg|avif|mp4|mov|m4v|webm|mp3|ogg|wav|m4a|vtt|woff2?|otf|ttf)$/i.test(
            name
          ),
        'Unavailable'
      )
      const file = checkedPath(base, name)
      check((await lstat(file)).isFile(), 'Unavailable')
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
      const { relative, allowed, scripts } = await verifyDeck(store.root, project, fileId)
      if (parent) scripts.set('storybench-bridge.js', bridge.replace('__STORYBENCH_ORIGIN__', parent))
      const token = randomBytes(24).toString('hex')
      if (sessions.size >= 128) sessions.delete(sessions.keys().next().value)
      sessions.set(token, { relative, scripts, allowed })
      return { url: origin + '/' + token + '/index.html' }
    }
  }
}
