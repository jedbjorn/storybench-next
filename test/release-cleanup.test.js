import assert from 'node:assert/strict'
import test from 'node:test'
import { cleanupCandidates } from '../lib/release-cleanup.js'

const createdAt = '2026-03-01T10:00:00.000Z'
const file = (id, path, kind, props = {}) => ({
  id,
  path,
  name: path.split('/').at(-1),
  kind,
  managed: true,
  createdAt,
  ...props
})
const asset = (id, extension = 'png', props) => file(id, `Assets/${id}.${extension}`, 'asset', props)

function production() {
  const draft = file('cut', 'Drafts/Video/Cut.mp4', 'draft', { mode: 'video' })
  const release = file('release', 'Release/Video/Cut/Cut.mp4', 'release', {
    mode: 'video',
    sourceId: draft.id
  })
  return {
    release,
    project: {
      id: 'production',
      files: [draft, release],
      beats: [],
      notes: [],
      references: [],
      options: [],
      choice: null,
      proposal: null
    }
  }
}

test('selects only unused managed derivatives and temporary work', () => {
  const { project, release } = production()
  Object.assign(release, {
    thumbnailIds: ['thumbnail'],
    thumbnailId: 'chosen-thumbnail',
    captionId: 'caption'
  })
  Object.assign(project, {
    beats: [{ assets: ['beat'] }],
    notes: [{ fileId: 'note', resolved: true }],
    references: [{ fileId: 'reference' }, { fileId: 'old-id', path: 'Assets/restored.png' }],
    proposal: { specimens: [{ projectId: 'production', fileId: 'project-specimen' }] },
    options: [{ fileId: 'comparison-option' }],
    choice: 'comparison-choice',
    coverId: 'cover'
  })
  const global = {
    specimens: [
      { projectId: 'production', fileId: 'global-specimen' },
      { projectId: 'different-production', fileId: 'spare' }
    ]
  }
  const attachment = file('attached', 'Release/Video/Cut/attachments/thumb.png', 'release', {
    mode: 'video',
    thumbnailSourceId: 'thumbnail-source',
    captionSourceId: 'caption-source'
  })
  const work = file('work', 'Work/Render.tmp', 'work')
  const spare = asset('spare', 'webp')
  const scratch = asset('scratch', 'txt')
  const captions = asset('unused-captions', 'vtt')
  project.files.push(
    attachment,
    work,
    spare,
    scratch,
    captions,
    ...[
      'beat',
      'note',
      'reference',
      'restored',
      'cover',
      'comparison-option',
      'comparison-choice',
      'project-specimen',
      'global-specimen',
      'thumbnail',
      'chosen-thumbnail',
      'thumbnail-source'
    ].map((id) => asset(id)),
    asset('caption', 'vtt'),
    asset('caption-source', 'srt'),
    asset('pinned', 'png', { pinned: true }),
    asset('external', 'png', { managed: false }),
    asset('changed', 'png', { changedAt: '2026-03-02T10:00:00.000Z' }),
    asset('missing', 'png', { missing: true }),
    asset('raw', 'mov'),
    asset('original-audio', 'wav'),
    asset('editable', 'svg'),
    asset('metadata', 'json'),
    file('foreign', 'Elsewhere/cover.png', 'asset'),
    file('footage', 'Source/Footage.mov', 'source'),
    file('pipeline', 'Pipeline/Video/Example/content/2026-03-episode/work/sheet.jpg', 'work')
  )
  const result = cleanupCandidates(project, release, global)
  assert.deepEqual(result, { files: [work, spare, scratch, captions], blocked: '' })
  assert.equal(result.files[0], work)
})

test('waits for other releases and independent drafts in either mode', () => {
  const { project, release } = production()
  const spare = asset('spare')
  const deck = file('deck', 'Drafts/Slides/Demo/index.html', 'draft', { mode: 'slides' })
  const deckMember = file('deck-image', 'Drafts/Slides/Demo/assets/current.png', 'draft', {
    mode: 'slides'
  })
  const deckRelease = file('deck-release', 'Release/Slides/Sample.pdf', 'release', {
    mode: 'slides',
    sourceId: deck.id
  })
  const unrelated = file('short', 'Drafts/Video/Short.mp4', 'draft', { mode: 'video' })
  project.files.push(spare, deck, deckMember, deckRelease, unrelated)
  assert.match(cleanupCandidates(project, release).blocked, /other releases are still staged/)
  deckRelease.consumed = true
  assert.match(cleanupCandidates(project, release).blocked, /active drafts have no consumed release/)
  unrelated.retired = true
  assert.deepEqual(cleanupCandidates(project, release), { files: [spare], blocked: '' })
  assert.match(cleanupCandidates(project, deckRelease).blocked, /Choose a video release/)
})

test('retired packages do not block cleanup or count as delivered and keep their attachments', () => {
  const { project, release } = production()
  const retired = {
    ...release,
    id: 'old',
    path: 'Release/Video/Old/Cut.mp4',
    retired: true,
    thumbnailIds: ['image']
  }
  project.files.push(
    retired,
    asset('image', 'png'),
    file('copy', 'Release/Video/Old/thumb.png', 'release', { mode: 'video' })
  )
  assert.deepEqual(cleanupCandidates(project, release), { blocked: '', files: [] })
  assert.match(cleanupCandidates(project, retired).blocked, /Choose a video release/)
  release.sourceId = 'other'
  assert.match(cleanupCandidates(project, release).blocked, /active drafts/)
})
