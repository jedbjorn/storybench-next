import { Readable } from 'node:stream'
import { lstatSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { check, checkedPath, fileName } from './storage-files.js'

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

// Keep the one-use URL inside Storybench. Only an existing production image
// may be sent, never a document, arbitrary local path or source recording.
export async function uploadArtwork(store, { projectId, parameters }, requestUrl, signal, canvaFetch) {
  if (!parameters)
    return {
      description:
        'Upload a single approved PNG, JPEG or WebP layer from Assets to Canva. Returns mediaId for native editing.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { fileId: { type: 'string' } },
        required: ['fileId']
      }
    }
  const project = await store.get(projectId)
  const file = project.files.find((f) => f.id === parameters.fileId)
  check(
    file?.kind === 'asset' &&
      !file.missing &&
      file.path.startsWith('Assets/') &&
      /\.(png|jpe?g|webp)$/i.test(file.name),
    'Choose an approved image from Assets.'
  )
  const path = checkedPath(store.projectFolder(projectId), file.path)
  const stat = lstatSync(path)
  check(stat.isFile() && stat.size <= maxBytes, 'Choose an image up to 20 MiB.')
  const bytes = await readFile(path, { signal })
  extension(bytes)
  const result = await requestUrl()
  try {
    const data = result.structuredContent ?? JSON.parse(result.content[0].text)
    const url = new URL(data.uploadUrl)
    if (
      result.isError ||
      data.httpMethod !== 'POST' ||
      url.origin !== 'https://www.canva.com' ||
      url.username ||
      url.password
    )
      throw Error()
    const response = await canvaFetch(url.href, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: bytes,
      signal,
      redirect: 'error',
      credentials: 'omit'
    })
    if (!response.ok) throw Error()
    const { mediaId } = await response.json()
    if (typeof mediaId !== 'string' || !mediaId) throw Error()
    return { mediaId }
  } catch {
    signal.throwIfAborted()
    throw Error('Could not confirm the Canva artwork upload. Check existing media before retrying.')
  }
}
