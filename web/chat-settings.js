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
 <div class="agent-model" id="chat-settings" hidden>
   <div class="bar"><strong>Chat settings</strong>
    <button class="icon-btn" type="button" data-settings="close" aria-label="Close settings">${icon('x', 16)}</button>
   </div>
   <div class="agent-choice" role="group" aria-label="This chat" hidden>
     <div class="bar"><b>This chat</b>
       <small>Following preset</small>
       <button class="textlink" type="button" data-settings="follow" hidden>Follow preset</button>
     </div>
     <label>Provider<select data-settings="provider" aria-label="Provider"></select></label>
     <label>Model<select data-settings="model" aria-label="Model"></select></label>
     <label>Effort<select data-settings="effort" aria-label="Effort"></select></label>
     <small>Workers keep using the app-wide preset.</small>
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
  onChoice,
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
  const choice = $('.agent-choice')
  const provider = $('[data-settings=provider]')
  const model = $('[data-settings=model]')
  const effort = $('[data-settings=effort]')
  const follow = $('[data-settings=follow]')
  const buttons = [...panel.querySelectorAll('.agent-presets [data-preset]')]
  let catalog,
    override,
    retryQuotaAt = Infinity,
    serial = 0,
    checking = false,
    locked = false,
    changing = false,
    state,
    lookup
  function lock(value) {
    locked = value
    permissions.disabled = toggle.disabled = edit.disabled = value || changing
    provider.disabled = follow.disabled = locked || changing
    model.disabled = locked || changing || checking || model.length <= 1
    effort.disabled = locked || changing || checking || effort.length <= 1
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
    if (!area.hidden) {
      area.scrollTop = 0
      if (!choice.hidden) provider.focus({ preventScroll: true })
      else permissions.focus({ preventScroll: true })
    }
  }
  $('[data-settings=close]').onclick = () => {
    close()
    toggle.focus()
  }
  function options(field, list, selected, loading) {
    field.replaceChildren(...list.map(([value, name]) => new Option(name, value)))
    field.value = selected
    if (selected && field.selectedIndex < 0)
      field.add(new Option(selected + (loading ? '' : ' · unavailable'), selected, false, true))
    field.title = field.selectedOptions[0]?.text || ''
  }
  function renderChoices(loading = false) {
    const selected = catalog?.choice || override
    provider.value = selected?.provider || ''
    const models = catalog?.models || []
    const current = models.find((m) => (selected.model ? m.id === selected.model : m.default))
    const inherit = ['', 'Client setting']
    options(
      model,
      [
        inherit,
        ...models.map((m) => [
          m.id,
          selected.provider === 'opencode' && !m.name.includes(m.id) ? m.name + ' · ' + m.id : m.name
        ])
      ],
      selected?.model || '',
      loading
    )
    options(
      effort,
      [inherit, ...(current?.efforts || []).map((e) => [e, e])],
      selected?.effort || '',
      loading
    )
    follow.hidden = !override
    choice.querySelector('small').hidden = !!override
    toggle.classList.toggle('custom', !!override)
    toggle.title =
      (override ? 'This chat' : 'Following preset') +
      ' · ' +
      [client.textContent, label.textContent].filter(Boolean).join(' · ')
  }
  function reset(next, providers, selection) {
    override = selection
    const installed = providers.filter((p) => p.executable)
    choice.hidden = !installed.length
    provider.replaceChildren(...installed.map((p) => new Option(p.name, p.id)))
    return preview(next)
  }
  function preview(next, force = false) {
    const token = ++serial
    const focused = document.activeElement
    retryQuotaAt = Infinity
    state = next
    catalog = undefined
    update.hidden = true
    const installed = !choice.hidden
    client.textContent = ''
    label.textContent = status.textContent = installed ? 'Choosing model…' : 'No client installed'
    label.title = status.title = ''
    renderChoices(installed)
    busy(installed)
    lookup = installed ? load(force, token, focused) : undefined
    return lookup
  }
  function choose(value) {
    if (locked || changing) return
    report()
    onChoice(value)
    override = value
    preview(state)
  }
  provider.onchange = () => choose({ provider: provider.value, model: '', effort: '' })
  model.onchange = () => choose({ provider: provider.value, model: model.value, effort: '' })
  effort.onchange = () => choose({ provider: provider.value, model: model.value, effort: effort.value })
  follow.onclick = () => choose(undefined)
  async function load(force, token, focused) {
    try {
      const data = await send('catalog', { refresh: force, discoverLead: true, override })
      if (token !== serial) return
      catalog = data
      if (data.overQuota) retryQuotaAt = Date.now() + 30000
      state = data.state
      client.textContent = data.name
      label.textContent = [data.model || 'Client setting', data.effort].filter(Boolean).join(' · ')
      if (data.overQuota) label.textContent += ' · At limit'
      label.title = label.textContent
      status.textContent = data.name + ' ' + (data.version || '· version unavailable')
      status.title = data.executable
      update.hidden = !data.update
    } catch (error) {
      if (token !== serial) return
      if (error.status === 429) retryQuotaAt = Date.now() + 30000
      label.textContent = status.textContent =
        error.status === 429 ? 'Usage limit reached' : 'Client unavailable'
      report(error.message)
    } finally {
      if (token === serial) {
        renderChoices()
        busy(false)
        if (!area.hidden && document.activeElement === document.body && choice.contains(focused)) {
          const target = focused === follow || focused.disabled ? provider : focused
          target.focus({ preventScroll: true })
        }
      }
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
    preview(state, true)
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
      if (token === serial) await preview(state, true)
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
    override: () => override,
    provider: () => catalog?.id,
    checking: () => checking || changing,
    retryQuota: () => Date.now() >= retryQuotaAt,
    revision: () => state?.revision,
    ready: () => lookup,
    cancel() {
      serial++
      catalog = state = lookup = override = undefined
      checking = false
      close()
    },
    reset,
    preview,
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
