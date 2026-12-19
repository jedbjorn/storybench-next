import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { check, checkedPath, directory, fingerprint, relativePath } from './storage-files.js'
import { style } from './storage-data.js'
import { fields, templates } from './templates.js'

export const referenceFolder = 'Style references'
const id = (value) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
const record = (value) => value && typeof value === 'object' && !Array.isArray(value)

function text(value, label, max = 4000, required = true) {
  check(
    typeof value === 'string' && value.length <= max && (!required || value.trim()),
    label + ' must be ' + (required ? '1' : '0') + '–' + max + ' characters'
  )
  return value.trim()
}

export function screenshotType(field, name, bytes) {
  check(Object.hasOwn(fields, field), 'Choose a style field.')
  const ext = path.extname(name).toLowerCase()
  const mime = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp'
  }[ext]
  check(mime, 'Choose a PNG, JPEG or WebP screenshot.')
  if (bytes) {
    check(bytes.length <= 16 * 1024 ** 2, 'Choose a screenshot up to 16 MB.')
    const matches =
      mime === 'image/png'
        ? bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
        : mime === 'image/jpeg'
          ? bytes.subarray(0, 3).toString('hex') === 'ffd8ff'
          : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
    check(matches, 'The screenshot does not match its file type.')
  }
  return mime
}

export function referenceFields({ title, role, instructions = '' }) {
  check(['requirement', 'example', 'inspiration'].includes(role), 'Choose a reference role')
  return {
    title: text(title, 'Title', 200),
    role,
    instructions: text(instructions, 'Instructions', 4000, false)
  }
}

// This is an address for the creator's agent. The store never fetches it.
export function address(value) {
  const clean = text(value, 'URL', 4096)
  const message = 'Use an HTTP or HTTPS URL without embedded credentials'
  check(/^https?:\/\/[^/\\?#\s@]+(?:[/?#]|$)/i.test(clean) && URL.canParse(clean), message)
  const url = new URL(clean)
  check(!url.username && !url.password && url.href.length <= 4096, message)
  return url.href
}

function referenceFile(root, ref) {
  check(
    relativePath(ref.path).split('/').length === 2 && ref.path.startsWith(referenceFolder + '/'),
    'Invalid workspace reference file'
  )
  const target = checkedPath(root, ref.path)
  check(
    !fs.lstatSync(path.join(root, referenceFolder, '.storybench.json'), { throwIfNoEntry: false }),
    'Style references cannot be stored in a production directory'
  )
  return target
}

// Detached uploads still take space. Count visible files in the reserved
// folder for the storage screen without adding them back to agent context.
export function detachedUploads(root, refs) {
  const count = { files: 0, bytes: 0 }
  const known = new Set(refs.map((ref) => ref.path))
  const dir = path.join(root, referenceFolder)
  if (
    !fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ||
    fs.lstatSync(path.join(dir, '.storybench.json'), { throwIfNoEntry: false })
  )
    return count
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith('.') || known.has(referenceFolder + '/' + name)) continue
    const info = fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false })
    if (!info?.isFile()) continue
    count.files++
    count.bytes += info.size
  }
  return count
}

export function uploadFolder(root) {
  const dir = directory(root, referenceFolder)
  referenceFile(root, { path: referenceFolder + '/upload' })
  return dir
}

function fileState(root, data, ref) {
  if (data.id) {
    // When a missing file is restored at its original path it gets a new
    // file ID and must be prepared and analyzed again.
    const file = data.files.find((file) => file.path === ref.path)
    return file ? { stamp: file.stamp, fileId: file.id } : { stamp: null }
  }
  try {
    const info = fs.lstatSync(referenceFile(root, ref), { throwIfNoEntry: false, bigint: true })
    if (info?.isFile()) return { stamp: fingerprint(info), size: Number(info.size) }
  } catch {
    // A symlink, conflicting project or unavailable directory is not a source.
  }
  return { stamp: null, size: 0 }
}

export function refreshReferences(root, data) {
  let changed = false
  for (const ref of data.references) {
    if (ref.url) continue
    const state = fileState(root, data, ref)
    if (state.stamp === ref.stamp && (!state.fileId || state.fileId === ref.fileId)) continue
    Object.assign(ref, state, { version: randomUUID(), status: state.stamp ? 'new' : 'missing' })
    delete ref.findings
    changed = true
  }
  return changed
}

export function referencePath(root, data, refId) {
  const ref = data.references.find((row) => row.id === refId)
  check(ref?.path && ref.status !== 'missing', 'Reference file unavailable', 404)
  const target = data.id ? checkedPath(path.join(root, data.folder), ref.path) : referenceFile(root, ref)
  const info = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false })
  check(info?.isFile() && fingerprint(info) === ref.stamp, 'Reference changed. Refresh and retry.', 409)
  return target
}

