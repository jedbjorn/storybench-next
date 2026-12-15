import { icon } from './ui.js'

export const toolAccess = {
  allow: {
    label: 'Allow all',
    detail: 'Agents can edit files, run commands and share data without another prompt.'
  },
  ask: {
    label: 'Ask each time',
    detail: 'You review each tool permission request the client sends to Storybench.'
  }
}

export const presetHTML = `
 <div class="agent-presets">
   <div role="group" aria-label="App-wide model preset">
     <button type="button" data-preset="balanced">Balanced</button>
     <button type="button" data-preset="eco">Eco</button>
     <button type="button" data-preset="quality">Quality</button>
   </div>
   <button class="textlink" type="button" data-settings="presets">Edit presets</button>
 </div>`

export const settingsHTML = `
 <div class="agent-model" hidden>
   <div class="bar"><strong>Chat settings</strong>
    <button class="icon-btn" type="button" data-settings="close" aria-label="Close settings">${icon('x', 16)}</button>
   </div>
   <div class="agent-access">
     <label><input type="checkbox" aria-describedby="tool-access-hint">Ask each time</label>
     <small id="tool-access-hint" role="status"></small>
   </div>
   <div class="agent-client"><small></small>
     <button class="icon-btn" data-settings="refresh" title="Refresh client and models" aria-label="Refresh client and models">${icon('refresh-cw', 15)}</button>
     <button class="textlink" data-settings="update" hidden>Update CLI</button>
   </div>
 </div>`

export function clientSettings({
  panel,
  send,
  report,
  savePermissions,
  onProvider,
  selectPreset,
  reload
}) {
  // 2.x stored one provider and multiple model pins per library in the browser.
  // Never import any of them, including when switching to another library.
  for (const key of Object.keys(localStorage)) {
    if (
      /^storybench\.agent\..+\.(provider|(model|effort|client-setting)\.(codex|claude|opencode))$/.test(
        key
      )
    )
      localStorage.removeItem(key)
  }
  const $ = (q) => panel.querySelector(q)
  const area = $('.agent-model')
  const permissions = $('.agent-access input')
  const status = $('.agent-client small')
  const update = $('[data-settings=update]')
  const refresh = $('[data-settings=refresh]')
  const edit = $('[data-settings=presets]')
  edit.onclick = () => {
    location.hash = '#agents/delegation/edit'
  }
  const toggle = $('[data-chat=model]')
  const client = $('[data-chat=client]')
  const label = $('[data-chat=selection]')
  const buttons = [...panel.querySelectorAll('.agent-presets [data-preset]')]
  let catalog,
    serial = 0,
    checking = false,
    locked = false,
    changing = false,
    state,
    lookup
  function lock(value) {
    locked = value
    permissions.disabled = toggle.disabled = edit.disabled = value || changing
    refresh.disabled = update.disabled = checking || locked || changing
    for (const b of buttons) {
      b.disabled = value || changing
      b.setAttribute('aria-pressed', String(b.dataset.preset === state?.preset))
    }
  }
  function busy(value) {
    checking = value
    lock(locked)
    onProvider()
  }
  function close() {
    area.hidden = true
    toggle.setAttribute('aria-expanded', 'false')
  }
  toggle.onclick = () => {
    area.hidden = !area.hidden
    toggle.setAttribute('aria-expanded', String(!area.hidden))
  }
  $('[data-settings=close]').onclick = close
  function reset(next, installed, force = false) {
    const token = ++serial
    state = next
    catalog = undefined
    update.hidden = true
    client.textContent = ''
    label.textContent = status.textContent = installed ? 'Choosing model…' : 'No client installed'
    label.title = status.title = ''
    busy(installed)
    lookup = installed ? load(force, token) : undefined
    return lookup
  }
  async function load(force, token) {
    try {
      const data = await send('catalog', { refresh: force, discoverLead: true })
      if (token !== serial) return
      catalog = data
      state = data.state
      client.textContent = data.name
      label.textContent = [data.model || 'Client setting', data.effort].filter(Boolean).join(' · ')
      label.title = label.textContent
      status.textContent = data.name + ' ' + (data.version || '· version unavailable')
      status.title = data.executable
      update.hidden = !data.update
    } catch (error) {
      if (token !== serial) return
      label.textContent = status.textContent = 'Client unavailable'
      report(error.message)
    } finally {
      if (token === serial) busy(false)
    }
  }
  for (const b of buttons)
    b.onclick = async () => {
      if (changing || locked || state?.preset === b.dataset.preset) return
      const token = ++serial
      changing = true
      checking = false
      lock(locked)
      onProvider()
      report()
      let failure
      try {
        await selectPreset(b.dataset.preset)
      } catch (error) {
        if (token === serial) failure = error.message
      } finally {
        changing = false
        lock(locked)
        if (token === serial) {
          if ((await reload()) && failure) report(failure)
        } else onProvider()
      }
    }
  refresh.onclick = () => {
    report()
    reset(state, true, true)
  }
  update.onclick = async () => {
    const info = catalog
    if (
      !info?.update ||
      locked ||
      checking ||
      changing ||
      !confirm('Run ' + info.executable + ' ' + info.update + '? Finish work in other sessions first.')
    )
      return
    const token = ++serial
    busy(true)
    status.textContent = 'Updating CLI…'
    try {
      await send('update-client', { provider: info.id, stamp: info.stamp, confirm: true })
      if (token === serial) await reset(state, true, true)
    } catch (error) {
      if (token !== serial) return
      status.textContent = 'Update failed'
      report(error.message)
      busy(false)
    }
  }
  permissions.onchange = () => savePermissions(permissions.checked ? 'ask' : 'allow')
  return {
    selection: () => catalog?.selection,
    provider: () => catalog?.id,
    checking: () => checking || changing,
    revision: () => state?.revision,
    ready: () => lookup,
    cancel() {
      serial++
      catalog = state = lookup = undefined
      checking = false
      close()
    },
    reset,
    lock,
    close,
    setPermissions(value) {
      permissions.checked = value === 'ask'
      const hint = $('#tool-access-hint')
      const text = toolAccess[value].detail + ' Applies to new turns across this library.'
      if (hint.textContent !== text) hint.textContent = text
    }
  }
}
