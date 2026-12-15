import assert from 'node:assert/strict'
import test from 'node:test'
import { arcTemplate, renderArc } from '../lib/arc-document.js'
import { extractFrontmatter } from '../lib/md-converter/frontmatter.js'

const headings = ['TLDR Summary', 'Open', 'Beats', 'Close', 'Why this arc']
const slugs = ['tldr-summary', 'open', 'beats', 'close', 'why-this-arc']
const opening = 'Describe the opening.'
const beatList = '1. First beat.\n2. Next beat.'

test('turns the arc template into five converter sections and canonical Markdown', () => {
  const markdown = arcTemplate
    .replace('# Arc title', '# Keep the *point*')
    .replace('One short paragraph about the proposed story.', '**Keep** A & B and `<clip>`.')
    .replace(opening, '> Start on the revealing shot.')
    .replace(beatList, '2) First beat.\n3) Next beat.')
  const arc = renderArc(markdown)
  assert.equal(arc.title, 'Keep the point')
  assert.equal(arc.summary, 'Keep A & B and <clip>.')
  assert.deepEqual(arc.beats, [
    { title: 'Open', body: 'Start on the revealing shot.' },
    { title: 'First beat.', body: '' },
    { title: 'Next beat.', body: '' },
    { title: 'Close', body: 'Describe the ending.' }
  ])
  assert.deepEqual(
    arc.sections.map(({ heading }) => heading),
    headings
  )
  assert.deepEqual(
    arc.sections.map(({ slug }) => slug),
    slugs
  )
  assert.equal(
    arc.sections[0].html,
    '<p><strong>Keep</strong> A &amp; B and <code>&lt;clip&gt;</code>.</p>\n'
  )
  assert.match(arc.sections[1].html, /<blockquote>/)
  assert.match(arc.sections[2].html, /<ol start="2">/)
  assert.match(arc.sections[3].html, /Describe the ending/)
  assert.match(arc.sections[4].html, /Explain what makes this cut work/)
  assert.deepEqual(extractFrontmatter(arc.markdown).frontmatter, { title: 'Keep the point', tags: [] })
  assert.deepEqual(renderArc(arc.markdown), arc)
})

test('projects one editable row per list item with plain text and title-safe lengths', () => {
  const long = '🎬'.repeat(200)
  const markdown = arcTemplate.replace(
    beatList,
    '- **First take.** Use `00:04` &amp; stay wide.\n\n  Keep the second line.\n- ' + long
  )
  const { beats } = renderArc(markdown)
  assert.equal(beats.length, 4)
  assert.deepEqual(beats[1], {
    title: 'First take.',
    body: 'Use 00:04 & stay wide. Keep the second line.'
  })
  assert.deepEqual(beats[2], { title: '🎬'.repeat(72) + '…', body: long })
})

test('Story titles keep names intact and break long sentences at a word boundary', () => {
  const body =
    'Walk through the workshop while the guide explains how the pieces fit together at the end of the assembly line.'
  const { beats } = renderArc(
    arcTemplate.replace(beatList, '- Dr. Smith greets the students. Show the class.\n- ' + body)
  )
  assert.deepEqual(beats[1], { title: 'Dr. Smith greets the students.', body: 'Show the class.' })
  assert.deepEqual(beats[2], {
    title: 'Walk through the workshop while the guide explains how the pieces fit…',
    body
  })
})

test('normalizes converter frontmatter, BOM, CRLF and heading capitalization', () => {
  const markdown = arcTemplate
    .replace('# Arc title', '\uFEFF---\ntitle: "Story #2: the basket"\ntags: [short, "#editorial"]\n---')
    .replace('## Why this arc', '## Why This Arc')
    .replaceAll('\n', '\r\n')
  const arc = renderArc(markdown)
  assert.deepEqual(extractFrontmatter(arc.markdown).frontmatter, {
    title: 'Story #2: the basket',
    tags: ['short', '#editorial']
  })
  assert.match(arc.markdown, /\n## Why this arc\n/)
  assert.doesNotMatch(arc.markdown, /\r/)
  assert.deepEqual(renderArc(arc.markdown), arc)
})

test('rejects missing and out-of-order sections, dropped preambles and hidden frontmatter', () => {
  assert.throws(() => renderArc(arcTemplate.replace('## Close', '## Beats')), /five sections in order/)
  assert.throws(() => renderArc(arcTemplate.replace('## Open', '### Open')), /level-two headings/)
  assert.throws(
    () =>
      renderArc(
        arcTemplate.replace('## Open', 'Unused preface\n\n## Open').replace('## TLDR Summary', '')
      ),
    /within/
  )
  assert.throws(() => renderArc(arcTemplate.replace(opening, '   ')), /Open section needs text/)
  assert.throws(
    () =>
      renderArc(arcTemplate.replace('# Arc title', '---\ntitle: Arc # missing words\ntags: []\n---')),
    /comments/
  )
  assert.throws(
    () => renderArc(arcTemplate.replace('# Arc title', '---\ntitle: Arc\ntags: []\nextra: hidden\n---')),
    /only title and tags/
  )
  assert.throws(
    () => renderArc(arcTemplate.replace('# Arc title', '---\ntitle: Arc\ntags: []\n---\n\n# Other')),
    /titles must match/
  )
})

test('requires two to eight actual, nonempty beats', () => {
  assert.throws(
    () => renderArc(arcTemplate.replace(beatList, 'These are two beats written as prose.')),
    /2–8 list items/
  )
  assert.throws(() => renderArc(arcTemplate.replace(beatList, '- A single beat')), /2–8 list items/)
  assert.throws(
    () => renderArc(arcTemplate.replace(beatList, '- One\n- \n- Two')),
    /item in Beats needs text/
  )
  assert.throws(() => renderArc(arcTemplate.replace(beatList, '- One\n  - Nested\n- Two')), /top-level/)
  assert.throws(
    () => renderArc(arcTemplate.replace(beatList, Array(9).fill('- Beat').join('\n'))),
    /2–8 list items/
  )
  const accepted = renderArc(arcTemplate.replace(beatList, Array(8).fill('- Beat').join('\n')))
  assert.equal((accepted.sections[2].html.match(/<li>/g) ?? []).length, 8)
})

test('rejects unsafe and invisible Markdown forms before rendering', () => {
  for (const [content, error] of [
    ['Click [here](javascript:alert(1))', /links/],
    ['Read [this](#close)', /links/],
    ['Read https://example.com', /links/],
    ['![photo](some-file.png)', /images/],
    ['<script>alert(1)</script>', /HTML/],
    ['Visible. <!-- concealed direction -->', /HTML or comments/],
    ['[unused]: https://example.com\n\nVisible.', /hidden link definitions/],
    ['some-video.mp4', /video references/],
    ['Visible. {onclick="alert(1)"}', /attributes/],
    ['~~~markdown\nHidden example\n~~~', /Unsupported block: fence/],
    ['> [!class1]\n> Hidden converter directive.', /plain quotes/],
    ['- [x] hidden task-list marker', /plain list/],
    ['Only an invisible character &#8203;', /invisible control/]
  ]) {
    assert.throws(() => renderArc(arcTemplate.replace(opening, content)), error, content)
  }
})

test('bounds both the input and the canonical Markdown', () => {
  assert.throws(() => renderArc(null), /as text/)
  assert.throws(() => renderArc('x'.repeat(6001)), /6000 characters/)
  const atLimit = arcTemplate + 'a'.repeat(6000 - arcTemplate.length)
  assert.throws(() => renderArc(atLimit), /Canonical arc Markdown/)
})
