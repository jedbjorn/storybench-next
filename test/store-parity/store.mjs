import { getSystemErrorName } from 'node:util'
import { MessageChannel, receiveMessageOnPort, Worker } from 'node:worker_threads'

const wallDate = Date
const frozenClock = process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch)
const pending = new Map()
let transport
let nextId = 0
let nextStore = 0

function fatal(message) {
  console.error('Store parity harness failure:', message)
  process.exitCode = 1
  return Error(message)
}

function unwrap({ value, error, fatal: failure }) {
  if (failure) throw fatal(failure)
  if (error) {
    const fields = { status: error.status, statusCode: error.status }
    if (Number.isInteger(error.errno)) {
      fields.errno = error.errno
      if (process.platform !== 'win32') fields.code = getSystemErrorName(-error.errno)
    }
    throw Object.assign(Error(error.message), fields)
  }
  return value
}

function broker() {
  if (transport) return transport
  transport = new Worker(new URL('./transport.mjs', import.meta.url))
  const failPending = (error) => {
    fatal(error)
    for (const { reject } of pending.values()) reject(error)
    pending.clear()
  }
  transport.on('error', failPending)
  transport.on('exit', (code) => {
    if (code !== 0 || pending.size) failPending(Error('Store transport exited with code ' + code))
  })
  transport.on('message', ({ id, event, transportFailure, ...result }) => {
    if (transportFailure) {
      fatal(transportFailure)
      return
    }
    const entry = pending.get(id)
    if (!entry) {
      fatal('Unexpected Store transport response ' + id)
      return
    }
    if (event) {
      entry.callback(event).then(
        (value) => transport.postMessage({ reply: { id, reply: { value } } }),
        (error) => transport.postMessage({ reply: { id, reply: { error: error.message } } })
      )
    } else {
      pending.delete(id)
      entry.resolve(result)
      if (!pending.size) transport.unref()
    }
  })
  transport.unref()
  process.once('beforeExit', () => {
    transport.ref()
    transport.postMessage({ shutdown: true })
  })
  return transport
}

function request(store, method, args) {
  // JSON arrays encode holes as null. Omit trailing undefined to preserve
  // optional Rust arguments, with null only in positional gaps.
  args = [...args]
  while (args.length && args.at(-1) === undefined) args.pop()
  return {
    id: ++nextId,
    store: store?.handle,
    root: store?.root,
    home: { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE },
    now: frozenClock && Date !== wallDate ? Date.now() : undefined,
    method,
    args
  }
}

function sync(store, method, args) {
  const { port1, port2 } = new MessageChannel()
  const signal = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  try {
    broker().postMessage({ request: request(store, method, args), port: port2, signal }, [port2])
    if (Atomics.wait(signal, 0, 0, 30_000) === 'timed-out')
      throw fatal('Timed out waiting for synchronous Store.' + method)
    const result = receiveMessageOnPort(port1)
    if (!result) throw fatal('Missing Store response for ' + method)
    return unwrap(result.message)
  } finally {
    port1.close()
  }
}

async function invoke(store, method, args, { sources = [], purge, afterCopy, staged } = {}) {
  const iterators = new Map()
  const callback = async ({ kind, index, ids, path }) => {
    if (kind === 'staged' && staged) return staged()
    if (kind === 'afterCopy' && afterCopy) {
      await afterCopy(path)
      return null
    }
    if (kind === 'purge' && purge) {
      try {
        await purge(ids)
      } catch (error) {
        if (error.code === 'ERR_ASSERTION') fatal(error)
        throw error
      }
      return null
    }
    if (kind !== 'read' || !sources[index]) throw fatal('Invalid Store callback ' + kind)
    if (!iterators.has(index)) {
      const stream = sources[index]()
      iterators.set(index, stream[Symbol.asyncIterator]?.() ?? stream[Symbol.iterator]())
    }
    const iterator = iterators.get(index)
    for (;;) {
      const { done, value } = await iterator.next()
      if (done) return null
      const bytes = Buffer.from(value)
      if (bytes.length) return bytes.toString('base64')
    }
  }
  const call = request(store, method, args)
  const worker = broker()
  try {
    const result = await new Promise((resolve, reject) => {
      pending.set(call.id, { resolve, reject, callback })
      worker.ref()
      worker.postMessage({ request: call })
    })
    return unwrap(result)
  } finally {
    await Promise.all([...iterators.values()].map((iterator) => iterator.return?.()))
  }
}

export class Store {
  #copies = new Set()