// Only the prepared file version may be returned as an MCP image. Check the
// opened descriptor and bound the read even if another process replaces it.
export function readScreenshot(root, owner, ref) {
  check(ref.status === 'ready', 'Prepare this screenshot in Style before inspection.', 409)
  const file = referencePath(root, owner, ref.id)
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const info = fs.fstatSync(fd, { bigint: true })
    check(
      info.isFile() && fingerprint(info) === ref.stamp,
      'Screenshot changed. Refresh and retry.',
      409
    )
    check(info.size <= 16n * 1024n ** 2n, 'Screenshot exceeds 16 MB.')
    const bytes = Buffer.alloc(Number(info.size))
    let offset = 0
    while (offset < bytes.length) {
      const n = fs.readSync(fd, bytes, offset, bytes.length - offset, null)
      check(n > 0, 'Screenshot changed. Refresh and retry.', 409)
      offset += n
    }
    referencePath(root, owner, ref.id)
    return { mimeType: screenshotType(ref.styleField, ref.path, bytes), bytes }
  } finally {
    fs.closeSync(fd)
  }
}

export function publicReference({ stamp, ...ref }) {
  return ref
}

export function addReference(root, data, fields, target) {
  const ref = { id: randomUUID(), version: randomUUID(), ...fields, ...target, status: 'new' }
  if (!ref.url) {
    Object.assign(ref, fileState(root, data, ref))
    check(ref.stamp, 'Reference file unavailable', 404)
  }
  data.references.push(ref)
  return publicReference(ref)
}

export function changeReference(root, data, action, input) {
  check(record(input), 'Provide reference details')
  if (action === 'add') {
    const fields = referenceFields(input)
    check(
      !Object.hasOwn(input, 'path') && (input.url != null) !== (input.fileId != null),
      'Provide one URL or project file ID'
    )
    if (input.url != null) return addReference(root, data, fields, { url: address(input.url) })
    const file = data.files?.find((file) => file.id === input.fileId)
    check(file, 'Choose a file in this production')
    return addReference(root, data, fields, { fileId: file.id, path: file.path })
  }
  const ref = data.references.find((row) => row.id === input.id)
  check(ref && ref.version === input.version, 'Reference changed. Refresh and retry.', 409)
  switch (action) {
    case 'remove':
      data.references = data.references.filter((row) => row.id !== ref.id)
      return {}
    case 'edit':
      Object.assign(ref, referenceFields(input))
      if (ref.status !== 'missing') ref.status = 'new'
      delete ref.findings
      break
    case 'prepare':
      check(ref.status !== 'missing', 'Restore the missing file first', 409)
      ref.status = 'ready'
      delete ref.findings
      break
    case 'analyze':
      check(ref.status === 'ready', 'Prepare the reference for analysis first', 409)
      ref.findings = text(input.findings, 'Findings')
      ref.status = 'analyzed'
      break
    default:
      check(false, 'Unknown reference action')
  }
  ref.version = randomUUID()
  return publicReference(ref)
}

function proposedFields(input, scope) {
  const patch = style(input.style)
  check(
    Object.keys(patch).length && Object.values(patch).every((value) => value.trim()),
    'Propose one or more nonempty style fields'
  )
  check(Array.isArray(input.sources) && input.sources.length, 'Choose analyzed references')
  const sources = input.sources.map((row) => {
    check(id(row?.id) && id(row.version), 'Invalid proposal source')
    return { id: row.id, version: row.version }
  })
  check(new Set(sources.map((row) => row.id)).size === sources.length, 'Duplicate proposal source')
  const samples = input.specimens === undefined ? [] : input.specimens
  check(Array.isArray(samples), 'Expected draft specimens')
  const specimens = samples.map((row) => {
    check(
      id(row?.projectId) && id(row.fileId) && (!scope || scope === row.projectId),
      'Choose a specimen from this scope'
    )
    return { projectId: row.projectId, fileId: row.fileId }
  })
  check(
    new Set(specimens.map((row) => row.projectId + '/' + row.fileId)).size === specimens.length,
    'Duplicate draft specimen'
  )
  return { style: patch, summary: text(input.summary, 'Proposal summary'), sources, specimens }
}

