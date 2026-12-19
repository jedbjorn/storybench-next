import { esc, size, icon } from './ui.js'

function breakdown({ totals, folders, skipped }) {
  const total = folders.reduce((sum, item) => sum + item.bytes, 0)
  const rows = Object.entries(totals).sort((a, b) => b[1] - a[1])
  return `<div class="storage-summary">
    <strong>${size(total)} in ${folders.length} folders</strong>
    <p>File sizes include hidden work and retired productions. Shared blocks may use less disk space.</p>
    ${rows
      .map(
        ([name, bytes]) => `<div><span>${esc(name)}</span>
      <meter min="0" max="${total || 1}" value="${bytes}"></meter><b>${size(bytes)}</b></div>`
      )
      .join('')}
    <details><summary>View by folder</summary>
      <div class="filelist">${folders
        .sort((a, b) => b.bytes - a.bytes)
        .map(
          (f) =>
            `<div><span>${esc(f.folder)}${f.retired ? ' · Retired' : ''}</span><b>${size(f.bytes)}</b></div>`
        )
        .join('')}</div>
    </details>
    ${skipped ? `<small>Skipped links, mounts or nested workspaces (${skipped}).</small>` : ''}
  </div>`
}

export async function projectStorage(project, { api, modal, show, promptForm, toast, render }) {
  const url = 'project-storage/' + project.id
  const title = 'Project storage · ' + project.name
  async function load(action) {
    const scan = action === 'scan'
    const cleanup = action === 'review-cache'
    const controller = new AbortController()
    const cancel = () => controller.abort()
    modal.addEventListener('close', cancel, { once: true })
    show(`<h2>${esc(title)}</h2><p role="status">${cleanup ? 'Checking pipeline caches, approved cuts and masked recordings…' : scan ? 'Comparing files of the same size…' : 'Measuring project folders…'}</p>
      <footer><button class="btn" data-do="close">Cancel</button></footer>`)
    const pending = modal.querySelector('[role=status]')
    try {
      const report = await api(url, { action }, controller.signal)
      if (!modal.open || !pending.isConnected) return
      if (cleanup) {
        const { items } = report
        const safe =
          '<p>Masked masters, mask instructions, audit reports, transcripts, edits and releases stay in place. An original recording appears only after its masked copy was scanned, audited and a video release followed. Storybench skips retired productions, pins and files attached to the story.</p>'
        if (!items.length) {
          show(
            '<h2>Nothing to clean up</h2><p>No verified render segments, screen text scans, approved episode work or replaceable original recordings were found.</p>' +
              safe
          )
          return
        }
        const total = items.reduce((sum, item) => sum + item.bytes, 0)
        promptForm(
          'Review pipeline cleanup',
          `<p><strong>${size(total)} eligible</strong> · ${esc(project.name)}</p>` +
            safe +
            '<p class="warning">Selected files will be deleted permanently as soon as you confirm. Finish any edits and exports first. A deleted original recording cannot be masked again. Check that the masked copy hides only what it should.</p>' +
            `<div class="checks duplicate-list">${items
              .map(
                (
                  item
                ) => `<article><label><input type="checkbox" name="cache" value="${item.id}"><strong>${item.label} · ${size(item.bytes)}</strong></label>
            ${item.paths.map((p) => `<small>${esc(p)}</small>`).join('')}
            ${item.input ? `<small>${esc(item.keep || 'Keep')} · ${esc(item.input)}</small>` : ''}
            ${item.note ? `<small>${esc(item.note)}</small>` : ''}</article>`
              )
              .join('')}</div>
            <label class="check"><input type="checkbox" data-all-caches> Select all except original recordings</label><output></output>`,
          'Delete selected files',
          async (values, form) => {
            const selected = values.getAll('cache')
            if (!selected.length) throw Error('Select at least one item.')
            const { bytes } = await api(url, { action: 'clear-cache', selected })
            if (!form.isConnected) return
            await render()
            toast('Removed ' + size(bytes) + ' from the project')
          },
          true
        )
        const all = modal.querySelector('[data-all-caches]')
        const boxes = [...modal.querySelectorAll('[name=cache]')]
        // Deleting an original is irreversible. Each one needs its own tick.
        const bulk = boxes.filter((_, index) => items[index].label !== 'Original recording')
        const update = () => {
          const picked = items.filter((_, index) => boxes[index].checked)
          all.checked = bulk.length > 0 && bulk.every((box) => box.checked)
          modal.querySelector('output').textContent =
            picked.length + ' selected · ' + size(picked.reduce((sum, item) => sum + item.bytes, 0))
          modal.querySelector('button.primary').disabled = !picked.length
        }
        all.onchange = () => {
          for (const box of bulk) box.checked = all.checked
          update()
        }
        modal.querySelector('.duplicate-list').onchange = update
        update()
        return
      }
      const summary = breakdown(report)
      const scope =
        '<p>Compare files in Source, Assets, Drafts, Release, Work and .pipeline across the project and its productions. Retired folders and hard links are excluded.</p>'
      if (!scan) {
        show(`<h2>${esc(title)}</h2>${summary}${scope}
          <footer class="actions"><button class="btn" data-clean>Review pipeline cleanup</button><button class="btn primary" data-scan>${icon('scan-search', 16)} Find duplicates</button></footer>`)
        modal.querySelector('[data-clean]').onclick = () => load('review-cache')
        modal.querySelector('[data-scan]').onclick = () => load('scan')
        return
      }
      const { groups, supported } = report
      if (!groups.length) {
        show(`<h2>No exact duplicates found</h2>${summary}${scope}`)
        return
      }
      const matching = groups.reduce((sum, g) => sum + g.bytes, 0)
      const intro = `<p><strong>${size(matching)} of matching copies</strong> in ${esc(project.name)}. This includes data that may already share disk space.</p>`
      const list = `<div class="checks duplicate-list">${groups
        .map(
          (g) =>
            `<article><label>${supported ? `<input type="checkbox" name="group" value="${g.id}">` : ''}
          <strong>${size(g.bytes)} · ${g.paths.length} identical files</strong></label>
          ${g.paths.map((path) => `<small>${esc(path)}</small>`).join('')}</article>`
        )
        .join('')}</div>`
      if (!supported) {
        show(
          `<h2>Duplicate files</h2>${intro}<p>Sharing disk space requires Linux with Btrfs and Python 3. This scan is read-only.</p>${list}`,
          true
        )
        return
      }
      promptForm(
        'Duplicate files',
        intro +
          '<p>Deduplication shares identical data on disk. Every path stays in place and each copy can still be edited separately.</p>' +
          '<label class="check"><input type="checkbox" data-select-all> Select all groups</label>' +
          list +
          '<output></output>',
        'Deduplicate selected',
        async (values, form) => {
          const selected = values.getAll('group')
          if (!selected.length) throw Error('Select at least one group.')
          form.querySelector('output').textContent = 'Verifying and sharing identical data…'
          const { processed, skipped } = await api(url, { action: 'deduplicate', selected })
          if (!form.isConnected) return
          await render()
          toast(
            `Deduplicated ${processed} copies` +
              (skipped ? ` · Skipped ${skipped} changed or unsupported copies` : '')
          )
        },
        true
      )
      modal.querySelector('[data-select-all]').onchange = (e) => {
        for (const box of modal.querySelectorAll('[name=group]')) box.checked = e.target.checked
      }
      modal.querySelector('.duplicate-list').onchange = () => {
        modal.querySelector('[data-select-all]').checked = !modal.querySelector(
          '[name=group]:not(:checked)'
        )
      }
    } catch (error) {
      if (modal.open && pending.isConnected) pending.textContent = error.message
    } finally {
      modal.removeEventListener('close', cancel)
    }
  }
  await load('measure')
}
