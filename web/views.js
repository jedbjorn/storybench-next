import { draftName, isDeck, reviewFiles } from './deck.js'
import { mountAssetGroups } from './assets.js'
import { libraryBytes, referenceBytes } from './library.js'
import { canCompare } from './options.js'
import { icon, esc, when, size, art } from './ui.js'
import { templates, fields, effectiveStyle } from './templates.js'
const btn = (action, id, title, symbol, disabled = false) =>
  `<button class="icon-btn" data-do="${action}" data-id="${esc(id)}" aria-label="${esc(title)}" title="${esc(title)}" ${disabled ? 'disabled' : ''}>${icon(symbol, 16)}</button>`
const kinds = {
  asset: 'Asset',
  source: 'Source',
  draft: 'Draft',
  release: 'Release',
  work: 'Temporary work'
}
const coverable = (f) => isImage(f) || isVideo(f) || /\.pdf$/i.test(f.name)
const isVideo = (f) => /\.(webm|mov|mp4|m4v)$/i.test(f.name)
const isImage = (f) => /\.(jpg|jpeg|gif|png|svg|webp|avif)$/i.test(f.name)
const isText = (f) =>
  /\.(txt|md|markdown|srt|vtt|csv|tsv|log|json|jsonl|ndjson|jsonc|json5)$/i.test(f.name)
