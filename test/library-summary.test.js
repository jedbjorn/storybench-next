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
    browse: {
      videos: {
        active: 1,
        review: 1,
        staged: 1,
        consumed: 1,
        open: 2,
        updatedAt: createdAt,
        pending: true
      },
      decks: {
        active: 1,
        review: 1,
        staged: 1,
        consumed: 0,
        open: 0,
        updatedAt: createdAt,
        pending: true
      }
    },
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
    category: 'videos',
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

test('Browse classifies linked shorts once, leaves other video drafts independent and skips sidecars', () => {
  const project = production()
  const draft = project.files.find((f) => f.id === 'draft')
  const release = project.files.find((f) => f.id === 'older-package')
  const browse = () => summarizeLibraryProject(project).stats.browse
  release.format = 'short'
  assert.deepEqual(browse().shorts, {
    active: 1,
    review: 1,
    staged: 1,
    consumed: 0,
    open: 2,
    updatedAt: createdAt,
    pending: true
  })
  assert.deepEqual(browse().videos, {
    active: 0,
    review: 0,
    staged: 0,
    consumed: 1,
    open: 0,
    updatedAt: createdAt,
    pending: false
  })
  const categories = new Map([...indexFiles(project)].map((f) => [f.id, f.category]))
  assert.equal(categories.get('draft'), 'shorts')
  assert.equal(categories.get('old-draft'), null)
  assert.equal(categories.get('package-image'), 'shorts')
  assert.equal(categories.get('package-text'), 'videos')
  assert.equal(categories.get('deck-asset'), 'decks')
  draft.format = 'long'
  assert.equal(browse().videos.active, 1)
  assert.equal(browse().shorts.active, 0)
  draft.format = 'short'
  delete release.format
  assert.equal(browse().shorts.staged, 1)
})

test('Empty productions and pending work are derived separately for each category', () => {
  const project = { ...production(), files: [], notes: [] }
  const browse = () => summarizeLibraryProject(project).stats.browse
  assert.deepEqual(browse(), {
    videos: {
      active: 0,
      review: 0,
      staged: 0,
      consumed: 0,
      open: 0,
      updatedAt: createdAt,
      pending: true
    }
  })
  project.mode = 'slides'
  assert.deepEqual(Object.keys(browse()), ['decks'])
  project.projectOnly = true
  assert.deepEqual(browse(), {})
  delete project.projectOnly
  const draft = file('news', 'Drafts/Video/Shorts.mp4', 'draft', 'video')
  const release = file('copy', 'Release/Video/Final.mp4', 'release', 'video', {
    consumed: true,
    consumedAt: '2026-01-02'
  })
  project.files.push(draft, release)
  assert.deepEqual(Object.keys(browse()), ['videos'])
  assert.equal(browse().videos.pending, false)
  assert.equal(browse().videos.updatedAt, '2026-01-02T00:00:00.000Z')
  draft.changedAt = '2026-01-02T16:00:00.000Z'
  assert.equal(browse().videos.pending, false)
  draft.changedAt = '2026-01-03T16:00:00.000Z'
  assert.equal(browse().videos.pending, true)
  assert.equal(browse().videos.updatedAt, draft.changedAt)
  release.consumedAt = '2026-01-03T16:01:00.000Z'
  assert.equal(browse().videos.pending, false)
  project.notes.push({
    fileId: draft.id,
    text: 'Change the ending',
    createdAt: '2026-01-03T17:00:00.000Z'
  })
  assert.equal(browse().videos.pending, true)
  assert.equal(browse().videos.updatedAt, project.notes[0].createdAt)
  draft.retired = true
  assert.equal(browse().videos.pending, false)
  assert.equal(browse().videos.open, 0)
})

test('a released deck leaves review until its draft changes or gets a note', () => {
  const draft = file('deck', 'Drafts/Slides/Live/index.html', 'draft', 'slides')
  const release = file('zip', 'Release/Slides/Live.zip', 'release', 'slides', { sourceId: 'deck' })
  const project = { ...production(), mode: 'slides', files: [draft, release], notes: [] }
  const review = () => summarizeLibraryProject(project).stats.browse.decks.review
  assert.equal(review(), 0)
  draft.changedAt = '2026-01-04T10:00:00.000Z'
  assert.equal(review(), 1)
  delete draft.changedAt
  const note = { fileId: 'deck', text: 'Fix the title', createdAt }
  project.notes.push(note)
  assert.equal(review(), 1)
  note.resolved = true
  assert.equal(review(), 0)
  release.retired = true
  assert.equal(review(), 1)
  Object.assign(release, { retired: false, consumed: true, sourceId: null })
  assert.equal(review(), 0)
})

test('a staged video keeps the cover after Copy to Release retires its review draft', () => {
  const project = production()
  const cover = () => summarizeLibraryProject(project).stats.cover
  assert.deepEqual(cover(), { id: 'draft', name: 'Review.mp4' })
  project.files.find((f) => f.id === 'draft').retired = true
  // The newest staged package wins. Package sidecars and images never do.
  const staged = project.files.find((f) => f.id === 'package')
  staged.createdAt = '2026-01-04T10:00:00.000Z'
  assert.deepEqual(cover(), { id: 'package', name: 'Cut.mp4' })
  staged.retired = true
  assert.deepEqual(cover(), { id: 'older-package', name: 'Cut.mp4' })
  project.files.find((f) => f.id === 'older-package').retired = true
  assert.equal(cover(), undefined)
})
