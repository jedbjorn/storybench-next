import { esc, icon } from './ui.js'

function provider({ name, installed, windows }, threshold) {
  const empty = installed ? 'Usage unavailable. Normal routing continues.' : 'CLI not installed.'
  return `<section><h3>${esc(name)}</h3>${
    windows.length
      ? windows
          .map(({ label, model, used, reset }) => {
            const blocked = used >= threshold
            return `<div class="quota-window${blocked ? ' blocked' : ''}">
      <div><strong>${esc(model || 'All models')}</strong> · ${esc(label)} <b>${esc(used)}%</b></div>
      <progress value="${used}" max="100" aria-label="${esc(name + ' ' + (model || 'all models') + ' ' + label)}"></progress>
      <small>${blocked ? 'Paused · ' : ''}${reset ? 'Resets ' + esc(new Date(reset).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })) : 'Reset time unavailable'}</small>
    </div>`
          })
          .join('')
      : `<p>${empty}</p>`
  }</section>`
}

export function quotaDialog({ api, modal, show }) {
  show(`<div class="quota"><h2>Provider usage</h2>
    <div role="status">Checking usage…</div>
    <footer><button class="btn" type="button">${icon('refresh-cw', 15)} Refresh</button></footer></div>`)
  const panel = modal.querySelector('.quota')
  const results = panel.querySelector('[role=status]')
  const refresh = panel.querySelector('button')
  let timer
  async function load(force = false) {
    clearTimeout(timer)
    refresh.disabled = true
    try {
      const { providers, threshold } = await api('quota', { refresh: force })
      results.innerHTML =
        providers.map((p) => provider(p, threshold)).join('') +
        `<p>At ${threshold}% usage, new work skips the affected provider or model until usage drops. Running agents finish normally. OpenCode is exempt.</p>`
    } catch {
      results.textContent = 'Could not check provider usage. Try refreshing.'
    } finally {
      refresh.disabled = false
      if (panel.isConnected && modal.open) timer = setTimeout(() => load(), 30000)
    }
  }
  refresh.onclick = () => load(true)
  modal.addEventListener('close', () => clearTimeout(timer), { once: true })
  load(true)
}

export function confirmQuota(message) {
  const dialog = document.createElement('dialog')
  dialog.setAttribute('aria-labelledby', 'quota-confirm-title')
  dialog.innerHTML = `<form method="dialog">
    <h2 id="quota-confirm-title">Usage limit reached</h2>
    <p>${esc(message)}</p>
    <p>This turn and its delegated workers can use the remaining quota. The cutoff applies again on the next message.</p>
    <footer><button autofocus class="btn" value="cancel">Cancel</button><button class="btn primary" value="continue">Continue once</button></footer>
  </form>`
  document.body.append(dialog)
  return new Promise((resolve) => {
    dialog.onclose = () => {
      dialog.remove()
      resolve(dialog.returnValue === 'continue')
    }
    dialog.showModal()
  })
}