function thumb(f, media, poster) {
  return coverable(f)
    ? `<img alt="" loading="lazy" src="${isImage(f) ? media(f) : poster(f)}">`
    : icon(/\.pdf$/i.test(f.name) ? 'file-text' : 'file', 27)
}
export function productionHeading(p, modes, projects) {
  const { production } = p
  const notes = production && new Map(projects.map((item) => [item.id, item.stats.open]))
  return `<header class="heading production-heading">
    <div class="title"><h1>${esc(production?.name ?? p.name)}</h1>
    ${btn(production ? 'rename-production' : 'rename', '', 'Rename production', 'pencil')}
    ${production ? '' : btn('folder', '', 'Open folder', 'folder-open')}</div>
    <button class="new-output" data-do="output">${icon('plus', 15)} New output</button>
    <div class="switch">${Object.entries(modes)
      .map(
        ([k, v]) =>
          `<button data-do="mode" data-id="${k}" aria-pressed="${p.mode === k}">${icon(k === 'video' ? 'video' : 'presentation', 16)} ${v}</button>`
      )
      .join('')}</div>
    ${
      production
        ? `<div class="output-tools">
      <label>Output<select name="output">${production.outputs
        .map(({ id, name }) => {
          const count = notes.get(id)
          const hint = count ? ' · ' + count + (count === 1 ? ' open note' : ' open notes') : ''
          return `<option value="${esc(id)}" ${id === p.id ? 'selected' : ''}>${esc(name)}${hint}</option>`
        })
        .join('')}</select></label>
      <div class="tools">${btn('rename', '', 'Rename output', 'pencil')}${btn('folder', '', 'Open folder', 'folder-open')}</div>
      </div>`
        : ''
    }
  </header>`
}
export function story(p, media, poster) {
  const latest = reviewFiles(p, p.mode)[0]
  const review = '#p/' + p.id + '/review' + (latest ? '/' + latest.id : '')
  const t = templates[p.template]
  return `<div class="columns"><div>
 <div class="panel brief"><div class="bar"><h3>${icon('notebook-pen', 18)} ${p.production ? 'Output' : 'Production'} brief</h3>${btn('brief', '', 'Edit brief', 'pencil')}</div>
 ${p.brief ? '<div class="prose">' + esc(p.brief) + '</div>' : '<button class="bare" data-do="brief">Add a brief for you and your agent…</button>'}</div>
 <div class="bar"><h2>Story beats <small>${p.beats.length}</small></h2><div class="actions">
 ${p.mode === 'video' && p.beats.length ? `<button class="btn" data-do="draft-story" title="Prepare an agent message using your latest edits">${icon('messages-square', 16)} Draft from Story</button>` : ''}
 <button class="btn" data-do="beat">${icon('plus', 16)} Add beat</button></div></div>
 <div class="beats">${
   p.beats
     .map(
       (
         b,
         i
       ) => `<article class="panel beat"><span class="num">${String(i + 1).padStart(2, '0')}</span><div class="beat-content"><button class="bare" data-do="beat" data-id="${i}"><strong>${esc(b.title)}</strong>${b.body ? '<div class="prose">' + esc(b.body) + '</div>' : ''}</button>
 ${b.visualIdea ? '<button class="beat-cue" data-do="beat" data-id="' + i + '">' + icon('spline', 14) + ' Visual idea</button>' : ''}
 ${b.speakerNotes ? '<button class="beat-cue" data-do="beat" data-id="' + i + '">' + icon('mic', 14) + ' Speaker notes</button>' : ''}
 ${b.assets
   .map((a) => p.files.find((f) => f.id === a))
   .filter(Boolean)
   .map(
     (f) =>
       `<button class="chip" data-do="preview" data-id="${esc(f.id)}">${thumb(f, media, poster)}${esc(f.name)}</button>`
   )
   .join('')}</div>
 <div class="tools">${btn('ask-beat', i, 'Ask about beat', 'message-square')}${btn('up', i, 'Move up', 'arrow-up', !i)}${btn('down', i, 'Move down', 'arrow-down', i === p.beats.length - 1)}${btn('beat', i, 'Edit beat', 'pencil')}${btn('remove', i, 'Remove beat', 'trash-2')}</div></article>`
     )
     .join('') || '<div class="empty">Outline the moments you want to share across both formats.</div>'
 }</div></div>
 <div class="stack">
 <article class="panel context"><a href="${review}" class="cover">${latest && coverable(latest) ? thumb(latest, media, poster) : art(p.template)}</a>
 <div><h3>${latest ? 'Latest draft' : t.name}</h3><p>${latest ? esc(draftName(latest)) : 'One story, shared across video and slides.'}</p>
 <a href="${review}" class="btn">${icon(latest ? 'play' : 'upload', 15)} ${latest ? 'Review draft' : 'Go to review'}</a>
 ${p.mode === 'video' ? '<a href="#p/' + esc(p.id) + '/arcs" class="btn">' + icon('git-branch', 15) + ' Story arcs</a>' : ''}
 <button class="btn" data-do="agent-brief">${icon('clipboard', 15)} Agent brief</button></div></article>
 <article class="panel"><div class="bar"><h3>Resources</h3><a href="#p/${p.id}/assets" title="All assets">${icon('arrow-up-right')}</a></div>
 <p>${p.files.length} file${p.files.length === 1 ? '' : 's'} · ${size(p.files.reduce((a, f) => a + f.size, 0))}</p><button class="btn" data-do="upload">${icon('upload', 16)} Add files</button></article>
 <article class="panel"><h3>Creative direction</h3><p>${t.name} · ${Object.keys(p.style).length} custom field${Object.keys(p.style).length === 1 ? '' : 's'}</p>
 <div class="direction-links"><a class="textlink" href="#p/${p.id}/direction/decisions">Creative decisions ${icon('arrow-right', 14)}</a>
 <a class="textlink" href="#p/${p.id}/direction">Edit ${p.production ? 'output' : 'project'} style ${icon('arrow-right', 14)}</a></div></article></div></div>`
}
export function editBeat(p, b) {
  return `<label>Title<input autofocus required maxlength="300" name="title" value="${esc(b?.title)}"></label><label>Story or script<textarea name="body" rows="5" placeholder="What happens here?">${esc(b?.body)}</textarea></label>
 <section class="beat-direction" aria-label="Optional creative direction">
   <div class="beat-cues">
     <label>Visual idea<textarea name="visualIdea" rows="5" maxlength="4000" placeholder="What should we see, and when?">${esc(b?.visualIdea)}</textarea></label>
     <label>Speaker notes<textarea name="speakerNotes" rows="5" maxlength="16000" placeholder="What would you say aloud?">${esc(b?.speakerNotes)}</textarea></label>
   </div>
   <div class="beat-example">
     <svg viewBox="0 0 106 60" width="92" height="52" aria-hidden="true">
       <rect width="106" height="60" rx="8" fill="#dce8df"/>
       <g stroke="#fff9ed" stroke-width="5" fill="none">
         <path d="M25 0v60M52 0v60M78 0v60M0 16h106M0 43h106"/>
         <path d="M4 -2l41 64M51 -2l41 64" stroke-width="3"/>
       </g>
       <path d="M-1 20Q30 19 50 40T107 47" fill="none" stroke="#a9cfe8" stroke-width="7"/>
       <path class="route" pathLength="1" d="M12 43H29Q33 43 36 39L52 20Q55 16 59 16H94" fill="none" stroke="#d6401c" stroke-width="4" stroke-linecap="round"/>
       <g stroke="#253836" stroke-width="2.5" fill="white">
         <circle cx="12" cy="43" r="4"/><circle cx="44" cy="29.5" r="4"/>
         <circle cx="71" cy="16" r="4"/><circle cx="94" cy="16" r="4" fill="#ffc94e"/>
       </g>
     </svg>
     <div><strong>Try a visual cue</strong>“As I name each stop, trace the route on an SVG map. Keep the whole journey visible at the end.”</div>
   </div>
 </section>
 <details class="beat-resources">
   <summary>Attach resources <small>${b?.assets.length || 0} selected</small></summary>
   ${p.files.length ? '<div class="checks">' + p.files.map((f) => `<label><input type="checkbox" name="assets" value="${esc(f.id)}" ${b?.assets.includes(f.id) ? 'checked' : ''}>${esc(f.path)}</label>`).join('') + '</div>' : '<p>Add files in Assets to attach them to a beat.</p>'}
 </details>`
}
export function uploadDialog(kind, { mode, production }, files) {
  return `<p>Files are copied into this ${production ? 'output' : 'production'}. Existing files are preserved.</p>
 <label>Save as<select name="kind">${Object.entries(kinds)
   .map(
     ([k, label]) =>
       `<option value="${k}" ${k === kind ? 'selected' : ''}>${label}${['draft', 'release'].includes(k) ? ' · ' + (mode === 'video' ? 'Video' : 'Slides') : ''}</option>`
   )
   .join('')}</select></label>
 ${files ? '<div class="filelist">' + files.map((f) => '<div>' + esc(f.name) + '</div>').join('') + '</div>' : '<label>Choose files<input type="file" name="files" multiple required></label>'}<small>Work files may expire under your storage settings. Retiring a draft keeps the file.</small><output></output>`
}
export function mountAssets(view, p, state, picked, media, poster) {
  view.innerHTML = `<div class="bar"><h2>All files <small data-file-count>${p.files.length}</small></h2>
 <div class="actions"><a class="btn" href="#p/${p.id}/options">${icon('columns-2', 16)} Compare images</a><button class="btn" data-do="package" ${picked.size ? '' : 'disabled'}>${icon('package', 16)} <span>ZIP selected${picked.size ? ' (' + picked.size + ')' : ''}</span></button>
 <button class="btn primary" data-do="upload" data-id="asset">${icon('upload', 16)} Add files</button></div></div>
 <div class="asset-controls">
  <label class="search file-search">${icon('search', 16)}<input type="search" aria-label="Find files" placeholder="Find by name, folder or tag"></label>
  <select aria-label="File location"><option value="">All locations</option>${Object.entries(kinds)
    .map(([k, label]) => `<option value="${k}">${label}</option>`)
    .join('')}</select>
 </div>
 <div class="filters asset-types" role="group" aria-label="File type"></div>
 <div class="asset-groups"></div>
 <div class="empty" id="no-files" hidden>${p.files.length ? '<p>No matching files.</p><button class="textlink" data-clear-filter>Clear filters</button>' : icon('folder-plus', 28) + '<h3>Drop files here</h3><p>Or use Add files to select them from disk.</p>'}</div>`
  // Multiple releases can each contain titles.txt or description.txt.
  const folder = (file) => file.path.slice(0, file.path.lastIndexOf('/'))
  const packages = new Map(
    p.files
      .filter(
        (file) =>
          (file.sourceId || file.packaged) && file.mode === 'video' && file.path.split('/').length === 4
      )
      .map((file) => [folder(file), file])
  )
  function locationLabel(file) {
    const owner = file.kind === 'release' && packages.get(folder(file))
    if (!owner) return kinds[file.kind] + (file.mode ? ' · ' + file.mode : '')
    const name = esc(folder(owner).split('/').at(-1))
    return `<a href="#p/${p.id}/release/${owner.id}" class="asset-owner" target="_blank" rel="noopener" title="Open release · ${name}">Release · ${name} ${icon('arrow-up-right', 12)}</a>`
  }
  mountAssetGroups(
    view,
    p.files,
    state,
    (f) => `<article class="card" data-path="${esc(f.path.toLowerCase())}">
 <div class="cover"><button class="peek" data-do="preview" data-id="${f.id}" aria-label="Preview ${esc(f.name)}">${thumb(f, media, poster)}</button><input type="checkbox" name="pick" value="${f.id}" aria-label="Select ${esc(f.name)}" ${picked.has(f.id) ? 'checked' : ''}></div>
 <div><b title="${esc(f.path)}"><button class="asset-name" data-do="preview" data-id="${f.id}">${esc(f.name)}</button></b><p>${locationLabel(f)} · ${size(f.size)}${['work', 'draft'].includes(f.kind) ? (f.managed ? ' · Managed' : ' · External') : ''}</p>
 <div class="tools">${canCompare(f) ? btn('option', f.id, 'Compare image', 'columns-2') : ''}${isDeck(f) ? '<a class="icon-btn" href="#p/' + p.id + '/review/' + f.id + '" aria-label="Review presentation" title="Review presentation">' + icon('presentation', 16) + '</a>' : f.kind === 'draft' && f.mode && !f.retired ? btn('release', f.id, 'Copy to Release', 'package-plus') : ''}${btn('pin', f.id, f.pinned ? 'Unpin' : 'Pin to keep', f.pinned ? 'pin-off' : 'pin')}${btn('folder', f.id, 'Show folder', 'folder-open')}${btn('path', f.id, 'Copy file path', 'link')}${isText(f) ? btn('copytext', f.id, 'Copy text', 'copy') : ''}
 <a class="icon-btn" href="${media(f)}?download" download title="Download ${esc(f.name)}">${icon('download', 16)}</a>${f.pinned ? '<small>Pinned</small>' : ''}</div></div></article>`
  )
}
export function preview(f, media) {
  const src = media(f)
  return `<h2>${esc(f.name)}</h2><p>${esc(f.path)} · ${size(f.size)}</p><div class="preview">${isText(f) && f.size <= 2 * 1024 ** 2 ? '<pre>Reading…</pre>' : isVideo(f) ? '<video controls src="' + src + '"></video>' : isImage(f) ? '<img alt="" src="' + src + '">' : /\.(wav|mp3|m4a|ogg)$/i.test(f.name) ? '<audio controls src="' + src + '"></audio>' : /\.pdf$/i.test(f.name) ? '<img alt="First page" src="' + src.replace('/media/', '/pdf/') + '/1">' : '<p>Open the file from its folder to view it.</p>'}</div>
 <footer><button class="btn" data-do="folder" data-id="${f.id}">Open folder</button><a class="btn primary" href="${src}?download" download>Download file</a></footer>`
}
export function stylePage(data, p) {
  const saved = p?.style ?? data.style,
    base = p ? effectiveStyle(data.style, { ...p, style: {} }) : {}
  return `<form id="styles"><div class="bar"><p>${p ? 'Clear an override to inherit it again.' : 'Set defaults for all productions in this library.'} Privacy requirements always combine.</p><button class="btn primary">Save style</button></div>
 <div class="style-fields">${Object.entries(fields)
   .map(
     ([k, v]) =>
       `<label class="panel">${v}${p && base[k] ? '<small>Inherited · ' + esc(base[k]) + '</small>' : ''}<textarea name="${k}" rows="3" maxlength="16000" placeholder="${p?.production ? 'Output' : p ? 'Project' : 'Library'} preference…">${esc(saved[k])}</textarea></label>`
   )
   .join('')}</div><footer><button class="btn primary">Save style</button></footer></form>`
}
export function storagePage(data, plan) {
  const policy = data.policy
  const byKind = (kind) =>
    kind === 'reference'
      ? referenceBytes(data)
      : data.projects.reduce((sum, project) => sum + (project.stats.byKind[kind]?.bytes || 0), 0)
  return `<h1>Storage</h1><p>${esc(data.root)} · ${size(data.disk.free)} free of ${size(data.disk.total)}</p><div class="columns storage"><div class="stack"><div class="panel"><h2>${size(libraryBytes(data))} in this library</h2>
 <div class="usage">${Object.entries({ ...kinds, reference: 'Global references' })
   .map(([k, title]) => '<div><span>' + title + '</span><b>' + size(byKind(k)) + '</b></div>')
   .join('')}</div>
 ${data.detached.files ? `<p>Global references include ${size(data.detached.bytes)} in ${data.detached.files} unlinked file${data.detached.files === 1 ? '' : 's'}. Review them in the <b>Style references</b> folder. Automatic cleanup leaves them alone.</p><button class="btn" data-do="root">Open library</button>` : ''}</div>
 <div class="panel"><div class="bar"><h2>${size(plan.bytes)} reclaimable</h2><button class="btn" data-do="clean" ${plan.items.length ? '' : 'disabled'}>Review cleanup</button></div>
 ${plan.items.length ? '<div class="filelist">' + plan.items.map((x) => '<div>' + esc(x.path) + ' · ' + size(x.size) + '</div>').join('') + '</div>' : '<p>No files eligible for cleanup.</p>'}</div></div>
 <form id="policy" class="panel"><h3>Consumed videos</h3><p>You can schedule cleanup for a consumed video in Release. Storybench automatically removes the selected unused assets after three days, independently of the settings below.</p><h3>Work and legacy drafts</h3><p>New and retired drafts stay protected. Draft cleanup applies only to older versions already superseded before the gallery update.</p>
 <label>Keep work files (days)<input name="workDays" type="number" min="0" max="3650" required value="${policy.workDays}"></label>
 <label>Keep superseded legacy drafts (days)<input name="draftDays" type="number" min="0" max="3650" required value="${policy.draftDays}"></label>
 <label class="check"><input name="automatic" type="checkbox" ${policy.automatic ? 'checked' : ''}> Automatic cleanup</label><p>When enabled, permanently deletes eligible files on startup and hourly while running. Zero days allows immediate removal.</p>
 <button class="btn primary">Save retention</button></form></div>`
}
