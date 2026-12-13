import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../lib/store.js'
import { reviewFrame } from '../lib/review-frame.js'
import { pdfImage, pdfPages } from '../lib/review-pdf.js'

function twoSlides() {
  let pdf = '%PDF-1.4\n'
  const offsets = ['0000000000 65535 f ']
  const objects = [
    '/Type /Catalog /Pages 2 0 R',
    '/Type /Pages /Count 2 /Kids [3 0 R 4 0 R]',
    '/Type /Page /Parent 2 0 R /MediaBox [0 0 160 90] /Resources << >>',
    '/Type /Page /Parent 2 0 R /MediaBox [0 0 90 160] /Resources << >>'
  ]
  objects.forEach((value, i) => {
    offsets.push(String(pdf.length).padStart(10, '0') + ' 00000 n ')
    pdf += `${i + 1} 0 obj\n<< ${value} >>\nendobj\n`
  })
  const xref = pdf.length
  return (
    pdf +
    `xref\n0 5\n${offsets.join('\n')}\ntrailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  )
}

test('reads deck count and renders only the requested page with Poppler', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'storybench-pdf-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'customer slides.PDF')
  await writeFile(file, twoSlides())
  assert.equal(await pdfPages(file), 2)
  const image = await pdfImage(file, 2)
  assert.equal(image.toString('ascii', 1, 4), 'PNG')
  assert.equal(image.readUInt32BE(20), 1800)
  assert.ok(image.readUInt32BE(16) < image.readUInt32BE(20))
  await assert.rejects(pdfImage(file, 3), /Could not render/)
  await assert.rejects(pdfImage(file, '2 -r 3000'), /Invalid PDF page/)
  await assert.rejects(pdfPages('report.pdf'), /Expected a PDF/)
})

test('reviewFrame returns a marked-up PNG for the referenced slide', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'storybench-pdf-cli-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'demo.pdf')
  const output = join(dir, 'feedback.png')
  await writeFile(file, twoSlides())
  const store = new Store(join(dir, 'Library'))
  const { id } = await store.create({ name: 'Training', template: 'presentation' })
  const { id: fileId } = await store.addFile(id, { kind: 'draft', mode: 'slides' }, file)
  const { notes } = await store.update(id, {
    notes: [{ fileId, text: 'Check this', slide: 2, box: { x: 0.1, y: 0.3, w: 0.5, h: 0.6 } }]
  })
  assert.equal(await reviewFrame(store.root, id, notes[0].id, output), output)
  const png = await readFile(output)
  assert.equal(png.readUInt32BE(20), 1600)
  assert.ok(png.readUInt32BE(16) < png.readUInt32BE(20))
})
