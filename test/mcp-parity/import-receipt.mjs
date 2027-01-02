import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

export async function assertMovedSource(
  receipt,
  { from, path, text, revision, production, skipped = [] }
) {
  assert.deepEqual(Object.keys(receipt).sort(), ['bytes', 'files', 'revision', 'skipped'])
  assert.equal(receipt.bytes, Buffer.byteLength(text))
  assert.equal(receipt.revision, revision)
  assert.deepEqual(receipt.skipped, skipped)
  assert.equal(receipt.files.length, 1)
  const [file] = receipt.files
  assert.deepEqual(
    {
      ...file,
      id: typeof file.id === 'string' && file.id.length > 0,
      createdAt: Number.isFinite(Date.parse(file.createdAt))
    },
    {
      id: true,
      path,
      name: basename(path),
      kind: 'source',
      mode: null,
      size: receipt.bytes,
      pinned: false,
      managed: true,
      createdAt: true,
      from,
      method: 'moved',
      originalRemoved: true
    }
  )
  assert.equal(await readFile(join(production, path), 'utf8'), text)
  await assert.rejects(access(from), { code: 'ENOENT' })
  return file
}

export async function assertNoImportQueue(root) {
  await assert.rejects(access(join(root, '.storybench', 'import-requests')), { code: 'ENOENT' })
}
