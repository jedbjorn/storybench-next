import { esc, icon, when } from './ui.js'

const scope = (item) => (item.scope === 'output' ? 'This production only' : 'Project-wide')

function card(item) {
  const active = item.status === 'active'
  return `<article class="panel decision" data-id="${esc(item.id)}">
    <div class="bar"><div class="decision-topic"><h3>${esc(item.topic)}</h3>
      <span class="decision-scope ${item.scope}">${scope(item)}</span>
      ${active ? '' : `<small>${item.status === 'retired' ? 'Retired' : 'Replaced'}</small>`}
    </div>
    <div class="actions">
      ${
        active
          ? `<button data-decision="edit">${icon('pencil', 14)} Edit</button>
           <button data-decision="retire">${icon('archive', 14)} Retire</button>`
          : `<button data-decision="restore">${icon('history', 14)} Restore</button>`
      }
    </div></div>
    <p>${esc(item.decision)}</p>
    ${item.rationale ? `<p class="decision-why">${esc(item.rationale)}</p>` : ''}
    <small>${item.learned ? 'Learned preference' : esc(item.source)} · ${when(item.createdAt)}</small>
  </article>`
}

function editor(item, project) {
  return `<label>Topic<input name="topic" maxlength="64" required autofocus placeholder="Opening shot" value="${esc(item?.topic)}"></label>
    <label>Decision<textarea name="decision" rows="3" maxlength="500" required placeholder="Open each episode with the finished dish.">${esc(item?.decision)}</textarea></label>
    ${
      item
        ? `<p>${scope(item)} · The previous version stays in history.</p>`
        : project.projectOnly
          ? '<p>Applies to every production in this project.</p>'
          : `<label>Applies to<select name="scope"><option value="production">Every production in this project</option><option value="output">This production only</option></select></label>`
    }
    <label>Why <small>Optional</small><textarea name="rationale" rows="2" maxlength="500" placeholder="Show viewers what they’ll make before the first step.">${esc(item?.rationale)}</textarea></label>
    <label>Source <small>Optional</small><input name="source" maxlength="180" placeholder="Creator" value="${item?.learned ? '' : esc(item?.source)}"></label>`
}

export async function mountDecisions(host, { project, api, promptForm, toast, decisions, showHistory }) {
  const url = 'postures/' + project.id
  function draw({ revision, items }, showHistory = false) {
    if (!host.isConnected) return
    const active = items.filter((item) => item.status === 'active')
    host.dataset.postureRevision = revision
    host.innerHTML = `<header class="bar"><div>
      <h2>Creative decisions <small>${active.length} active</small></h2>
      <p>${project.projectOnly ? 'Shared across every video and deck. Your agent learns preferences from feedback. Explicit decisions take priority.' : 'Decisions for this production take priority over project preferences.'}</p>
    </div><button class="btn primary" data-decision="add">${icon('plus', 16)} Add decision</button></header>
    <div class="beats">${
      active.map(card).join('') ||
      `<div class="empty">${icon('notebook-pen', 26)}
      <h3>No active decisions yet</h3><p>Tell your agent what to remember, or add a decision here.</p></div>`
    }</div>
    <details class="decision-history"><summary>Decision history</summary><div class="beats"></div></details>`
    const history = host.querySelector('details')
    const list = history.querySelector('.beats')
    if (showHistory) {
      history.open = true
      list.innerHTML =
        items
          .filter((item) => item.status !== 'active')
          .map(card)
          .join('') || '<p>Replaced and retired decisions will appear here.</p>'
    }
    history.ontoggle = async () => {
      if (!history.open || showHistory || history.dataset.loading) return
      history.dataset.loading = 'true'
      list.textContent = 'Loading earlier decisions…'
      try {
        const result = await api(url + '?history=1')
        if (!history.isConnected) return
        const focused = document.activeElement === history.querySelector('summary')
        draw(result, history.open)
        if (focused) host.querySelector('summary').focus({ preventScroll: true })
      } catch (error) {
        delete history.dataset.loading
        list.textContent = error.message
      }
    }
    host.onclick = (event) => {
      const button = event.target.closest('[data-decision]')
      if (!button) return
      const action = button.dataset.decision
      const id = button.closest('article')?.dataset.id
      const item = id && items.find((row) => row.id === id)
      async function change(fields) {
        let next
        try {
          next = await api(url, { revision, action, id, ...fields })
        } catch (error) {
          if (error.status === 409) {
            const latest = await api(url)
            if (latest.revision !== revision) {
              draw(latest)
              throw Error(
                'Decisions changed. Copy any edits and close this dialog to review the latest choices.'
              )
            }
          }
          throw error
        }
        if (!host.isConnected) return
        draw(next)
        toast(
          {
            add: 'Decision added',
            edit: 'Decision saved',
            retire: 'Decision retired',
            restore: 'Decision restored'
          }[action]
        )
      }
      if (action === 'add' || action === 'edit')
        return promptForm(
          item ? 'Edit decision' : 'Add decision',
          editor(item, project),
          'Save decision',
          (form) =>
            change(
              Object.fromEntries(
                [...form].map(([key, value]) => [key, value.replace(/\s+/g, ' ').trim()])
              )
            )
        )
      const restore = action === 'restore'
      const current = restore && active.find((row) => row.lineage === item.lineage)
      const title = restore ? 'Restore decision' : 'Retire decision'
      promptForm(
        title + '?',
        `<h3>${esc(item.topic)} · ${scope(item)}</h3><p>${esc(item.decision)}</p>
        <p>${current ? 'This will replace “' + esc(current.decision) + '”' : restore ? 'Your agent will use this decision again.' : 'Your agent will stop using this decision. You can restore it from history.'}</p>`,
        title,
        () => change()
      )
    }
  }
  host.innerHTML = '<p role="status">Loading creative decisions…</p>'
  try {
    draw(decisions ?? (await api(url)), showHistory)
  } catch (error) {
    host.innerHTML = `<p class="warning">${esc(error.message)} <button class="textlink" data-do="refresh">Retry</button></p>`
  }
}
