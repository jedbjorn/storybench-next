import { esc, icon } from './ui.js'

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

export const settingsHTML = `
 <div class="agent-model" hidden>
   <div class="bar"><strong>Next message</strong>
    <button class="icon-btn" type="button" data-settings="close" aria-label="Close settings">${icon('x', 16)}</button>
   </div>
   <label>Model<select aria-label="Model"></select></label>
   <input aria-label="Custom model ID" maxlength="160" placeholder="Custom model ID" hidden>
   <label>Effort<select aria-label="Effort"></select></label>
   <div class="agent-access">
     <label>Tool permissions<select aria-label="Tool permissions" aria-describedby="tool-access-hint">
       ${Object.entries(toolAccess)
         .map(([value, option]) => `<option value="${value}">${option.label}</option>`)
         .join('')}
     </select></label>
     <small id="tool-access-hint" role="status"></small>
   </div>
   <div class="agent-client"><small></small>
     <button class="icon-btn" data-settings="refresh" title="Refresh client and models" aria-label="Refresh client and models">${icon('refresh-cw', 15)}</button>
     <button class="textlink" data-settings="update" hidden>Update CLI</button>
   </div>
   <small class="agent-hint"></small>
 </div>`

export function clientSettings({ panel, send, select, pref, report, savePermissions, onProvider }) {
  const area = panel.querySelector('.agent-model')
  const $ = (q) => area.querySelector(q)
  const picker = $('select'),
    custom = $('input'),
    effort = $('[aria-label=Effort]'),
    permissions = $('[aria-label="Tool permissions"]'),
    status = $('.agent-client small'),
    hint = $('.agent-hint')
  const update = $('[data-settings=update]'),
    refresh = $('[data-settings=refresh]')
  const toggle = panel.querySelector('[data-chat=model]')
  const label = document.createElement('span')
  toggle.append(label)
  const installed = new Map()
  let catalog,
    serial = 0,
    locked = false,
    checking = false,
    automatic = false,
    edited = false,
    lookup,
    remembered = ''
  const get = () => ({
    model: custom.hidden ? picker.value : custom.value.trim(),
    effort: catalog ? effort.value : remembered
  })
  function summary() {
    const settings = get()
    const current = catalog?.models.find((x) => (settings.model ? x.id === settings.model : x.default))
    const shown =
      automatic && checking && !catalog
        ? 'Choosing model…'
        : settings.model || current?.id || 'Client setting'
    label.textContent = catalog?.signInRequired
      ? 'Sign in to ' + select.selectedOptions[0].textContent
      : [shown, settings.effort || current?.defaultEffort].filter(Boolean).join(' · ')
    toggle.title = 'Model settings · ' + label.textContent
    toggle.setAttribute('aria-expanded', String(!area.hidden))
  }
  function effortOptions(value) {
    const id = get().model
    const model = catalog?.models.find((x) => (id ? x.id === id : x.default))
    const levels = model?.efforts || []
    const choices = new Set(levels)
    const setting =
      model?.defaultEffort && choices.has(model.defaultEffort)
        ? 'Client · ' + model.defaultEffort
        : 'Client setting'
    effort.parentElement.hidden = !choices.size
    effort.innerHTML =
      '<option value="">' +
      esc(setting) +
      '</option>' +
      [...choices].map((x) => `<option value="${esc(x)}">${esc(x)}</option>`).join('')
    effort.value = choices.has(value) ? value : ''
    effort.disabled = locked || !choices.size
    hint.textContent = !catalog
      ? ''
      : !catalog.models.length
        ? 'Client did not list models. Use its default or enter an ID.'
        : value && !levels.includes(value)
          ? 'Previous effort unavailable. Using the CLI setting.'
          : model && !levels.length
            ? 'No effort options reported for this model.'
            : !id
              ? 'Client settings can carry over when resuming. Choose a specific model to switch.'
              : 'Changing model or effort keeps this conversation.'
    summary()
  }
  function fill(settings) {
    const models = catalog?.models || []
    const preferred = models.find((x) => x.default)
    picker.innerHTML =
      '<option value="">Client setting' +
      (preferred ? ' · ' + esc(preferred.id) : '') +
      '</option>' +
      models
        .map(
          (m) =>
            `<option value="${esc(m.id)}">${esc(m.name)}${select.value === 'opencode' ? ' · ' + esc(m.id.split('/')[0]) : ''}${m.id === catalog.recommendedModel ? ' · Recommended' : m.default ? ' · CLI default' : ''}</option>`
        )
        .join('') +
      '<option value="*">Enter model ID…</option>'
    const manual =
      (edited && !custom.hidden) || (!!settings.model && !models.some((m) => m.id === settings.model))
    picker.value = manual ? '*' : settings.model
    custom.hidden = !manual
    custom.value = manual ? settings.model : ''
    custom.placeholder = select.value === 'opencode' ? 'provider/model' : 'Model ID'
    effortOptions(settings.effort)
  }
  function busy(value) {
    checking = value
    refresh.disabled = update.disabled = checking || locked
  }
  function lock(value) {
    locked = value
    picker.disabled = custom.disabled = permissions.disabled = value
    effort.disabled = value || effort.options.length <= 1
    busy(checking)
    toggle.disabled = value || !select.value
  }
  function preferences(thread) {
    const model = thread?.model ?? localStorage.getItem(pref('model.' + select.value)) ?? ''
    remembered = thread?.effort ?? localStorage.getItem(pref('effort.' + select.value)) ?? ''
    // Older versions saved two empty strings even if nobody opened the picker.
    automatic =
      !thread && !model && !remembered && !localStorage.getItem(pref('client-setting.' + select.value))
    return { model, effort: remembered }
  }
  function reset(thread, discoverLead = false) {
    serial++
    select.querySelector('[data-detecting]')?.remove()
    catalog = null
    edited = false
    lookup = undefined
    area.hidden = true
    busy(false)
    fill(preferences(thread))
    if (select.value && !select.selectedOptions[0]?.disabled)
      load(false, discoverLead && automatic && [...select.options].filter((o) => !o.disabled).length > 1)
  }
  function load(force = false, discoverLead = false) {
    lookup = readCatalog(force, discoverLead)
    return lookup
  }
  async function readCatalog(force, discoverLead) {
    const provider = select.value,
      token = ++serial
    // Until the CLI is known, allow typing or choosing a specific client,
    // but never show one client's name on a send intended for another.
    if (discoverLead) {
      const option = new Option('Choosing…', '')
      option.hidden = option.disabled = true
      option.dataset.detecting = ''
      select.add(option)
      select.value = ''
    }
    busy(true)
    summary()
    status.textContent = 'Reading installed client…'
    status.title = ''
    update.hidden = true
    try {
      const data = await send('catalog', { provider, refresh: force, discoverLead })
      if (token !== serial) return
      if (
        data.id !== provider &&
        (!discoverLead || ![...select.options].some((o) => o.value === data.id && !o.disabled))
      )
        throw Error('Client changed. Reopen chat to refresh the list.')
      if (discoverLead) select.value = data.id
      const current = data.id !== provider ? preferences() : get()
      const prior = installed.get(data.id)
      installed.set(data.id, data.version)
      catalog = data
      if (automatic) current.model = data.recommendedModel || ''
      fill(current)
      const name = select.options[select.selectedIndex]?.textContent
      status.textContent = name + ' ' + (data.version || '· version unavailable')
      status.title = data.executable
      update.hidden = !data.update
      if (data.signInRequired)
        hint.textContent = 'Sign in to ' + name + ' and refresh, or choose another client.'
      else if (prior && prior !== data.version)
        hint.textContent = 'CLI version changed. Model and effort options refreshed.'
    } catch (error) {
      if (token === serial) {
        status.textContent = 'Client unavailable'
        report(error.message)
      }
    } finally {
      if (token === serial) {
        if (discoverLead) {
          if (!select.value) select.value = provider
          select.querySelector('[data-detecting]')?.remove()
          onProvider()
        }
        busy(false)
        summary()
      }
    }
  }
  function close() {
    area.hidden = true
    summary()
  }
  toggle.onclick = () => {
    if (!area.hidden) return close()
    area.hidden = false
    summary()
    if (!checking) load()
  }
  $('[data-settings=close]').onclick = close
  refresh.onclick = () => load(true)
  update.onclick = async () => {
    const provider = select.value,
      info = catalog,
      token = serial
    if (
      !info?.update ||
      locked ||
      checking ||
      !confirm(
        'Run ' +
          info.executable +
          ' ' +
          info.update +
          '? This checks for and installs a CLI update for your user account. Finish work in other sessions first.'
      )
    )
      return
    busy(true)
    status.textContent = 'Updating CLI…'
    try {
      const result = await send('update-client', { provider, stamp: info.stamp, confirm: true })
      if (token !== serial) return
      await load(true)
      if (provider === select.value)
        hint.textContent =
          result.version === result.previous
            ? 'Updater finished. Version unchanged.'
            : 'Updater finished. Client options refreshed.'
    } catch (error) {
      if (token === serial) {
        status.textContent = 'Update failed'
        report(error.message)
      }
    } finally {
      if (token === serial) busy(false)
    }
  }
  function choose() {
    edited = true
    automatic = false
  }
  picker.onchange = () => {
    choose()
    remembered = ''
    custom.hidden = picker.value !== '*'
    if (!custom.hidden) custom.focus()
    effortOptions('')
  }
  custom.oninput = () => {
    choose()
    remembered = ''
    effortOptions('')
  }
  effort.onchange = () => {
    choose()
    summary()
  }
  permissions.onchange = () => savePermissions(permissions.value)
  return {
    get() {
      const current = get()
      // Recheck the account on retries until a native session exists or
      // the creator has explicitly chosen this model.
      if (
        select.value === 'opencode' &&
        current.model &&
        !edited &&
        current.model !== localStorage.getItem(pref('model.opencode'))
      )
        current.automatic = true
      return current
    },
    ready: () => (automatic ? lookup : undefined),
    reset,
    lock,
    close,
    setPermissions(value) {
      if (permissions.value !== value) permissions.value = value
      const hint = $('#tool-access-hint')
      const text = toolAccess[value].detail + ' Applies to new turns across this library.'
      if (hint.textContent !== text) hint.textContent = text
    },
    save(settings) {
      // Pin the first turn in this thread. Following a recommendation or
      // resuming an old chat must never replace a new-chat preference.
      automatic = false
      if (!edited) return false
      edited = false
      localStorage.setItem(pref('model.' + select.value), settings.model)
      localStorage.setItem(pref('effort.' + select.value), settings.effort)
      const key = pref('client-setting.' + select.value)
      if (settings.model) localStorage.removeItem(key)
      else localStorage.setItem(key, '1')
      return true
    }
  }
}
