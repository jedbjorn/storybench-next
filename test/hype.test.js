import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync, execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { nativePlugin, pipeline } from '../lib/agents.js'
import { handoff } from '../lib/chat-context.js'
import { runtimeEnv } from '../lib/platform.js'
import { effectiveStyle, templates } from '../lib/templates.js'
import { Store } from '../lib/store.js'
import { python } from './test-platform.js'

function temp(t) {
  const root = mkdtempSync(join(tmpdir(), "Storybench director's hype α "))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('a hype production leads its video chat to the step and its guides', async (t) => {
  const root = temp(t)
  const store = new Store(root)
  t.after(() => store.close())
  const { id } = await store.create({ name: 'Harbour year', template: 'hype' })
  const project = await store.get(id)
  assert.equal(project.mode, 'video')
  assert.equal(project.beats[0].title, 'The quiet open')
  assert.equal(project.beats.at(-1).title, 'The cliffhanger')
  const brief = (item, extra) =>
    handoff(item, store.projectFolder(item.id), { mode: item.mode, page: 'story', ...extra }).brief
  assert.match(brief(project), /pipeline_skill mode video step hype/)
  assert.doesNotMatch(brief(project, { propose: true }), /step hype/)
  const other = await store.create({ name: 'Harbour tour', template: 'walkthrough' })
  assert.doesNotMatch(brief(await store.get(other.id)), /step hype/)

  const { skill, speech, steps, handoff: notes } = pipeline('video', 'hype', root)
  assert(steps.includes('hype') && speech.transcribe)
  assert.match(notes.join(' '), /visualIdea/)
  const guide = readFileSync(skill, 'utf8')
  for (const [, file] of guide.matchAll(/\]\(([^)]+)\)/g))
    assert.match(readFileSync(join(dirname(skill), file), 'utf8'), /^# .*hype/)
  const entry = readFileSync(join(nativePlugin('storybench-video'), 'SKILL.md'), 'utf8')
  assert.match(entry, /the hype step/)
  assert.match(entry, /\(setup, .*hype, .*publish\)/)
})

test('a hype production keeps its format under library and project style', async (t) => {
  const store = new Store(temp(t))
  t.after(() => store.close())
  const library = { voice: 'Dry', video: 'Talking head', privacy: 'Hide names' }
  const parent = await store.create({ name: 'Harbour', projectOnly: true })
  await store.update(parent.id, { style: { visuals: 'Blue', deliverables: 'One video' } })
  const add = (name, template, mode = 'video') => store.createOutput(parent.id, { name, mode, template })
  const { style } = templates.hype
  const hype = await add('Year', 'hype')
  const result = effectiveStyle(library, await store.get(hype.id))
  assert.equal(result.voice, 'Dry')
  assert.equal(result.visuals, 'Blue')
  for (const field of templates.hype.owns) assert.equal(result[field], style[field])
  assert.equal(result.privacy, style.privacy + '\nHide names')

  // A direct choice on the production still wins.
  await store.update(hype.id, { style: { video: 'One take' } })
  assert.equal(effectiveStyle(library, await store.get(hype.id)).video, 'One take')

  // Other templates, and a deck made from this one, inherit as before.
  for (const item of [await add('Tour', 'youtube'), await add('Deck', 'hype', 'slides')]) {
    const inherited = effectiveStyle(library, await store.get(item.id))
    assert.equal(inherited.video, 'Talking head')
    assert.equal(inherited.deliverables, 'One video')
  }
})

