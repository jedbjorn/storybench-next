import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { pluginDirectory, pluginName } from '../lib/agents.js'
import { Store } from '../lib/store.js'
import { python, windows } from './test-platform.js'

const checkout = process.env.STORYBENCH_TEST_PLUGINS
const tool =
  checkout && resolve(pluginDirectory(checkout), pluginName('video-pipeline'), 'tools/thumbnail_set.py')
const run = promisify(execFile)

test(
  'Thumbnail pipeline produces local proofs, a saved choice and a three-page editable Canva ZIP',
  {
    skip: !checkout
      ? 'Set STORYBENCH_TEST_PLUGINS to a trusted ai-plugins checkout'
      : windows &&
        !existsSync(tool) &&
        'The Windows pipeline provides local JPG proofs through thumbnail.py',
    timeout: 30000
  },
  async (t) => {
    const temp = await mkdtemp(join(tmpdir(), 'storybench proofs-'))
    t.after(() => rm(temp, { recursive: true, force: true }))
    const store = new Store(join(temp, 'Library'))
    const { id } = await store.create({ name: 'Feature tour', template: 'walkthrough' })
    const options = {
      cwd: temp,
      env: { PATH: process.env.PATH, HOME: temp, TMPDIR: temp },
      timeout: 15000
    }
    const face = windows || process.platform === 'darwin' ? 'Arial' : 'DejaVu Sans'
    const brand = {
      name: 'Example',
      colors: {},
      roles: { background: '#153254', text: '#ffffff', accent: '#55ccaa' },
      fonts: { display: face, body: face, label: face }
    }
    await writeFile(join(temp, 'brand.json'), JSON.stringify(brand))
    await mkdir(join(temp, 'thumbnail-templates'))
    const layout = {
      title: 'Product tutorial',
      bg: brand.roles.background,
      layers: [
        { box: [72, 248, 112, 12], color: brand.roles.accent },
        {
          slot: 'headline',
          text: 'Overview',
          x: 72,
          y: 288,
          w: 1150,
          size: 78,
          bold: true,
          italic: false,
          k: 0,
          color: brand.roles.text,
          font: 'display'
        }
      ]
    }
    await writeFile(
      join(temp, 'thumbnail-templates', 'layouts.json'),
      JSON.stringify({ tutorial: layout })
    )
    const ideas = ['Enable notifications', 'Choose alerts', 'Your notification settings'].map(
      (title, i) => ({
        layout: 'tutorial',
        title,
        fields: { headline: title },
        bg: [layout.bg, '#134743', '#572843'][i]
      })
    )
    await writeFile(join(temp, 'concepts.json'), JSON.stringify(ideas))
    await run(python, ['-B', tool, 'brand.json', 'proofs', '--episode', 'concepts.json'], options)
    const graphics = []
    for (const [i, idea] of ideas.entries()) {
      const source = join(temp, 'proofs', '0' + (i + 1) + '-tutorial.jpg')
      const proof = await store.addFile(id, { kind: 'asset' }, source)
      const saved = await store.path(id, proof.id)
      assert.deepEqual(await readFile(saved), await readFile(source))
      const { stdout } = await run('magick', ['identify', '-format', '%m %wx%h', saved], options)
      assert.equal(stdout, 'JPEG 1280x720')
      graphics.push({ fileId: proof.id, title: idea.title, source: 'local' })
    }
    await store.update(id, { options: graphics, choice: graphics[1].fileId })
    const project = await new Store(store.root).get(id)
    assert.deepEqual(project.options, graphics)
    assert.equal(project.choice, graphics[1].fileId)
    const { stdout } = await run(
      python,
      [
        '-I',
        '-c',
        `import zipfile
with zipfile.ZipFile("proofs/canva.zip") as z:
    assert z.namelist() == ["index.html"]
    print(z.read("index.html").decode("utf-8"))`
      ],
      options
    )
    assert.equal(stdout.match(/data-document-role="page"/g)?.length, 3)
    for (const idea of ideas) assert.ok(stdout.includes('>' + idea.title + '</div>'))
    assert.doesNotMatch(stdout, /https?:/i)
  }
)
