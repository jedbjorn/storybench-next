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

export function clientSettings({ panel, send, select, pref, report, savePermissions }) {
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
    remembered = ''
  const get = () => ({
    model: custom.hidden ? picker.value : custom.value.trim(),
    effort: catalog ? effort.value : remembered
  })
  function summary() {
    const settings = get()
    const current = catalog?.models.find((x) => (settings.model ? x.id === settings.model : x.default))
    const shown = settings.model || current?.id || 'Client setting'
    label.textContent = [shown, settings.effort || current?.defaultEffort].filter(Boolean).join(' · ')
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
            `<option value="${esc(m.id)}">${esc(m.name)}${select.value === 'opencode' ? ' · ' + esc(m.id.split('/')[0]) : ''}${m.default ? ' · Default' : ''}</option>`
        )
        .join('') +
      '<option value="*">Enter model ID…</option>'
    const manual = !!settings.model && !models.some((m) => m.id === settings.model)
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
  function reset(thread) {
    serial++
    catalog = null
    area.hidden = true
    busy(false)
    remembered = thread?.effort ?? localStorage.getItem(pref('effort.' + select.value)) ?? ''
    fill({
      model: thread?.model ?? localStorage.getItem(pref('model.' + select.value)) ?? '',
      effort: remembered
    })
    if (select.value && !select.selectedOptions[0]?.disabled) load()
  }
  async function load(force = false) {
    const provider = select.value,
      token = ++serial
    busy(true)
    status.textContent = 'Reading installed client…'
    status.title = ''
    update.hidden = true
    try {
      const data = await send('catalog', { provider, refresh: force })
      if (token !== serial) return
      const prior = installed.get(provider)
      installed.set(provider, data.version)
      const current = get()
      catalog = data
      fill(current)
      const name = select.options[select.selectedIndex]?.textContent
      status.textContent = name + ' ' + (data.version || '· version unavailable')
      status.title = data.executable
      update.hidden = !data.update
      if (prior && prior !== data.version)
        hint.textContent = 'CLI version changed. Model and effort options refreshed.'
    } catch (error) {
      if (token === serial) {
        status.textContent = 'Client unavailable'
        report(error.message)
      }
    } finally {
      if (token === serial) busy(false)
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
  picker.onchange = () => {
    remembered = ''
    custom.hidden = picker.value !== '*'
    if (!custom.hidden) custom.focus()
    effortOptions('')
  }
  custom.oninput = () => {
    remembered = ''
    effortOptions('')
  }
  effort.onchange = summary
  permissions.onchange = () => savePermissions(permissions.value)
  return {
    get,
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
      localStorage.setItem(pref('model.' + select.value), settings.model)
      localStorage.setItem(pref('effort.' + select.value), settings.effort)
    }
  }
}