test(
  'the shot list check finds gaps, short or missing sources and drops that miss',
  { timeout: 30000 },
  (t) => {
    const root = temp(t)
    const env = runtimeEnv()
    const media = (...args) => execFileSync('ffmpeg', ['-v', 'error', ...args], { cwd: root, env })
    // The sound outlasts the picture, which must not hide a clip that runs out.
    media(
      ...['-f', 'lavfi', '-i', 'color=red:s=96x54:r=30:d=2', '-f', 'lavfi', '-i', 'sine=d=3'],
      ...['-c:v', 'libx264', '-threads', '1', '-c:a', 'aac', 'face.mp4']
    )
    media('-f', 'lavfi', '-i', 'color=blue:s=96x54', '-frames:v', '1', 'photo.png')
    media('-f', 'lavfi', '-i', 'sine=d=4', 'lead.wav')
    const list = () => ({
      size: [1920, 1080],
      fps: 30,
      frames: 105,
      music: [{ file: 'lead.wav', t_in: 30, t_out: 105, src_in: 0.5 }],
      drops: [{ frame: 60, shot: 's3', music_at: 1.5 }],
      shots: [
        {
          id: 's1',
          t_in: 0,
          t_out: 30,
          kind: 'clip',
          file: 'face.mp4',
          src_in: 0,
          src_out: 30,
          audio: 'bite'
        },
        {
          ...{ id: 's2', t_in: 30, t_out: 60, kind: 'still', file: 'photo.png', audio: 'bite' },
          voice: { file: 'face.mp4', src_in: 30 }
        },
        {
          ...{ id: 's3', t_in: 60, t_out: 75, kind: 'clip', file: 'face.mp4', src_in: 30, src_out: 60 },
          ...{ speed: 2, audio: 'music', sfx: [{ file: 'lead.wav', at: -5 }] },
          ...{
            rights: 'third-party',
            credit: 'Harbour News',
            fallback: { kind: 'graphic', graphic: 'The date' }
          }
        },
        { id: 's4', t_in: 75, t_out: 105, kind: 'graphic', graphic: 'Title slams in', audio: 'silence' }
      ].map((shot) => ({ beat: 'The climb', rights: 'own', purpose: 'Move the story', ...shot }))
    })
    mkdirSync(join(root, 'edit'))
    const check = (change = () => {}) => {
      const data = list()
      const changed = change(data) ?? data
      writeFileSync(
        join(root, 'edit/main.shots.json'),
        typeof changed === 'string' ? changed : JSON.stringify(data)
      )
      const tool = join(nativePlugin('storybench-video'), 'tools/shotlist.py')
      const run = spawnSync(python, ['-B', tool, 'check', 'edit/main.shots.json'], {
        cwd: root,
        env,
        encoding: 'utf8'
      })
      assert.equal(run.stderr, '')
      return { status: run.status, out: run.stdout.replace(/\r\n/g, '\n') }
    }
    const clean = check()
    assert.equal(clean.status, 0, clean.out)
    assert.match(clean.out, /0:00\.0 +3\.5 s +4 shots +0\.88 s each +The climb/)
    assert.match(clean.out, /RESULT: main\.shots\.json: 4 shots, 0:03\.5, clean\n$/)

    const broken = [
      [(d) => void (d.shots[1].t_in = 33), /s2: starts at 33, a gap of 3 frames/],
      [(d) => void (d.shots[1].t_in = 25), /s2: starts at 25, an overlap of 5 frames/],
      [(d) => void (d.frames = 120), /film: shots end at 105, and the film is 120/],
      [(d) => void (d.shots[1].id = 's1'), /s1: id is used twice/],
      [(d) => void (d.shots[1].file = 'gone.png'), /s2: missing file gone\.png/],
      [
        (d) => void writeFileSync(join(root, (d.shots[1].file = 'bad.png')), 'text'),
        /s2: bad\.png cannot be read/
      ],
      [
        (d) => void Object.assign(d.shots[0], { src_in: 40, src_out: 70 }),
        /s1: runs to source frame 70.*ends at 60/
      ],
      [(d) => void (d.shots[0].src_out = 29), /s1: takes 29 source frames for 30/],
      [(d) => void (d.shots[1].voice.src_in = 75), /s2 voice: runs to source frame 105/],
      [(d) => void (d.shots[1].voice = undefined), /s2: bite sound needs a clip or a voice/],
      [(d) => void (d.shots[2].fallback = undefined), /s3: third-party needs a fallback/],
      [
        (d) => void (d.shots[2].fallback = { kind: 'still', file: 'no.png' }),
        /s3 fallback: missing file no\.png/
      ],
      [(d) => void (d.shots[2].credit = ''), /s3: needs a credit/],
      [(d) => void (d.shots[2].sfx[0].file = 'photo.png'), /s3 sfx: photo\.png has no sound/],
      [(d) => void (d.shots[2].sfx[0].at = 60), /s3 sfx: at must be/],
      [(d) => void (d.shots[3].graphic = ''), /s4: a graphic needs/],
      [(d) => void (d.shots[3] = 'later'), /shot 4: must be an object/],
      [(d) => void (d.music[0].src_in = 2), /music 1: runs to source frame 135.*ends at 120/],
      [(d) => void (d.drops[0].frame = 62), /drop 1: is on frame 62, and s3 starts at 60/],
      [(d) => void (d.drops[0].music_at = 1.6), /drop 1: is on frame 60, and the music hits at 63\.0/],
      [(d) => void (d.drops = {}), /drops: must be a list/]
    ]
    for (const [change, problem] of broken) {
      const { status, out } = check(change)
      assert.match(out, problem)
      assert.equal(status, 1, out)
    }
    for (const text of ['{', '[]', '{"fps": 30, "frames": 1, "shots": []}'])
      assert.equal(check(() => text).status, 2)
  }
)
