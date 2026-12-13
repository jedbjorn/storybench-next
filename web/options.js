import { esc, icon } from './ui.js'

export const canCompare = (f) => f.kind === 'asset' && /\.(png|jpe?g|webp|svg)$/i.test(f.name)

export function optionEditor(project, fileId) {
  const previous = project.options.find((o) => o.fileId === fileId)
  const files = project.files.filter(
    (f) => canCompare(f) && (f.id === fileId || !project.options.some((o) => o.fileId === f.id))
  )
  if (!files.length) return null
  return `<p>Compare a local image at several sizes. Your choice is shared across video and slides.</p>
 <label>Image<select name="fileId">${files.map((f) => `<option value="${f.id}" ${f.id === fileId ? 'selected' : ''}>${esc(f.path)}</option>`).join('')}</select></label>
 <label>Option title<input name="title" maxlength="140" placeholder="Use the file name" value="${esc(previous?.title)}"></label>
 <label>Image source<select name="source"><option value="local">Local proof</option><option value="canva" ${previous?.source === 'canva' ? 'selected' : ''}>Canva export</option></select></label>
 <details ${previous?.editUrl ? 'open' : ''}><summary>Optional Canva edit link</summary>
 <p>Only add design links you want to share with agents using this library. Storybench removes query parameters and never fetches the design.</p>
 <label>Edit link<input name="editUrl" type="url" placeholder="https://www.canva.com/design/…/edit" value="${esc(previous?.editUrl)}"></label>
 <label>Page number<input name="page" type="number" min="1" value="${esc(previous?.page)}"></label></details>`
}
export function optionsView(project, media) {
  const list = project.options
  return `<div class="bar"><h2>Compare images</h2><div class="actions">
 <div class="switch" aria-label="Preview width">${[
   ['fit', 'Fit'],
   ['320', '320 px'],
   ['168', '168 px']
 ]
   .map(
     ([value, label]) =>
       `<button data-width="${value}" aria-pressed="${value === 'fit'}">${label}</button>`
   )
   .join('')}</div>
 <button class="btn" data-do="upload" data-id="asset">${icon('upload', 16)} Add files</button>
 <button class="btn primary" data-do="option">${icon('plus', 16)} Add option</button></div></div>
 <p>Compare thumbnails or slide graphics. Your agent can see your pick. All originals stay in Assets.</p>
 <div class="comparison" data-size="fit">${list
   .map((o) => {
     const f = project.files.find((f) => f.id === o.fileId)
     const selected = project.choice === o.fileId
     return `<article class="card ${selected ? 'chosen' : ''}">
 <button class="proof" data-do="preview" data-id="${f.id}" aria-label="Enlarge ${esc(o.title)}"><img alt="" src="${media(f)}"></button>
 <div><h3>${esc(o.title)}</h3><p>${o.source === 'canva' ? 'Canva export' : 'Local proof'}${o.page ? ' · Page ' + o.page : ''}</p>
 <div class="actions"><button data-do="choose" data-id="${f.id}" class="btn ${selected ? 'primary' : ''}" aria-pressed="${selected}">${icon(selected ? 'check' : 'circle', 15)} ${selected ? 'Selected' : 'Choose'}</button>
 ${o.editUrl ? `<a class="btn" href="${esc(o.editUrl)}" rel="noopener noreferrer" target="_blank">Edit in Canva ${icon('external-link', 14)}</a>` : ''}
 <button class="icon-btn" title="Edit option" aria-label="Edit option" data-do="option" data-id="${f.id}">${icon('pencil', 16)}</button><button class="icon-btn" data-do="unlist" data-id="${f.id}" title="Remove from comparison" aria-label="Remove from comparison">${icon('x', 16)}</button>
 </div></div></article>`
   })
   .join('')}</div>
 ${list.length ? '' : '<div class="empty"><h3>Add images from Assets</h3><p>Choose an image to compare, or ask your agent to register a set of local proofs.</p></div>'}`
}
