import assert from 'node:assert/strict'
import test from 'node:test'
import { newProject } from '../lib/storage-data.js'
import { hasAuthoredBeats, videoStory } from '../lib/video-story.js'

test('empty Story and unchanged templates stay optional, while edits count as direction', () => {
  for (const template of ['blank', 'walkthrough', 'youtube', 'hype']) {
    const project = newProject({ name: 'Test', template })
    assert.equal(videoStory(project), undefined)
    project.brief = '  Teaching a beginner  '
    assert.deepEqual(videoStory(project), { brief: 'Teaching a beginner' })
    assert.equal(hasAuthoredBeats(project), false)
    project.beats.reverse()
    if (project.beats.length) assert.equal(hasAuthoredBeats(project), true)
  }
  for (const field of ['title', 'body', 'speakerNotes', 'visualIdea', 'assets']) {
    const project = newProject({ name: 'Test', template: 'walkthrough' })
    project.beats[0][field] = field === 'assets' ? ['asset-id'] : 'Personal touch'
    assert.equal(hasAuthoredBeats(project), true)
    assert.deepEqual(videoStory(project).beats[0][field], project.beats[0][field])
  }
})

test('bounded Story snapshots preserve order, flag omissions and avoid copying file data', () => {
  const project = {
    brief: 'b'.repeat(100000),
    files: [{ path: 'Source/private-file.json' }],
    beats: Array.from({ length: 60 }, (_, i) => ({
      title: 'Row ' + i,
      body: '\u0001'.repeat(100000),
      speakerNotes: '🎬'.repeat(8000),
      visualIdea: '"'.repeat(4000),
      assets: ['one', 'two', 'three']
    }))
  }
  const story = videoStory(project)
  assert.equal(story.truncated, true)
  assert.equal(story.beats.length, 20)
  assert.equal(story.beats[19].title, 'Row 19')
  assert.deepEqual(story.beats[0].assets, ['one', 'two'])
  assert.ok(story.beats[0].speakerNotes.isWellFormed())
  assert.ok(JSON.stringify(story).length <= 10000)
  assert.doesNotMatch(JSON.stringify(story), /private-file/)
  assert.equal(project.beats[0].body.length, 100000)
})
