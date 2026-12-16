import { Readable } from 'node:stream'
import { check, fileName } from './storage-files.js'

const hosts = new Set(['media.canva.com', 'export-download.canva.com', 'download.canva.com'])
const maxBytes = 20 * 1024 * 1024

function extension(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return '.png'
  if (bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return '.jpg'
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP')
    return '.webp'
  throw Error('Expected a PNG, JPEG or WebP page from Canva.')
}

// Signed URLs are temporary credentials. Check every hop, never forward MCP
// headers and keep transport errors (which may include the URL) out of chat.
async function download(input, signal, canvaFetch) {
  let url = typeof input === 'string' && URL.parse(input)
  for (let hop = 0; hop <= 3; hop++) {
    check(
      url && url.protocol === 'https:' && hosts.has(url.host) && !url.username && !url.password,
      'Use a Canva page download URL.'
    )
    signal.throwIfAborted()
    const response = await canvaFetch(url.href, { redirect: 'manual', credentials: 'omit', signal })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel()
      const location = response.headers.get('location')
      url = location && URL.parse(location, url)
      continue
    }
    if (
      response.status !== 200 ||
      !response.body ||
      Number(response.headers.get('content-length')) > maxBytes
    ) {
      await response.body?.cancel()
      throw Error()
    }
    let size = 0
    const chunks = []
    for await (const chunk of response.body) {
      signal.throwIfAborted()
      size += chunk.length
      if (size > maxBytes) throw Error()
      chunks.push(chunk)
    }
    return Buffer.concat(chunks, size)
  }
  throw Error()
}

export async function saveCanvaPage(store, { projectId, parameters }, signal, canvaFetch = fetch) {
  const stem = fileName(parameters?.name).replace(/\.(png|jpe?g|webp)$/i, '')
  const timeout = AbortSignal.timeout(30000)
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout
  let bytes
  try {
    bytes = await download(parameters.url, stop, canvaFetch)
    stop.throwIfAborted()
  } catch {
    if (stop.aborted) throw new DOMException('Canva page download stopped.', 'AbortError')
    throw Error('Could not download the Canva page. Use a fresh Canva image URL up to 20 MiB.')
  }
  const name = stem + extension(bytes)
  const { id, path } = await store.addFile(
    projectId,
    { kind: 'asset', name },
    Readable.from(bytes, { signal: stop }),
    'agent'
  )
  return { path, id }
}
