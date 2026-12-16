import assert from 'node:assert/strict'
import test from 'node:test'
import { indexFiles, summarizeLibraryProject } from '../lib/library-summary.js'
import { reviewFiles } from '../web/deck.js'
import { openNotes, releaseFiles } from '../web/gallery.js'

const createdAt = '2026-01-01T10:00:00.000Z'
function file(id, path, kind, mode = null, extra = {}) {
  return { id, path, name: path.split('/').at(-1), kind, mode, size: 10, createdAt, ...extra }
}

function production() {
  return {
    id: 'production',
    name: 'Walkthrough',
    folder: 'One',
    mode: 'video',
    template: 'blank',
    revision: 3,
    updatedAt: createdAt,
    proposal: { stale: false, summary: 'Private proposal' },
    brief: 'Unrelated brief',
    beats: [{}],
    options: [{}],
    choice: 'image',
    references: [{}],
    files: [
      file('draft', 'Drafts/Video/Review.mp4', 'draft', 'video', {
        title: 'The Draft',
        tags: ['Feature']
      }),
      file('old-draft', 'Drafts/Video/Old.mp4', 'draft', 'video', {
        retired: true,
        createdAt: '2026-01-02T10:00:00.000Z'
      }),
      file('deck', 'Drafts/Slides/Live/index.html', 'draft', 'slides'),
      file('deck-asset', 'Drafts/Slides/Live/assets/card.png', 'draft', 'slides'),
      file('orphan', 'Drafts/Slides/Orphan/style.css', 'draft', 'slides'),
      file('package', 'Release/Video/One/Cut.mp4', 'release', 'video', {
        packaged: true,
        consumed: true,
        title: 'A Cut',
        titles: ['Alternate Title'],
        description: 'Release Description'
      }),
      file('package-text', 'Release/Video/One/description.txt', 'release', 'video'),
      file('older-package', 'Release/Video/Two/Cut.mp4', 'release', 'video', { sourceId: 'draft' }),
      file('package-image', 'Release/Video/Two/old-cover.jpg', 'release', 'video'),
      file('slide-release', 'Release/Slides/Presentation.pdf', 'release', 'slides'),
      file('image', 'Assets/Image.png', 'asset', null, { pinned: true }),
      file('legacy', 'Release/Legacy.pdf', 'release'),
      file('work', 'Work/Render.log', 'work')
    ],
    notes: [
      { fileId: 'draft', text: 'Change the Opening' },
      { fileId: 'draft', text: 'Addressed Feedback', addressed: true },
      { fileId: 'draft', text: 'Resolved Feedback', resolved: true },
      { fileId: 'old-draft', text: 'Retired Feedback' },
      { fileId: 'missing', text: 'Missing Feedback' }
    ]
  }
}

test('library summaries match the Home galleries and omit detailed project fields', () => {
  const project = production()
  const summary = summarizeLibraryProject(project)
  assert.deepEqual(summary.proposal, { stale: false })
  assert.equal(summary.brief, undefined)
  assert.equal(summary.files, undefined)
  const releases = releaseFiles(project, null)
  const consumed = releases.filter((f) => f.consumed).length
  assert.deepEqual(summary.stats, {
    bytes: 130,
    byKind: {
      asset: { bytes: 10, count: 1 },
      source: { bytes: 0, count: 0 },
      draft: { bytes: 50, count: 5 },
      release: { bytes: 60, count: 6 },
      work: { bytes: 10, count: 1 }
    },
    beats: 1,
    files: 13,
    active: reviewFiles(project, 'video').length + reviewFiles(project, 'slides').length,
    open: openNotes(project).length,
    staged: releases.length - consumed,
    consumed,
    options: 1,
    choice: 'image',
    references: 1,
    feedback: {
      openFeedback: 1,
      reviews: [{ fileId: 'draft', mode: 'video', title: 'The Draft', count: 1 }],
      reviewCount: 1
    },
    cover: { id: 'draft', name: 'Review.mp4' }
  })
  assert.equal(summary.stats.active, 3)
  assert.equal(summary.stats.open, 2)
  assert.equal(summary.stats.staged, 3)
})

test('covers follow the latest active Review entry, never another draft or a deck dependency', () => {
  const project = production()
  const cover = () => summarizeLibraryProject(project).stats.cover
  for (const ext of ['m4v', 'ogv', 'mov', 'webm', 'gif', 'svg', 'avif', 'png', 'PDF']) {
    // Files discovered together share a timestamp. Review takes the last one.
    const name = 'Latest.' + ext
    project.files.push(file(ext, 'Drafts/Video/' + name, 'draft', 'video'))
    assert.deepEqual(cover(), { id: reviewFiles(project, 'video')[0].id, name })
  }
  const newer = { createdAt: '2026-01-03T10:00:00.000Z' }
  project.files.push(file('text', 'Drafts/Video/latest.txt', 'draft', 'video', newer))
  assert.equal(cover(), undefined)

  project.mode = 'slides'
  project.files.unshift(file('pdf', 'Drafts/Slides/Older.pdf', 'draft', 'slides'))
  const deck = project.files.find((f) => f.id === 'deck')
  Object.assign(deck, newer)
  project.files.push(file('member', 'Drafts/Slides/Live/clip.mp4', 'draft', 'slides', newer))
  project.files.push(
    file('missing', 'Drafts/Slides/Gone.jpg', 'draft', 'slides', { ...newer, missing: true })
  )
  assert.deepEqual(cover(), { id: deck.id, name: 'index.html' })
  deck.retired = true
  assert.equal(cover(), undefined) // The orphan CSS entry is now the latest.
  project.files.find((f) => f.id === 'orphan').retired = true
  assert.deepEqual(cover(), { id: 'pdf', name: 'Older.pdf' })
})

test('file rows target the containing artifact and index only file-specific metadata', () => {
  const project = production()
  const rows = new Map([...indexFiles(project)].map((row) => [row.id, row]))
  assert.equal(rows.size, project.files.length)
  assert.deepEqual(rows.get('draft'), {
    id: 'draft',
    name: 'Review.mp4',
    path: 'Drafts/Video/Review.mp4',
    title: 'The Draft',
    kind: 'draft',
    mode: 'video',
    view: 'review',
    targetId: 'draft',
    consumed: false,
    retired: false,
    open: 1,
    search: 'drafts/video/review.mp4 the draft feature change the opening'
  })
  assert.equal(rows.get('old-draft').retired, true)
  assert.equal(rows.get('old-draft').open, 0)
  assert.doesNotMatch(rows.get('old-draft').search, /retired feedback/)
  assert.match(rows.get('package').search, /a cut release description alternate title$/)
  assert.equal(rows.get('package-text').consumed, true)
  for (const [id, view, target] of [
    ['deck-asset', 'review', 'deck'],
    ['orphan', 'assets', 'orphan'],
    ['package-text', 'release', 'package'],
    ['package-image', 'release', 'older-package'],
    ['slide-release', 'release', 'slide-release'],
    ['legacy', 'assets', 'legacy'],
    ['image', 'assets', 'image'],
    ['work', 'assets', 'work']
  ]) {
    assert.equal(rows.get(id).view, view, id)
    assert.equal(rows.get(id).targetId, target, id)
  }
  assert.equal(rows.get('image').title, '')
  assert.equal(rows.get('image').mode, null)
})
