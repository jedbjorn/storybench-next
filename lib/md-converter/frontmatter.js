// Fork of md-converter src/lib/parser/frontmatter.ts. See LICENSE and README.md.
import yaml from 'js-yaml'

const FM_RE = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/
const options = { schema: yaml.JSON_SCHEMA }

export function extractFrontmatter(source) {
  const match = source.match(FM_RE)
  if (!match) throw new Error('Frontmatter: missing leading --- block')
  let data
  try {
    data = yaml.load(match[1], options)
  } catch {
    throw new Error('Frontmatter: invalid YAML. Use title and a list of tags.')
  }
  const body = source.slice(match[0].length)
  if (typeof data?.title !== 'string' || !data.title.trim()) {
    throw new Error('Frontmatter: title is required and must be a string')
  }
  if (!Array.isArray(data.tags) || !data.tags.every((tag) => typeof tag === 'string' && tag.trim())) {
    throw new Error('Frontmatter: tags is required and must be an array of strings')
  }
  if (Object.keys(data).some((key) => key !== 'title' && key !== 'tags')) {
    throw new Error('Frontmatter: use only title and tags')
  }
  // A hash inside a scalar must still be part of the parsed data. Re-parse with
  // an inert marker to distinguish it from a comment that would be discarded.
  if (match[1].includes('#')) {
    let marker = '\uE000'
    while (match[1].includes(marker)) marker += '\uE000'
    try {
      const literal = yaml.load(match[1].replaceAll('#', marker), options)
      const expected = JSON.stringify(data, (_key, value) =>
        typeof value === 'string' ? value.replaceAll('#', marker) : value
      )
      if (JSON.stringify(literal) !== expected) throw new Error()
    } catch {
      throw new Error('Frontmatter: comments are unsupported. Quote values that contain #.')
    }
  }
  const frontmatter = { title: data.title, tags: data.tags }
  return { frontmatter, body }
}

export function writeFrontmatter(frontmatter) {
  return (
    '---\n' +
    yaml.dump(frontmatter, { lineWidth: -1, noRefs: true, quotingType: '"', forceQuotes: true }) +
    '---\n'
  )
}
