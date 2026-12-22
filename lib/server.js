import { browserArcs } from './arc-flow.js'
import { readPostures, changePosture } from './postures.js'
import { readStoryOptions } from './arc-store.js'
import http from 'node:http'
import { createReadStream } from 'node:fs'
import { stat, statfs } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { pipeline } from 'node:stream/promises'
import { createHash, randomUUID } from 'node:crypto'
import { detachedUploads } from './storage-style.js'
import { createDeckHost, deckFiles, isDeckPath } from './deck-host.js'
import { createHtmlHost } from './html-host.js'
import { deckArchive } from './deck-archive.js'
import { Store } from './store.js'
import { purgeInbox, stageInbox } from './inbox.js'
import { managedInstallation, updateService } from './updates.js'
import { chatService } from './chat.js'
import { canvaService } from './canva.js'
import { connections } from './agents.js'
import { openLocal, pickFiles, runtimeEnv } from './platform.js'
import { planImport } from './source-import.js'
import { pdfImage, pdfPages } from './review-pdf.js'
const base = fileURLToPath(new URL('../', import.meta.url))
const assets = {
  'lucide.js': 'node_modules/lucide/dist/umd/lucide.min.js',
  'templates.js': 'lib/templates.js',
  'arc-choice.js': 'lib/arc-choice.js'
}
for (const f of ['inter', 'manrope'])
  assets[f + '.woff2'] =
    'node_modules/@fontsource-variable/' + f + '/files/' + f + '-latin-wght-normal.woff2'
