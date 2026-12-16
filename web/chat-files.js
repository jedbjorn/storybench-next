import { esc, icon } from './ui.js'

const heading = 'Inbox files (name · ID)'
const marker = '\n\n' + heading + '\n'

export function packMessage(text, files) {
  if (!files.length) return text
  return (
    text.trimEnd() +
    marker +
    files.map(({ name, id }) => '- ' + JSON.stringify(name) + ' · ' + id).join('\n')
  )
}

// Preserve ordinary messages verbatim. Only collapse a complete attachment
// list in the format emitted by the composer, never just a matching heading.
export function displayMessage(text, queued = false) {
  const pos = text.lastIndexOf(marker)
  if (pos < 0) return esc(text)
  const files = []
  for (const line of text.slice(pos + marker.length).split('\n')) {
    const row = /^- (".*") · [a-f0-9-]{36}$/.exec(line)
    if (!row) return esc(text)
    try {
      files.push(esc(JSON.parse(row[1])))
    } catch {
      return esc(text)
    }
  }
  const count = files.length === 1 ? '1 file' : files.length + ' files'
  return (
    esc(text.slice(0, pos)) +
    (queued
      ? ' · ' + count
      : '<details class="agent-attached"><summary>' +
        count +
        ' attached</summary>' +
        files.map((name) => '<div>' + name + '</div>').join('') +
        '</details>')
  )
}

export function displayTitle(title) {
  // History titles are truncated to 80 characters and whitespace is collapsed.
  const start = title.lastIndexOf(' ' + heading + ' - "')
  return esc(start < 0 ? title : title.slice(0, start))
}

export function renderFiles(target, files) {
  target.hidden = !files.length
  target.innerHTML =
    (files.length > 1
      ? '<div class="agent-files-summary"><b>' +
        files.length +
        ' files</b><button type="button" class="textlink" data-chat="detach-all">Clear all</button></div>'
      : '') +
    '<div class="agent-files-list">' +
    files
      .map(
        ({ name }, index) =>
          '<div>' +
          icon('paperclip', 14) +
          '<span title="' +
          esc(name) +
          '">' +
          esc(name) +
          '</span><button type="button" data-chat="detach" data-index="' +
          index +
          '" class="icon-btn" aria-label="Remove ' +
          esc(name) +
          '">' +
          icon('x', 15) +
          '</button></div>'
      )
      .join('') +
    '</div>'
}