  constructor(root) {
    this.handle = ++nextStore
    this.root = root
    this.root = sync(this, 'open', [])
  }

  close() {
    sync(this, 'close', [])
  }

  projectFolder(id) {
    return sync(this, 'projectFolder', [id])
  }

  // The original Store reads the source synchronously, then yields to the
  // caller as it stages files. Reproduce that scheduling boundary over IPC.
  // The native Store still owns all revision checks and publication.
  async #copy(method, args) {
    const stage = { ...Promise.withResolvers(), edits: [] }
    this.#copies.add(stage)
    const release = () => {
      this.#copies.delete(stage)
      stage.resolve()
    }
    try {
      return await invoke(this, method, args, {
        staged: async () => {
          release()
          await Promise.allSettled(stage.edits)
          return null
        }
      })
    } finally {
      // Validation can end the operation before there is a staged copy.
      release()
    }
  }

  copyAsset(...args) {
    return this.#copy('copyAsset', args)
  }

  createOutput(...args) {
    if (args[1]?.sourceId) return this.#copy('createOutput', args)
    return invoke(this, 'createOutput', args)
  }

  update(...args) {
    if (!this.#copies.size) return invoke(this, 'update', args)
    const copies = [...this.#copies]
    const edit = Promise.all(copies.map((copy) => copy.promise)).then(() => invoke(this, 'update', args))
    for (const copy of copies) copy.edits.push(edit)
    return edit
  }

  addFile(id, input, source, actor) {
    if (typeof source === 'string') return invoke(this, 'addFile', [id, input, source, actor])
    return invoke(this, 'addFile', [id, input, null, actor], { sources: [() => source] })
  }

  addHtmlFolder(id, files) {
    return invoke(this, 'addHtmlFolder', [id, files.map(({ name }) => name)], {
      sources: files.map((file) => () => file.stream())
    })
  }

  uploadReference(scope, input, source) {
    return invoke(this, 'uploadReference', [scope, input], { sources: [() => source] })
  }

  saveStyleProfile(scope, input, uploads) {
    return invoke(this, 'saveStyleProfile', [
      scope,
      input,
      uploads.map(({ bytes, ...upload }) => ({ ...upload, bytes: bytes.toString('base64') }))
    ])
  }

  async styleScreenshots(id, screenshotId) {
    const result = await invoke(this, 'styleScreenshots', [id, screenshotId])
    if (typeof result.bytes === 'string') result.bytes = Buffer.from(result.bytes, 'base64')
    return result
  }

  release(id, fileId, patch = {}, actor, revision) {
    return invoke(this, 'release', [id, fileId, patch, actor, revision])
  }

  importSource(id, input, actor, options = {}) {
    const { copyOnly, afterCopy } = options
    return invoke(this, 'importSource', [id, input, actor, copyOnly, !!afterCopy], { afterCopy })
  }

  projectStorage(id, input, signal) {
    if (signal) throw fatal('Unbound projectStorage cancellation argument')
    return invoke(this, 'projectStorage', [id, input])
  }

  cleanup(apply, digest, purge) {
    return invoke(
      this,
      'cleanup',
      [apply, digest, purge === false ? 'disabled' : purge ? 'callback' : undefined],
      { purge }
    )
  }
}

for (const method of [
  'address',
  'catalog',
  'configure',
  'consumption',
  'create',
  'createSample',
  'decide',
  'deliverable',
  'get',
  'history',
  'list',
  'path',
  'pin',
  'projectBrief',
  'propose',
  'reference',
  'referencePath',
  'registerWork',
  'renameProduction',
  'retireProduction',
  'retireProject',
  'search',
  'settings',
  'updateRelease',
  'updateReleases'
]) {
  Object.defineProperty(Store.prototype, method, {
    configurable: true,
    writable: true,
    value(...args) {
      return invoke(this, method, args)
    }
  })
}

export function sharedScope(folder, id) {
  return sync(undefined, 'sharedScope', [folder, id])
}

export function releaseInfo(file) {
  return sync(undefined, 'releaseInfo', [file]) ?? undefined
}

export function releaseList(store, id, options = {}) {
  return invoke(store, 'releaseList', [id, options])
}

export function editReleases(store, id, revision, items) {
  return invoke(store, 'editReleases', [id, revision, items])
}

export function planImport(root, paths, limit) {
  return sync(undefined, 'planImport', [root, paths, limit])
}

export function effectiveStyle(global, project) {
  return sync(undefined, 'effectiveStyle', [global, project])
}