// Validate the persisted form before any reference paths or links reach the UI.
// Obsolete source versions are allowed on a stored proposal so it can be dismissed.
export function validateStyleData(data) {
  if (!Object.hasOwn(data, 'references')) data.references = []
  if (!Object.hasOwn(data, 'proposal')) data.proposal = null
  check(
    Array.isArray(data.references) &&
      new Set(data.references.map((row) => row?.id)).size === data.references.length,
    'Invalid style references'
  )
  for (const row of data.references) {
    check(
      id(row?.id) && id(row.version) && ['new', 'ready', 'analyzed', 'missing'].includes(row.status),
      'Invalid reference identity'
    )
    const ref = { id: row.id, version: row.version, status: row.status, ...referenceFields(row) }
    if (row.url !== undefined) {
      check(row.status !== 'missing', 'Invalid URL status')
      ref.url = address(row.url)
    } else {
      ref.path = relativePath(row.path)
      check(
        row.status === 'missing' ? row.stamp === null : typeof row.stamp === 'string' && row.stamp,
        'Invalid reference fingerprint'
      )
      ref.stamp = row.stamp
      if (data.id) {
        check(
          id(row.fileId) &&
            (row.status === 'missing' ||
              data.files.some((file) => file.id === row.fileId && file.path === row.path)),
          'Invalid project reference'
        )
        ref.fileId = row.fileId
      } else {
        check(
          row.path.startsWith(referenceFolder + '/') &&
            row.path.split('/').length === 2 &&
            Number.isSafeInteger(row.size) &&
            row.size >= 0,
          'Invalid global reference'
        )
        ref.size = row.size
      }
    }
    if (row.styleField !== undefined) {
      check(ref.path && typeof row.styleField === 'string', 'Invalid style screenshot')
      screenshotType(row.styleField, ref.path)
      ref.styleField = row.styleField
    }
    if (row.status === 'analyzed') ref.findings = text(row.findings, 'Findings')
    check(isDeepStrictEqual(ref, row), 'Invalid reference metadata')
  }
  const proposal = data.proposal
  if (proposal === null) return
  check(
    id(proposal?.id) &&
      typeof proposal.createdAt === 'string' &&
      Number.isFinite(Date.parse(proposal.createdAt)) &&
      new Date(proposal.createdAt).toISOString() === proposal.createdAt &&
      typeof proposal.seal === 'string',
    'Invalid style proposal'
  )
  const clean = {
    id: proposal.id,
    createdAt: proposal.createdAt,
    seal: proposal.seal,
    ...proposedFields(proposal, data.id)
  }
  check(isDeepStrictEqual(clean, proposal), 'Invalid proposal metadata')
}

// Bind a decision to the exact proposed text, inherited style, analyzed inputs
// and draft versions. Unrelated changes (such as a new beat) stay independent.
function signature(data, { seal, ...proposal }, inherited, getProject) {
  const evidence = proposal.sources.map(({ id, version }) => {
    const ref = data.references.find((row) => row.id === id)
    check(
      ref?.status === 'analyzed' && ref.version === version,
      'Proposal source changed. Use current analyzed references.',
      409
    )
    return ref
  })
  const previews = proposal.specimens.map(({ projectId, fileId }) => {
    const owner = data.id ? data : getProject(projectId)
    const file = owner.files.find((row) => row.id === fileId)
    check(file?.kind === 'draft', 'Choose an available draft as the specimen', 409)
    if (file.path.endsWith('/index.html')) return [file.path, file.stamp, file.changedAt]
    return [file.path, file.stamp]
  })
  const template = data.id ? templates[data.template].style : null
  const dependencies = [proposal, data.id, data.style, template, inherited, evidence, previews]
  return createHash('sha256').update(JSON.stringify(dependencies)).digest('hex')
}

function merged(current, patch) {
  const result = { ...current, ...patch }
  if (patch.privacy && current.privacy) {
    result.privacy = [...new Set([current.privacy, patch.privacy])].join('\n')
  }
  return style(result)
}

export function makeProposal(data, input, inherited, getProject) {
  check(record(input), 'Provide style proposal details')
  const proposal = {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    ...proposedFields(input, data.id)
  }
  merged(data.style, proposal.style)
  proposal.seal = signature(data, proposal, inherited, getProject)
  data.proposal = proposal
}

export function publicStyleData(data, inherited, getProject) {
  let proposal = null
  if (data.proposal) {
    const { seal, ...details } = data.proposal
    let stale = true
    try {
      stale = seal !== signature(data, data.proposal, inherited, getProject)
    } catch {
      /* Missing references or specimens also invalidate the proposal. */
    }
    proposal = { ...details, stale }
  }
  return { references: data.references.map(publicReference), proposal }
}

export function decideProposal(data, proposalId, decision, inherited, getProject) {
  check(data.proposal?.id === proposalId && proposalId, 'Proposal changed. Refresh and retry.', 409)
  check(['approve', 'dismiss'].includes(decision), 'Choose approve or dismiss')
  if (decision === 'approve') {
    check(
      !publicStyleData(data, inherited, getProject).proposal.stale,
      'Style, source or specimen changed. Request a fresh proposal.',
      409
    )
    data.style = merged(data.style, data.proposal.style)
  }
  data.proposal = null
}