const types = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.woff': 'font/woff',
  '.otf': 'font/otf',
  '.ttf': 'font/ttf',
  '.avif': 'image/avif',
  '.woff2': 'font/woff2',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/plain',
  '.vtt': 'text/vtt',
  '.srt': 'text/plain'
}
function check(ok, msg = 'Invalid request', status = 400) {
  if (!ok) throw Object.assign(Error(msg), { status })
}
const json = (res, x) => {
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify(x))
}
function attachment(name) {
  return (
    "attachment; filename*=UTF-8''" +
    encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16))
  )
}
export async function send(req, res, file, userFile = false, download = false) {
  const ext = path.extname(file).toLowerCase(),
    { size } = await stat(file)
  let type = types[ext] || 'application/octet-stream'
  if (userFile) {
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
    if (download || !(/^(image|audio|video)\//.test(type) || type === 'text/plain')) {
      res.setHeader('Content-Disposition', attachment(path.basename(file)))
      type = 'application/octet-stream'
    }
  }
  res.setHeader('content-type', type)
  res.setHeader('Accept-Ranges', 'bytes')
  const range = req.headers.range
  let start = 0,
    end = size - 1
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range)
    if (!m || (!m[1] && !m[2])) {
      res.writeHead(416)
      return res.end()
    }
    start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]))
    if (m[1] && m[2]) end = Math.min(end, Number(m[2]))
    if (start > end) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + size })
      return res.end()
    }
    res.statusCode = 206
    res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`)
  }
  res.setHeader('Content-Length', end - start + 1)
  if (!size || req.method === 'HEAD') return res.end()
  await pipeline(createReadStream(file, { start, end }), res)
}
// The browser supplies a known length for this multipart upload. Bound it
// before parsing since formData buffers files, unlike the single-file route.
async function htmlFolder(req) {
  const type = req.headers['content-type']
  check(/^multipart\/form-data;/i.test(type), 'Choose an HTML folder.')
  check(
    Number(req.headers['content-length']) <= 128 * 1024 ** 2,
    'For large folders, copy the folder into Assets on disk and choose Refresh.',
    413
  )
  const form = await new Response(req, { headers: { 'Content-Type': type } }).formData()
  const files = form.getAll('files')
  check(
    files.every((file) => file instanceof File),
    'Choose files from one HTML folder.'
  )
  return files
}

async function body(req) {
  const chunks = []
  let n = 0
  for await (const chunk of req) {
    n += chunk.length
    check(n <= 4 * 1024 * 1024, 'Request too large', 413)
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString() || '{}')
}
async function bundle(store, id, ids, res, deck, revision) {
  const project = await store.get(id)
  let prefix = '',
    name = project.folder
  if (deck) {
    check(project.revision === Number(revision), 'The deck changed. Review the file list again.', 409)
    const group = deckFiles(project, deck)
    ids = new Set(group.files.map((f) => f.id))
    prefix = group.folder
    name = path.posix.basename(prefix)
  }
  const files = project.files.filter((f) => ids.has(f.id))
  check(ids.size && files.length === ids.size, 'A selected file is missing')
  const entries = []
  for (const f of files)
    entries.push({ file: await store.path(id, f.id), name: f.path.slice(prefix.length) })
  res.setHeader('Content-Type', 'application/zip')
  res.setHeader('Content-Disposition', attachment(name + '.zip'))
  await pipeline(deckArchive(entries), res)
}
const posters = new Map()
function limiter(limit) {
  const waiting = []
  let active = 0
  return async (task) => {
    if (active >= limit) await new Promise((resolve) => waiting.push(resolve))
    else active++
    try {
      return await task()
    } finally {
      if (waiting.length) waiting.shift()()
      else active--
    }
  }
}
// A batch of first slides must not queue interactive PDF review behind Chromium.
const limited = limiter(3)
const deckThumbnails = limiter(2)
// The same production may appear more than once. Share in-flight renders too.
function cachedPoster(key, render) {
  if (posters.has(key)) return posters.get(key)
  const image = render().catch((error) => {
    if (posters.get(key) === image) posters.delete(key)
    throw error
  })
  if (posters.size >= 64) posters.delete(posters.keys().next().value)
  posters.set(key, image)
  return image
}
async function deckPoster(store, projectId, id, file) {
  const project = await store.get(projectId)
  const draft = project.files.find((f) => f.id === id)
  check(
    draft?.kind === 'draft' && draft.mode === 'slides' && isDeckPath(draft.path) && !draft.retired,
    'Select an active slide deck',
    404
  )
  // Reconciliation advances changedAt for edits anywhere in the deck folder.
  const key = JSON.stringify([file, id, draft.changedAt ?? draft.createdAt])
  return cachedPoster(key, async () => {
    const { deckFrame } = await import('./deck-frame.js')
    return deckFrame(store, projectId, draft)
  })
}
async function poster(file) {
  const { mtimeMs, size } = await stat(file)
  return cachedPoster(JSON.stringify([file, mtimeMs, size]), async () => {
    if (/\.pdf$/i.test(file)) return pdfImage(file, 1, 640)
    check(/\.(mp4|mov|m4v|webm|ogv)$/i.test(file), 'Unsupported video')
    const { stdout } = await promisify(execFile)(
      'ffmpeg',
      [
        '-v',
        'error',
        '-nostdin',
        '-protocol_whitelist',
        'file,pipe',
        '-f',
        /webm$/i.test(file) ? 'matroska' : /ogv$/i.test(file) ? 'ogg' : 'mov',
        '-threads',
        '2',
        '-i',
        file,
        '-frames:v',
        '1',
        '-vf',
        'scale=640:-2',
        '-f',
        'image2pipe',
        '-vcodec',
        'mjpeg',
        'pipe:1'
      ],
      {
        env: runtimeEnv(),
        encoding: 'buffer',
        timeout: 12000,
        maxBuffer: 4 * 1024 ** 2,
        windowsHide: true
      }
    )
    return stdout
  })
}
const fingerprint = (items) => createHash('sha256').update(JSON.stringify(items)).digest('hex')
export async function start(root, port = 0, chatOptions, updateOptions, { picker = pickFiles } = {}) {
  const store = new Store(root)
  const clients = await connections(root)
  const canva = canvaService(store, chatOptions)
  const chats = chatService(store, { ...chatOptions, canva })
  let writes = 0,
    updating = false
  // Files chosen in the native dialog, by one-use token. The browser never
  // supplies a path that Storybench would then remove.
  const picks = new Map()
  const updates = updateService({
    ...updateOptions,
    refreshPlugins: chats.refreshPlugins,
    busy: () => chats.busy() || writes > 0
  })
  let url, decks, html
  const server = http.createServer({ maxHeaderSize: 65536 }, async (req, res) => {
    try {
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('X-DNS-Prefetch-Control', 'off')
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
      res.setHeader(
        'Content-Security-Policy',
        `default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; frame-src ${decks.origin} ${html.origin}`
      )
      check('http://' + req.headers.host === url, 'Local use only', 403)
      const { pathname, searchParams: q } = new URL(req.url, url)
      // The sole cross-site navigation is a one-use, state-bound OAuth return.
      if (req.method === 'GET' && pathname === '/oauth/callback') {
        res.setHeader('Referrer-Policy', 'no-referrer')
        await canva.callback(q)
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        return res.end(
          '<!doctype html><meta http-equiv="refresh" content="0;url=/#agents/setup"><title>Storybench</title><a href="/#agents/setup">Return to MCP setup</a>'
        )
      }
      check(
        (!req.headers.origin || req.headers.origin === url) &&
          (!req.headers['sec-fetch-site'] ||
            ['same-origin', 'none'].includes(req.headers['sec-fetch-site'])),
        'Local use only',
        403
      )
      const [, area, op, id, part] = pathname.split('/')
      if (req.method === 'POST') {
        check(area === 'api' && req.headers['x-storybench'] === '1', 'Expected Storybench request', 403)
        if (op === 'updates') {
          check(req.headers.origin === url, 'Open the local Storybench window for updates.', 403)
          const data = await body(req)
          if (data.action === 'check') return json(res, await updates(data))
          check(!updating, 'An update is already in progress.', 409)
          updating = true
          try {
            const result = await updates(data)
            if (updateOptions?.shutdown && data.action === 'install') {
              if (res.destroyed) updateOptions.shutdown()
              else res.once('close', updateOptions.shutdown)
              return json(res, result)
            }
            updating = false
            return json(res, result)
          } catch (error) {
            updating = false
            throw error
          }
        }
        check(!updating, 'An update is in progress. Try again shortly.', 409)
        if (op === 'pick-source') {
          check(req.headers.origin === url && id && !part, 'Open the local Storybench window.', 403)
          await store.get(id)
          const paths = await picker()
          if (!paths.length) return json(res, { token: '', files: [] })
          const { items, skipped } = planImport(store.root, paths)
          const files = items.map(({ source, sub, size }) => ({ from: source, name: sub, size }))
          const token = randomUUID()
          for (const [key, pick] of picks) if (Date.now() - pick.at > 15 * 60000) picks.delete(key)
          picks.set(token, { id, paths, files, at: Date.now() })
          return json(res, { token, files, skipped })
        }
        writes++
        res.once('close', () => writes--)
        if (op === 'add') return json(res, await store.addFile(id, Object.fromEntries(q), req))
        if (op === 'import-source') {
          check(req.headers.origin === url && id && !part, 'Open the local Storybench window.', 403)
          const { token, folder } = await body(req)
          const pick = picks.get(token)
          check(pick?.id === id && Date.now() - pick.at <= 15 * 60000, 'Choose the files again.', 409)
          picks.delete(token)
          return json(
            res,
            await store.importSource(id, { paths: pick.paths, folder }, 'user', {
              approved: pick.files
            })
          )
        }
        if (op === 'import-request') {
          check(req.headers.origin === url && id && !part, 'Open the local Storybench window.', 403)
          const { requestId, approve } = await body(req)
          return json(res, await store.decideImport(id, requestId, approve === true))
        }
        if (op === 'html-folder') {
          check(req.headers.origin === url && id && !part, 'Open the local Storybench window.', 403)
          return json(res, await store.addHtmlFolder(id, await htmlFolder(req)))
        }
        if (op === 'inbox') {
          check(
            req.headers.origin === url && !part,
            'Attach files from the local Storybench window.',
            403
          )
          return json(res, await stageInbox(store, id, q.get('name'), req))
        }
        if (op === 'style-profile') {
          check(req.headers.origin === url && !part, 'Open the local Storybench window.', 403)
          const type = req.headers['content-type']
          check(/^multipart\/form-data;/i.test(type), 'Choose style screenshots.')
          check(
            Number(req.headers['content-length']) <= 64 * 1024 ** 2,
            'Save fewer screenshots at once.',
            413
          )
          const form = await new Response(req, { headers: { 'Content-Type': type } }).formData()
          const input = JSON.parse(form.get('profile'))
          const uploads = []
          for (const [key, file] of form) {
            if (key === 'profile') continue
            check(
              file instanceof File && file.size <= 16 * 1024 ** 2,
              'Choose screenshots up to 16 MB each.'
            )
            const ready = key.startsWith('ready.')
            uploads.push({
              field: ready ? key.slice(6) : key,
              ready,
              name: file.name,
              bytes: Buffer.from(await file.arrayBuffer())
            })
          }
          return json(res, await store.saveStyleProfile(id || null, input, uploads))
        }
        if (op === 'reference-upload') {
          const { name, role, title, instructions } = Object.fromEntries(q)
          return json(
            res,
            await store.uploadReference(id || null, { name, role, title, instructions }, req)
          )
        }
        const data = await body(req)
        switch (op) {
          case 'project-storage': {
            check(req.headers.origin === url && id && !part, 'Open the local Storybench window.', 403)
            if (data.action === 'clear-cache')
              check(
                !chats.busy() && writes === 1,
                'Wait for agents and file operations to finish before cleanup.',
                409
              )
            const controller = new AbortController()
            res.once('close', () => controller.abort())
            return json(res, await store.projectStorage(id, data, controller.signal))
          }
          case 'retire-production':
            check(req.headers.origin === url && id && !part, 'Open the local Storybench window.', 403)
            return json(
              res,
              await store.retireProduction(id, data.retired, data.revision, chats.activity().running)
            )
          case 'arcs':
            check(
              req.headers.origin === url && id && !part,
              'Open Story in the local Storybench window.',
              403
            )
            check(
              !chats.usingArc(id, data.storyFormat),
              'A cut is using the selected story option. Stop it or wait for review before changing the choice.',
              409
            )
            return json(res, await store.decideArc(id, data))
          case 'postures':
          case 'copy-asset':
          case 'project-brief':
          case 'output':
          case 'production':
            check(req.headers.origin === url && id && !part, 'Open the local Storybench window.', 403)
            if (op === 'copy-asset')
              return json(res, await store.copyAsset(id, data.fileId, data.revision))
            if (op === 'project-brief') return json(res, await store.projectBrief(id, data))
            if (op === 'output') return json(res, await store.createOutput(id, data))
            if (op === 'production') return json(res, await store.renameProduction(id, data))
            return json(res, changePosture(store.projectFolder(id), id, data))
          case 'worker': {
            check(
              !req.headers.origin && !req.headers['sec-fetch-site'],
              'Use the local MCP client.',
              403
            )
            const channel = new AbortController()
            if (res.destroyed) channel.abort()
            else res.once('close', () => channel.abort())
            return json(res, await chats.dispatch(data, { signal: channel.signal }))
          }
          case 'canva':
            check(req.headers.origin === url && !id, 'Open the local Storybench window for setup.', 403)
            return json(res, await canva.action(data, url))
          case 'costs':
            check(
              req.headers.origin === url && !id,
              'Open the local Storybench window to see costs.',
              403
            )
            return json(res, await chats.costs(data))
          case 'quota':
          case 'plugins':
          case 'delegation':
            check(req.headers.origin === url, 'Open the local Storybench window for setup.', 403)
            return json(res, await chats.setup(op, data))
          case 'chat':
            check(req.headers.origin === url, 'Open the local Storybench window to use chat.', 403)
            return json(res, await chats.action(id, data))
          case 'reference': {
            check(['add', 'edit', 'remove', 'prepare'].includes(data.action), 'Invalid reference action')
            return json(res, await store.reference(id || null, data.action, data.input))
          }
          case 'decision': {
            check(['approve', 'dismiss'].includes(data.action), 'Invalid style decision')
            return json(res, await store.decide(id || null, data.proposalId, data.action))
          }
          case 'sample':
            return json(res, await store.createSample())
          case 'create':
            return json(res, await store.create(data))
          case 'update':
            if (data.patch && Object.hasOwn(data.patch, 'retired')) {
              check(req.headers.origin === url && id && !part, 'Open the local Storybench window.', 403)
              check(Object.keys(data.patch).length === 1, 'Retire or restore a project separately.')
              return json(
                res,
                await store.retireProject(
                  id,
                  data.patch.retired,
                  data.revision,
                  chats.activity().running
                )
              )
            }
            return json(res, await store.update(id, data.patch, 'user', data.revision))
          case 'configure':
            return json(res, await store.configure(data, 'user', data.expectedStyle))
          case 'deliverable': {
            const file = await store.deliverable(id, data.fileId, data.patch, 'user', data.revision)
            // Costs count this use even if the file is deleted later.
            if (Object.hasOwn(data.patch, 'consumed')) void chats.rememberOutputs(true)
            return json(res, file)
          }
          case 'address':
            return json(res, await store.address(id, data.noteId, data.addressed, 'user', data.revision))
          case 'release':
            return json(res, await store.release(id, data.fileId, data.patch, 'user', data.revision))
          case 'publish-deck': {
            // Saved locally in Release/Slides. Nothing leaves this computer.
            check(
              req.headers.origin === url && id && !part,
              'Open the local Storybench window to publish a deck.',
              403
            )
            return json(res, await store.publishDeck(id, data.fileId, data.revision))
          }
          case 'pin':
            return json(res, await store.pin(id, data.fileId, data.pinned))
          case 'open': {
            let folder = root
            if (id) folder = path.join(root, (await store.get(id)).folder)
            if (id && data.fileId) folder = path.dirname(await store.path(id, data.fileId))
            await openLocal(folder)
            return json(res, { ok: true })
          }
          case 'clean': {
            const plan = await store.cleanup(false)
            check(
              data.digest === fingerprint(plan.items),
              'Storage changed. Review the list again.',
              409
            )
            return json(res, await store.cleanup(true, data.digest))
          }
          default:
            check(false, 'Unknown action', 404)
        }
      }
      check(['GET', 'HEAD'].includes(req.method), 'Invalid method', 405)
      if (area === 'api') {
        if (op === 'project-brief' && id && !part) return json(res, await store.projectBrief(id))
        if (op === 'arcs' && id) {
          const project = await store.get(id)
          const state = readStoryOptions(store.projectFolder(id), project, part, q.get('storyFormat'))
          return json(res, browserArcs(state, project))
        }
        if (op === 'postures' && id)
          return json(
            res,
            readPostures(store.projectFolder(id), id, {
              history: ['1', 'true'].includes(q.get('history'))
            })
          )
        if (op === 'identity') return json(res, { app: 'storybench-next', root: store.root })
        if (op === 'search')
          return json(
            res,
            await store.search(q.get('q') || '', q.get('scope') || '', q.get('status') || 'all')
          )
        if (op === 'state') {
          const disk = await statfs(root)
          const state = q.has('project') ? await store.catalog(q.get('project')) : await store.list()
          let detached = { files: 0, bytes: 0 }
          try {
            detached = detachedUploads(root, state.references)
          } catch {
            state.warnings.push(
              'Could not measure unlinked files in Style references. Check folder access.'
            )
          }
          // Send the roster once, even for a long-running series. The
          // browser joins productions to it using their parent project ID.
          for (const p of state.projects) if (p.productionId) delete p.production
          return json(res, {
            ...state,
            ...chats.activity(),
            detached,
            root,
            connections: clients,
            disk: { free: disk.bavail * disk.bsize, total: disk.blocks * disk.bsize }
          })
        }
        if (op === 'changes') {
          const { projects, style, policy, references, proposal } = await store.catalog()
          let postureRevision
          const projectId = q.get('project')
          if (projectId) {
            try {
              postureRevision = readPostures(store.projectFolder(projectId), projectId).revision
            } catch {
              // Keep approvals and normal change notifications working while
              // a decision file or the project folder is unavailable.
              postureRevision = null
            }
          }
          return json(res, {
            postureRevision,
            presetState: chats.presetState(),
            ...chats.activity(),
            projects: projects.map(({ id, revision, proposal }) => ({
              id,
              revision,
              stale: !!proposal?.stale
            })),
            referenceVersions: references.map((r) => r.version),
            proposalId: proposal?.id,
            stale: !!proposal?.stale,
            style,
            policy
          })
        }
        if (op === 'history') return json(res, await store.history(id))
        if (op === 'import-requests') return json(res, await store.importRequests(id))
        if (op === 'consumption') return json(res, await store.consumption(id, q.get('fileId')))
        if (op === 'cleanup') {
          const plan = await store.cleanup(false)
          return json(res, { ...plan, digest: fingerprint(plan.items) })
        }
        if (op === 'deck') return json(res, await decks.open(id, part))
        if (op === 'html') {
          const preview = await html.open(id, part)
          if (!q.has('open')) return json(res, preview)
          return res.writeHead(302, { Location: preview.url, 'Referrer-Policy': 'no-referrer' }).end()
        }
        if (op === 'zip') {
          check(!updating, 'Wait for the update to finish before exporting.', 409)
          writes++
          res.once('close', () => writes--)
          return await bundle(store, id, new Set(q.getAll('id')), res, q.get('deck'), q.get('revision'))
        }
      }
      if (area === 'reference') {
        const file = await store.referencePath(op === 'global' ? null : op, id)
        if (part === 'poster') {
          res.setHeader('content-type', /\.pdf$/i.test(file) ? 'image/png' : 'image/jpeg')
          return res.end(await limited(() => poster(file)))
        }
        return await send(req, res, file, true, q.has('download'))
      }
      if (['media', 'pdf', 'poster'].includes(area)) {
        const file = await store.path(op, id)
        if (area === 'media') return await send(req, res, file, true, q.has('download'))
        if (area === 'poster') {
          const deck = path.basename(file) === 'index.html'
          const schedule = deck ? deckThumbnails : limited
          res.setHeader('content-type', deck || /\.pdf$/i.test(file) ? 'image/png' : 'image/jpeg')
          return res.end(
            await schedule(() => {
              if (res.destroyed) return
              return deck ? deckPoster(store, op, id, file) : poster(file)
            })
          )
        }
        if (!part) return json(res, { pages: await pdfPages(file) })
        res.setHeader('content-type', 'image/png')
        return res.end(await limited(() => pdfImage(file, part)))
      }
      const asset = pathname.slice(1) || 'index.html'
      check(/^[a-z0-9-]+\.(js|css|html|woff2|svg)$/.test(asset), 'Not found', 404)
      return await send(req, res, path.join(base, assets[asset] || 'web/' + asset))
    } catch (err) {
      if (res.headersSent || res.destroyed) return res.destroy()
      res.statusCode = err.status || (err.code === 'ENOENT' ? 404 : 400)
      json(res, { error: err.message })
    }
  })
  server.requestTimeout = 0
  await new Promise((ok, fail) => {
    server.once('error', fail)
    server.listen(port, '127.0.0.1', ok)
  })
  url = 'http://127.0.0.1:' + server.address().port
  chats.connect(server.address().port)
  try {
    decks = await createDeckHost(store, send, url)
    html = await createHtmlHost(store, send, url)
  } catch (e) {
    decks?.close()
    server.close()
    throw e
  }
  server.once('close', () => {
    store.close()
    chats.close()
    decks.close()
    html.close()
  })
  async function sweep() {
    try {
      let purged = false
      const purge = (ids) => {
        purgeInbox(store, ids)
        chats.purgeProjects(ids)
        purged = true
      }
      await chats.rememberOutputs()
      const ready = !writes && !updating && chats.canPurge()
      const plan = await store.cleanup(true, 'automatic', ready && purge)
      if (purged) await store.catalog()
      for (const warning of plan.warnings) console.warn('Cleanup skipped:', warning)
    } catch (e) {
      console.warn('Cleanup skipped:', e.message)
    }
  }
  const timer = setInterval(sweep, 3600000)
  timer.unref()
  server.once('close', () => clearInterval(timer))
  // The new desktop process resolves its own bundled or signed plugins.
  // Never push a development checkout's files into a user's CLI profile.
  if (managedInstallation() || (process.platform === 'win32' && updateOptions?.shutdown)) {
    for (const warning of await chats.refreshPlugins()) console.warn('Plugin refresh skipped:', warning)
  }
  await sweep()
  return { server, url, store, deckOrigin: decks.origin, htmlOrigin: html.origin }
}
