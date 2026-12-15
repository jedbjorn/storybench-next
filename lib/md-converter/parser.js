// Fork of md-converter src/lib/parser/index.ts. See LICENSE and README.md.
import MarkdownIt from 'markdown-it'

export function createParser() {
  const md = new MarkdownIt({
    html: true,
    linkify: true,
    typographer: false,
    breaks: false
  })
  // Expose these constructs as tokens even for unsafe schemes. The arc
  // validator rejects every link, image and HTML token before rendering.
  md.validateLink = () => true
  return md
}
