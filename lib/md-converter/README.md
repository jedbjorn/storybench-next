# md-converter fork

These modules are adapted from [jedbjorn/md-converter at 889e6f6f456678d192e5d2fa12778e856e4ff8e6](https://github.com/jedbjorn/md-converter/tree/889e6f6f456678d192e5d2fa12778e856e4ff8e6).
The upstream MIT license is included in [LICENSE](LICENSE).

| Module           | Upstream file                     | Adaptation                                                                                                                                           |
| ---------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `frontmatter.js` | `src/lib/parser/frontmatter.ts`   | Limits YAML to string title and tags, detects discarded comments and adds canonical YAML output.                                                     |
| `parser.js`      | `src/lib/parser/index.ts`         | Keeps the Markdown-It base settings and omits the converter plugins. Tokenizes HTML and links so the arc validator can reject them before rendering. |
| `tabs.js`        | `src/lib/parser/tabs.ts`          | Ports the H1 title, H2 section splitter and slug generation from TypeScript.                                                                         |
| `render-html.js` | `src/lib/renderer/render-html.ts` | Keeps the upstream token renderer with the Markdown-It defaults for the supported grammar. Omits browser and plugin rules.                           |

[Storybench’s arc validator](../arc-document.js) adds the five-section layout,
text and beat checks, and token allowlist. It rejects preambles, hidden link
definitions, HTML, external links, images, custom attributes, converter
directives and unsupported blocks. It accepts regular paragraphs, emphasis,
inline code, quotes and lists. Ordered lists retain their numeric start.
The cap is 6000 JavaScript string units for both input and canonical Markdown.
Canonical output starts with YAML title and tags and uses the converter’s H2
section convention.

The fork runs synchronously in Node with Markdown-It 14.3.3 and js-yaml 4.3.3.
Call `renderArc` for untrusted Markdown. Its `title` and `summary` are plain
text, and its section HTML is ready to embed.
