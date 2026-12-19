import { extractFrontmatter, writeFrontmatter } from './md-converter/frontmatter.js'
import { createParser } from './md-converter/parser.js'
import { splitTabs } from './md-converter/tabs.js'
import { renderTokens } from './md-converter/render-html.js'

const headings = ['TLDR Summary', 'Open', 'Beats', 'Close', 'Why this arc']
const maxLength = 6000
const parser = createParser()
const blocks = new Set([
  'heading_open',
  'heading_close',
  'inline',
  'paragraph_open',
  'paragraph_close',
  'blockquote_open',
  'blockquote_close',
  'hr',
  'bullet_list_open',
  'bullet_list_close',
  'ordered_list_open',
  'ordered_list_close',
  'list_item_open',
  'list_item_close'
])
const inlineTypes = new Set([
  'text',
  'code_inline',
  'softbreak',
  'hardbreak',
  'em_open',
  'em_close',
  'strong_open',
  'strong_close',
  's_open',
  's_close'
])
const invisible =
  /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\u200B\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/
const attributeMarkup = /\{\s*(?:[:.#]|[a-z][\w-]*\s*=)[^}\n]*\}/i
const videoPath = /^\S+\.(?:mp4|webm|ogg|ogv|mov|m4v)(?:[?#]\S*)?$/i

export const arcTemplate = [
  '# Arc title',
  '',
  '## TLDR Summary',
  '',
  'One short paragraph about the proposed story.',
  '',
  '## Open',
  '',
  'Describe the opening.',
  '',
  '## Beats',
  '',
  '1. First beat.',
  '2. Next beat.',
  '',
  '## Close',
  '',
  'Describe the ending.',
  '',
  '## Why this arc',
  '',
  'Explain what makes this cut work.'
].join('\n')

function expect(condition, error) {
  if (!condition) throw new Error(error)
}

function validateTokens(tokens, allowed) {
  for (const token of tokens) {
    expect(!token.type.startsWith('html_'), 'Arc Markdown cannot contain raw HTML or comments.')
    expect(!token.type.startsWith('link_'), 'Arc Markdown cannot contain links.')
    expect(token.type !== 'image', 'Arc Markdown cannot contain images.')
    expect(
      allowed.has(token.type),
      'Use paragraphs and lists in arc sections. Unsupported block: ' + token.type
    )
    if (token.attrs?.length) {
      expect(
        token.type === 'ordered_list_open' &&
          token.attrs.length === 1 &&
          token.attrs[0][0] === 'start' &&
          /^\d+$/.test(token.attrs[0][1]),
        'Arc Markdown cannot contain custom attributes.'
      )
    }
    expect(token.level <= 12, 'Arc Markdown has too many nested elements.')
    expect(!invisible.test(token.content), 'Arc Markdown cannot contain invisible control characters.')
    if (token.type === 'text') {
      expect(!attributeMarkup.test(token.content), 'Arc Markdown cannot contain custom attributes.')
    }
    if (token.type === 'inline') {
      expect(
        !videoPath.test(token.content.trim()),
        'Arc Markdown cannot contain standalone video references.'
      )
      expect(
        token.level < 3 || !/^\[[ xX]\]\s/.test(token.content),
        'Use plain list items in arc sections.'
      )
      expect(
        token.level < 2 || !/^\[!class[1-4]\]\s*/.test(token.content),
        'Use plain quotes in arc sections.'
      )
      validateTokens(token.children ?? [], inlineTypes)
    }
  }
}

function visibleText(tokens) {
  return tokens
    .filter(({ type }) => type === 'inline')
    .map(({ children }) =>
      children
        .map(({ type, content }) =>
          type === 'text' || type === 'code_inline' ? content : type.endsWith('break') ? ' ' : ''
        )
        .join('')
    )
    .join(' ')
    .replace(/\s+/gu, ' ')
    .trim()
}

function metadataText(value, field) {
  const plain = value.trim()
  expect(hasVisibleText(plain) && !/[\r\n]/.test(plain), `Arc ${field} must be a nonempty single line.`)
  expect(!invisible.test(value), 'Arc Markdown cannot contain invisible control characters.')
  validateTokens(parser.parseInline(plain, {}), blocks)
  return plain
}

const hasVisibleText = (content) => /[^\s\p{Cf}\p{M}]/u.test(content)

// Titles travel with their rows when the creator reorders the Story.
function storyBeat(text) {
  const end = text.search(/(?:(?<!\b(?:Dr|Mr|Mrs|Ms|Prof|St))\.|[!?])(?=\s)/iu)
  const title = end === -1 ? text : text.slice(0, end + 1)
  if (title.length <= 96) return { title, body: text.slice(title.length).trim() }
  // Keep the entire sentence editable when its title is only a preview.
  const excerpt = title.match(/^.{1,72}(?=\s)/u)?.[0] ?? Array.from(title).slice(0, 72).join('')
  return { title: excerpt + '…', body: text }
}

function readBeats(tokens) {
  let start
  const beats = []
  for (const [index, token] of tokens.entries()) {
    if (token.type === 'list_item_open') {
      expect(token.level === 1, 'Use 2–8 top-level list items for Beats.')
      start = index + 1
    } else if (token.type === 'list_item_close') {
      const body = visibleText(tokens.slice(start, index))
      expect(hasVisibleText(body), 'Each item in Beats needs text.')
      beats.push(storyBeat(body))
    }
  }
  expect(beats.length >= 2 && beats.length <= 8, 'Beats needs 2–8 list items.')
  return beats
}

function readArc(body, frontmatter, series) {
  const env = {}
  const tokens = parser.parse(body, env)
  expect(!env.references, 'Arc Markdown cannot contain hidden link definitions.')
  validateTokens(tokens, blocks)
  const titleToken = tokens[0]?.tag === 'h1' ? tokens[1] : undefined
  expect(titleToken || frontmatter, 'Start with # Arc title or frontmatter with title and tags.')
  expect(tokens[titleToken ? 3 : 0]?.tag === 'h2', 'Put all arc content within the five named sections.')
  const sectionTokens = tokens.filter(({ type }) => type === 'heading_open').slice(titleToken ? 1 : 0)
  expect(
    sectionTokens.every(({ tag, level }) => tag === 'h2' && level === 0),
    'Use one title followed by the five named level-two headings.'
  )
  const titleHeading = titleToken && metadataText(visibleText([titleToken]), 'title')
  const title = frontmatter ? metadataText(frontmatter.title, 'title') : titleHeading
  expect(!titleHeading || title === titleHeading, 'The heading and frontmatter titles must match.')
  const tags = frontmatter ? frontmatter.tags.map((tag) => metadataText(tag, 'tag')) : []
  const { tabs } = splitTabs(tokens)
  // Video plans can repeat the middle three sections for each installment.
  const count = (tabs.length - 2) / 3
  const multiple = series && Number.isInteger(count) && count > 1
  const sections = multiple
    ? [headings[0], ...Array(count).fill(headings.slice(1, 4)).flat(), headings.at(-1)]
    : headings
  expect(
    tabs.length === sections.length &&
      tabs.every(({ heading }, i) => heading.toLowerCase() === sections[i].toLowerCase()),
    'Use these five sections in order: ' + headings.join(', ') + '.'
  )
  for (const [i, tab] of tabs.entries()) {
    expect(hasVisibleText(visibleText(tab.tokens)), `The ${sections[i]} section needs text.`)
  }
  // The preview and the saved Story use the same validated, plain text.
  const beats = []
  for (let i = 0; i < count; i++) {
    const start = 1 + i * 3
    const rows = [
      { title: 'Open', body: visibleText(tabs[start].tokens) },
      ...readBeats(tabs[start + 1].tokens),
      { title: 'Close', body: visibleText(tabs[start + 2].tokens) }
    ]
    beats.push(...(multiple ? rows.map((row) => ({ ...row, episode: i + 1 })) : rows))
  }

  const lines = body.split('\n')
  const markdown =
    writeFrontmatter({ title, tags }) +
    '\n' +
    sections
      .map((heading, i) => {
        const text = lines
          .slice(sectionTokens[i].map[1], tabs[i + 1]?.sourceLine)
          .join('\n')
          .replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, '')
        return '## ' + heading + '\n\n' + text
      })
      .join('\n\n') +
    '\n'
  expect(markdown.length <= maxLength, `Canonical arc Markdown must fit within ${maxLength} characters.`)
  return {
    title,
    summary: visibleText(tabs[0].tokens),
    beats,
    sections: tabs.map(({ slug, tokens }, i) => ({
      heading: sections[i],
      ...(multiple && i > 0 && i < tabs.length - 1 && { episode: Math.ceil(i / 3) }),
      slug,
      html: renderTokens(tokens)
    })),
    markdown
  }
}

export function renderArc(markdown, { series = false } = {}) {
  expect(typeof markdown === 'string', 'Provide arc Markdown as text.')
  expect(markdown.length <= maxLength, `Arc Markdown must fit within ${maxLength} characters.`)
  const source = markdown
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/^(?:[ \t]*\n)+/, '')
  expect(!invisible.test(source), 'Arc Markdown cannot contain invisible control characters.')
  const { frontmatter, body } = /^---[ \t]*\n/.test(source)
    ? extractFrontmatter(source)
    : { body: source }
  return readArc(body, frontmatter, series)
}
