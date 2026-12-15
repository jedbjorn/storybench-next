// Fork of md-converter src/lib/renderer/render-html.ts. See LICENSE and README.md.
import MarkdownIt from 'markdown-it'

const md = new MarkdownIt({ html: false, linkify: true })

export function renderTokens(tokens, env = {}) {
  return md.renderer.render(tokens, md.options, { ...env })
}
