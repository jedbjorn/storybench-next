// Fork of md-converter src/lib/parser/tabs.ts. See LICENSE and README.md.
export function slugify(text) {
  const base = text
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
  return base || 'tab'
}

// Each top-level H2 opens a tab. The arc validator checks the source and
// token stream before this splitter can discard a preamble or an extra H1.
export function splitTabs(tokens, bodyLine = 0) {
  let docTitle = null
  const tabs = []
  const preamble = { heading: '', slug: 'main', tokens: [] }
  let currentTab = preamble
  const nextSuffix = new Map()

  function uniqueSlug(heading) {
    const base = slugify(heading)
    let slug = base
    let suffix = nextSuffix.get(base) ?? 1
    while (nextSuffix.has(slug)) slug = `${base}-${suffix++}`
    nextSuffix.set(base, suffix)
    nextSuffix.set(slug, 1)
    return slug
  }

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]

    if (t.level === 0 && t.type === 'heading_open' && t.tag === 'h1') {
      if (docTitle === null) {
        const inline = tokens[i + 1]
        if (inline?.type === 'inline') docTitle = inline.content
      }
      i += 2
      continue
    }

    if (t.level === 0 && t.type === 'heading_open' && t.tag === 'h2') {
      const inline = tokens[i + 1]
      const heading = inline?.type === 'inline' ? inline.content : ''
      currentTab = {
        heading,
        slug: uniqueSlug(heading),
        tokens: [],
        sourceLine: bodyLine + (t.map?.[0] ?? 0)
      }
      tabs.push(currentTab)
      i += 2
      continue
    }

    currentTab.tokens.push(t)
  }

  if (tabs.length === 0) tabs.push(preamble)
  return { docTitle, tabs }
}
