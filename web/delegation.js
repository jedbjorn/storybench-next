import { esc, icon } from './ui.js'

const tabs = { plugins: 'Plugins', delegation: 'Delegation', setup: 'MCP setup' }
const clients = { codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode' }
const presets = [
  ['balanced', 'Balanced', 'Astra design and Opus editing', 'scale'],
  ['eco', 'Eco', 'Opus design and Sonnet editing', 'leaf'],
  ['quality', 'Quality', 'Premium story, design and assembly', 'sparkles']
]
const option = (id, name, value) =>
  `<option value="${esc(id)}" ${id === value ? 'selected' : ''}>${esc(name)}</option>`
const button = (key, title, glyph, disabled = false) =>
  `<button type="button" class="icon-btn" data-dg="${key}" aria-label="${esc(title)}" title="${esc(title)}" ${disabled ? 'disabled' : ''}>${icon(glyph, 16)}</button>`
const refresh = () => button('refresh', 'Refresh status', 'refresh-cw')
const badge = (text, positive = false) =>
  `<span class="dg-badge ${positive ? 'ready' : ''}">${esc(text)}</span>`

export function agentSettings(data, section = 'plugins') {
  return `<div class="dg-settings">
  <div class="eyebrow">Workspace</div><h1>Connect agents</h1>
  <nav class="tabs">${Object.entries(tabs)
    .map(
      ([id, title]) => `<a href="#agents/${id}" class="${id === section ? 'active' : ''}">${title}</a>`
    )
    .join('')}</nav>
  ${
    section === 'setup'
      ? `<div id="view">
    <article class="dg-canva panel" aria-label="Canva"><p role="status">Checking Canva setup…</p></article>
    <article class="dg-keys panel" aria-labelledby="dg-keys-title">
      <h2 id="dg-keys-title">OpenCode API keys</h2>
      <p>Storybench encrypts these optional keys on the server and gives OpenCode a short-lived token for each launch. Your existing sign-ins stay in place. Storybench manages only the keys you enter here.</p>
      <div class="dg-key-list"></div>
      <form method="post" autocomplete="off" hidden>
        <label>OpenCode provider ID<input id="dg-key-provider" placeholder="ollama-cloud" spellcheck="false" autocapitalize="none" required></label>
        <label>Provider base URL<input id="dg-key-url" type="url" placeholder="https://ollama.com/v1" spellcheck="false" required></label>
        <label>New API key<input id="dg-key-value" type="password" autocomplete="off" spellcheck="false" required></label>
        <div class="actions">
          <button type="button" class="textlink" data-key-action="cancel" hidden>Cancel</button>
          <button type="submit" class="btn primary">Save key</button>
        </div>
      </form>
      <p role="status">Reading saved keys…</p>
      <p class="warning" role="alert" hidden></p>
      <button type="button" class="btn" data-key-action="retry" hidden>Try again</button>
    </article>
  </div>
  <h2>Use Storybench from your own client</h2><p>Copy your client’s setup to connect it to this library through MCP. Your agent can use it even with Storybench closed.</p>
  <div class="stack">${data.connections.map((c) => `<article class="panel"><div class="bar"><h2>${esc(c.name)}</h2><button class="btn" data-do="copy" data-id="${esc(c.id)}">${icon('copy', 15)} Copy setup</button></div><p>${esc(c.instructions)}</p><pre>${esc(c.config)}</pre></article>`).join('')}</div>
  <p>Try asking your agent to open your production and summarize outstanding feedback. For the video or slide pipelines, ask it to call pipeline_skill.</p>`
      : '<div id="view"><p role="status">Reading installed clients…</p></div>'
  }
  </div>`
}

function opencodeKeys(el, { api }) {
  const form = el.querySelector('form')
  if (form.onsubmit) return
  const provider = el.querySelector('#dg-key-provider')
  const baseUrl = el.querySelector('#dg-key-url')
  const key = el.querySelector('#dg-key-value')
  const submit = form.querySelector('[type=submit]')
  const cancel = form.querySelector('[data-key-action=cancel]')
  const retry = el.querySelector('[data-key-action=retry]')
  const list = el.querySelector('.dg-key-list')
  const status = el.querySelector('[role=status]')
  const error = el.querySelector('[role=alert]')
  let keys = []
  let editingProvider
  let busy = false

  function edit(entry) {
    editingProvider = entry?.provider
    provider.value = entry?.provider ?? ''
    provider.readOnly = !!entry
    baseUrl.value = entry?.baseUrl ?? ''
    key.value = ''
    cancel.hidden = !entry
    submit.textContent = entry ? 'Replace key' : 'Save key'
    error.hidden = true
    status.textContent = ''
  }

  function draw() {
    list.innerHTML = keys.length
      ? `<ul>${keys
          .map(
            ({ provider, baseUrl }, index) => `
        <li data-key-index="${index}">
          <div><b>${esc(provider)}</b><small>${esc(baseUrl)}</small></div>
          <div class="actions">
            <button type="button" class="btn" data-key-action="replace" aria-label="Replace key for ${esc(provider)}">Replace</button>
            <button type="button" class="textlink" data-key-action="remove" aria-label="Remove key for ${esc(provider)}">Remove</button>
          </div>
        </li>`
          )
          .join('')}</ul>`
      : '<p>No saved keys.</p>'
  }

  async function load(action, body, trigger, index) {
    busy = true
    form.setAttribute('aria-busy', 'true')
    provider.readOnly = baseUrl.readOnly = key.readOnly = true
    error.hidden = true
    status.textContent = { read: 'Reading saved keys…', save: 'Saving key…', remove: 'Removing key…' }[
      action
    ]
    try {
      const result = await api('opencode/keys', body)
      if (!el.isConnected) return
      if (!Array.isArray(result.keys)) throw new Error('Invalid key list')
      const active = document.activeElement
      keys = result.keys
      draw()
      retry.hidden = true
      form.hidden = false
      if (action === 'save' || (action === 'remove' && editingProvider === body.provider)) edit()
      status.textContent = { read: '', save: 'Key saved.', remove: 'Key removed.' }[action]
      if (active === trigger) {
        if (action === 'read') provider.focus({ preventScroll: true })
        if (action === 'remove') {
          const next =
            list.querySelectorAll('[data-key-action=remove]')[Math.min(index, keys.length - 1)]
          const focus = next ?? provider
          focus.focus({ preventScroll: true })
        }
      }
    } catch (failure) {
      if (!el.isConnected) return
      status.textContent = ''
      error.textContent = {
        read: 'Could not load saved keys.',
        save:
          failure?.status === 400
            ? 'Could not save the key. Check the provider ID, base URL and key, then try again.'
            : 'Could not save the key. Enter the key again to retry.',
        remove: 'Could not remove the key. Try again.'
      }[action]
      error.hidden = false
      if (action === 'read') retry.hidden = false
      if (action === 'save' && form.contains(document.activeElement)) key.focus({ preventScroll: true })
    } finally {
      provider.readOnly = !!editingProvider
      baseUrl.readOnly = key.readOnly = false
      form.removeAttribute('aria-busy')
      busy = false
    }
  }

  form.onsubmit = (event) => {
    event.preventDefault()
    if (busy) return
    const body = { provider: provider.value.trim(), baseUrl: baseUrl.value, key: key.value }
    key.value = ''
    load('save', body)
  }
  el.onclick = (event) => {
    const target = event.target.closest('[data-key-action]')
    if (!target || busy) return
    const action = target.dataset.keyAction
    if (action === 'retry') return load('read', undefined, target)
    if (action === 'cancel') {
      const index = keys.findIndex((entry) => entry.provider === editingProvider)
      edit()
      list.querySelectorAll('[data-key-action=replace]')[index]?.focus({ preventScroll: true })
      return
    }
    const index = Number(target.closest('[data-key-index]').dataset.keyIndex)
    const entry = keys[index]
    if (action === 'replace') {
      edit(entry)
      key.focus({ preventScroll: true })
    } else if (action === 'remove') {
      key.value = ''
      load('remove', { provider: entry.provider, remove: true }, target, index)
    }
  }
  load('read')
}

function canvaSetup(el, { api, toast }) {
  let state
  let failedCheck = false
  function draw(error = '') {
    const { connected, codex, redirectUrl, invalid, message } = state || {}
    const attention = failedCheck || invalid
    const status = !state
      ? 'Unavailable'
      : attention
        ? 'Needs attention'
        : connected
          ? 'Connected'
          : 'Not connected'
    const disconnect = '<button class="textlink" data-canva="disconnect">Disconnect</button>'
    const intro = connected
      ? failedCheck
        ? 'Try checking again or disconnect Canva to sign in again.'
        : (codex ? 'Using your Canva connection in Codex. ' : '') +
          'Ask your agent to create editable thumbnails or work with Canva designs in this library.'
      : 'Connect for editable thumbnails. Storybench uses your Canva sign-in from Codex when available. Otherwise, you’ll sign in with Canva. Connecting uploads nothing.'
    el.innerHTML = `<div class="bar"><h2>Canva ${badge(status, connected && !attention)}</h2>
      <div class="actions">${
        !state
          ? '<button class="btn" data-canva="status">Try again</button>'
          : connected
            ? `${disconnect}<button class="btn" data-canva="check">${failedCheck ? 'Try again' : 'Check connection'}</button>`
            : `${invalid ? disconnect : ''}<button class="btn primary" data-canva="connect">${icon('link-2', 16)} Connect Canva</button>`
      }</div></div>
      <p>${intro}</p>
      ${error || message ? `<p class="warning" role="alert">${esc(error || message)}</p>` : ''}
      ${connected && !attention ? '<small>Available from your next production chat message. Try “Find my latest Canva designs.”</small>' : ''}
      ${
        !connected && redirectUrl
          ? `<details ${error ? 'open' : ''}><summary>Use a Canva developer app</summary>
        <p>If automatic sign-in is unavailable, enable Canva MCP under <b>Outside Canva</b> in the <a class="textlink" href="https://www.canva.com/developers/apps" target="_blank" rel="noopener noreferrer">Developer Portal ${icon('external-link', 13)}</a>. Add this redirect URL and enter your app credentials.</p>
        <div class="dg-redirect"><code>${esc(redirectUrl)}</code>
          <button type="button" class="btn" data-canva="copy">${icon('copy', 15)} Copy redirect URL</button>
        </div>
        <form method="post" autocomplete="off">
          <label>Client ID<input name="client_id" required maxlength="256"></label>
          <label>Client secret<input name="client_secret" type="password" required maxlength="1024"></label>
          <button type="submit" class="btn">Continue to Canva</button>
        </form>
        <small>Storybench saves credentials on this computer, outside the library. Disconnect to remove them.</small>
        </details>`
          : ''
      }`
  }
  async function load(action, credentials) {
    if (el.hasAttribute('aria-busy')) return
    el.setAttribute('aria-busy', 'true')
    const progress = {
      status: 'Checking Canva setup…',
      connect: credentials
        ? 'Opening Canva sign-in…'
        : 'Looking for your Canva connection in Codex… This can take up to 20 seconds.',
      check: 'Checking your Canva connection… This can take up to 20 seconds.',
      disconnect: 'Disconnecting Canva…'
    }
    el.innerHTML = `<div class="bar"><h2>Canva</h2><progress aria-label="Canva setup"></progress></div><p role="status">${progress[action]}</p>`
    try {
      const result = await api('canva', { action, credentials })
      if (!el.isConnected) return
      if (action === 'connect' && result.authorizationUrl)
        return location.assign(result.authorizationUrl)
      state = result
      failedCheck = false
      draw()
      if (action === 'check' && state.connected) toast('Canva connection verified')
      if (action === 'connect' && state.connected) toast('Canva connected')
      if (action === 'disconnect') toast('Canva disconnected')
    } catch (error) {
      if (action === 'check') failedCheck = true
      draw(error.message)
    } finally {
      el.removeAttribute('aria-busy')
    }
  }
  el.onclick = async (event) => {
    const action = event.target.closest('[data-canva]')?.dataset.canva
    if (!action) return
    if (action === 'copy') {
      try {
        await navigator.clipboard.writeText(state.redirectUrl)
        toast('Redirect URL copied')
      } catch {
        toast('Select the redirect URL and copy it manually.')
      }
      return
    }
    if (
      action === 'disconnect' &&
      !confirm(
        state.codex
          ? 'Disconnect Canva from this library? Your Codex sign-in and Canva designs will stay unchanged.'
          : 'Disconnect Canva and remove saved credentials for this library? Your designs will stay in Canva.'
      )
    )
      return
    load(action)
  }
  el.onsubmit = (event) => {
    event.preventDefault()
    const credentials = Object.fromEntries(new FormData(event.target))
    event.target.reset()
    load('connect', credentials)
  }
  load('status')
}

function pluginPage({ ready, source, providers, error }) {
  const pending = providers.filter((p) => p.available && !p.installed)
  const next = `<a class="textlink" href="#agents/delegation">View delegation presets ${icon('arrow-right', 15)}</a>`
  return `<div class="bar"><h2>Production plugins</h2>${refresh()}</div>
    <p>Browser chat includes Storybench Video and Slides. Install these plugins only for use in your own CLI sessions.</p>
    <article class="dg-plugins panel">
      <div class="dg-pair"><div><span>${icon('clapperboard', 24)}</span><div><h3>Storybench Video</h3><small>Cuts, captions and thumbnails</small></div></div>
      <div><span>${icon('presentation', 24)}</span><div><h3>Storybench Slides</h3><small>Slides, reveals and speaker notes</small></div></div></div>
      ${error ? `<p class="warning">${esc(error)}</p>` : ''}
      <div class="dg-client-list">${providers
        .map(
          (p) => `
        <div class="dg-client" data-client="${esc(p.id)}">
          <div><b>${esc(p.name)}</b>${badge(p.updateAvailable ? 'Update available' : p.installed ? 'Installed' : p.available ? 'CLI found' : 'CLI missing', p.installed && !p.updateAvailable)}<small>${esc(p.detail)}</small>${p.versions ? `<small>${esc(p.versions)}</small>` : ''}
          ${p.error ? `<p role="alert">${esc(p.error)}</p>` : ''}</div>
          ${
            p.available
              ? `<div class="actions">${p.managed ? `<button class="textlink" data-dg="remove">Remove</button>` : ''}
          <button class="btn" data-dg="install">${p.updateAvailable ? 'Update' : p.installed ? 'Reinstall' : 'Install both'}</button></div>`
              : ''
          }
        </div>`
        )
        .join('')}</div>
        <div class="dg-source">${icon(ready ? 'folder-check' : 'alert-circle', 16)}<small>${ready ? 'Included with Storybench · ' + esc(source) : 'Reinstall Storybench to restore the bundled tools.'}</small></div>
    </article>
    <div class="bar dg-next">${pending.length ? `<button data-dg="install-all" class="btn primary">${icon('package-plus', 16)} Install for ${pending.length > 1 ? 'all detected clients' : esc(pending[0].name)}</button>` : ''}${next}</div>
    <p class="dg-help">Restart your clients after installation. To use Storybench outside the app, <a href="#agents/setup" class="textlink">copy your MCP setup</a>.</p>`
}

function pluginManager(el, { api, promptForm, toast }) {
  let state
  const load = async (action = 'status', providers = []) => {
    el.setAttribute('aria-busy', 'true')
    if (action === 'install')
      el.innerHTML = '<p role="status">Installing the bundled Storybench plugins…</p>'
    try {
      state = await api('plugins', {
        action,
        providers
      })
      el.innerHTML = pluginPage(state)
      if (action !== 'status')
        toast(
          state.error || state.providers.some((p) => p.error)
            ? 'Check plugin status for details.'
            : 'Plugins updated. Restart your clients.'
        )
    } catch (error) {
      if (state) {
        el.innerHTML = pluginPage(state)
        throw error
      }
      el.innerHTML = `<p class="warning">${esc(error.message)}</p><button class="btn" data-dg="refresh">Try again</button>`
    } finally {
      el.removeAttribute('aria-busy')
    }
  }
  el.onclick = (e) => {
    const action = e.target.closest('[data-dg]')?.dataset.dg
    if (!action || el.hasAttribute('aria-busy')) return
    if (action === 'refresh') return load()
    const targeted = state.providers.filter((p) =>
      action === 'install-all'
        ? p.available && !p.installed
        : p.id === e.target.closest('[data-client]')?.dataset.client
    )
    const remove = action === 'remove'
    const update = !remove && targeted.some((p) => p.updateAvailable)
    const list = targeted
      .map(
        (p) =>
          `<li><b>${esc(p.name)}</b> · ${p.id === 'opencode' ? 'Skills for this library' : 'Plugins for your user account'}</li>`
      )
      .join('')
    promptForm(
      (remove ? 'Remove' : update ? 'Update' : 'Install') + ' both plugins?',
      `
      <ul class="dg-plan">${list}</ul>
      <p>${remove ? 'Your productions and plugin source stay on disk.' : 'Use the bundled plugins in ' + esc(state.source) + '. Only install code you trust.'}</p>
      ${remove ? '' : '<p>Production dependencies and local speech recognition are separate installer options. This step only adds the CLI entry points.</p>'}
      <p>Restart the selected clients for the changes to take effect.</p>`,
      remove ? 'Remove plugins' : update ? 'Update plugins' : 'Install plugins',
      () =>
        load(
          remove ? 'remove' : 'install',
          targeted.map((p) => p.id)
        )
    )
  }
  return load()
}

const clientNames = (catalogs, roles) => {
  const names = new Map(catalogs.map((c) => [c.id, c.name]))
  for (const id of [
    ...Object.keys(clients),
    ...roles.flatMap((r) => r.choices.map((c) => c.provider))
  ]) {
    if (!names.has(id)) names.set(id, (Object.hasOwn(clients, id) ? clients[id] : id) + ' · unavailable')
  }
  return names
}

function choiceStatus(client, model, choice) {
  if (!client) return 'Client unavailable'
  if (client.signInRequired) return 'Client signed out'
  if (choice.model && !model) return 'Model unavailable'
  if (choice.effort && !model?.efforts.includes(choice.effort)) return 'Effort unavailable'
  return ''
}

function routeTable({ roles, catalogs }, names) {
  function tools(label, idx, n) {
    return `<div class="dg-tools">
      ${button('up', 'Move ' + label + ' up', 'arrow-up', idx === 0)}
      ${button('down', 'Move ' + label + ' down', 'arrow-down', idx === n - 1)}
      ${button('remove', 'Remove ' + label, 'x')}</div>`
  }
  function row(choice, role, i) {
    const provider = catalogs.find((c) => c.id === choice.provider)
    const models = provider?.models || []
    const selected = models.find((m) => (choice.model ? m.id === choice.model : m.default))
    const efforts = selected?.efforts || []
    const label = role.label + ' choice ' + (i + 1)
    const modelOptions = new Map([
      ['', 'Client setting'],
      ...models.map((m) => [
        m.id,
        choice.provider === 'opencode' && !m.name.includes(m.id) ? m.name + ' · ' + m.id : m.name
      ])
    ])
    const effortOptions = new Map([['', 'Client setting'], ...efforts.map((e) => [e, e])])
    const select = (title, field, map) => {
      const value = choice[field]
      if (!map.has(value)) map.set(value, value + ' · unavailable')
      if (field === 'effort' && map.size === 1) {
        return `<label>Effort<span class="dg-implicit" title="${choice.model ? 'This model reports no effort options.' : 'Choose an explicit model to set effort.'}">Client setting</span></label>`
      }
      return `<label>${title}<select aria-label="${esc(label + ' ' + title)}" data-field="${field}">${[...map].map(([id, name]) => option(id, name, value)).join('')}</select></label>`
    }
    const blocked = choiceStatus(provider, selected, choice)
    return `<div class="dg-row" data-choice="${i}"><span class="dg-rank">${i + 1}</span>
      ${select('Client', 'provider', names)}${select('Model', 'model', modelOptions)}${select('Effort', 'effort', effortOptions)}
      ${tools(label, i, role.choices.length)}
      ${blocked ? `<small>${blocked} · This choice will be skipped.</small>` : ''}</div>`
  }
  return roles
    .map(
      (role) => `<article class="dg-role panel" data-role="${esc(role.id)}">
    <h3 title="Role ID · ${esc(role.id)}">${esc(role.label)}</h3>
    ${role.choices.map((choice, j) => row(choice, role, j)).join('') || '<small>No choices available.</small>'}
    <button class="textlink" data-dg="choice" ${role.choices.length >= 12 ? 'disabled' : ''}>${icon('plus', 15)} Add choice</button></article>`
    )
    .join('')
}

function modelSummary({ roles, catalogs, recommendations }) {
  const modelName = ({ provider, model }) => {
    const client = catalogs.find((c) => c.id === provider)
    return client?.models.find((m) => m.id === model)?.name || model || 'Client setting'
  }
  const unavailableChoice = (choice) => {
    const client = catalogs.find((c) => c.id === choice.provider)
    const selected = client?.models.find((m) => (choice.model ? m.id === choice.model : m.default))
    return choiceStatus(client, selected, choice)
  }
  return roles
    .map(({ id, label, choices }) => {
      const rows = Object.hasOwn(recommendations, id)
        ? recommendations[id]
        : choices.map((choice) => ({ choice }))
      return `<article class="dg-route panel" data-role="${esc(id)}"><h3>${esc(label)}</h3><ol>${
        rows
          .map(
            ({ family, effort, choice, unavailable = choice && unavailableChoice(choice) }) => `
      <li><div><b>${esc(family || modelName(choice))}</b> ${effort || choice?.effort ? `<span class="dg-effort">${esc(effort || choice.effort)}</span>` : ''}</div>
        <small ${unavailable ? 'class="dg-unavailable"' : ''}>${[choice && family && modelName(choice), choice && (catalogs.find((c) => c.id === choice.provider)?.name || choice.provider), unavailable].filter(Boolean).map(esc).join(' · ')}</small></li>`
          )
          .join('') || '<li>No choices</li>'
      }</ol></article>`
    })
    .join('')
}

function delegationEditor(el, { api, toast, edit = false }) {
  let state,
    dirty = false
  const home = '#agents/delegation'
  async function load(action = 'read', extra = {}) {
    el.setAttribute('aria-busy', 'true')
    try {
      state = await api('delegation', { action, ...extra })
      dirty = false
      draw()
      if (action === 'save' || action === 'reset') {
        toast(action === 'save' ? 'Preset saved' : 'Preset restored')
        location.hash = home
      }
    } catch (error) {
      if (state) toast(error.message)
      else
        el.innerHTML = `<p class="warning">${esc(error.message)}</p><button class="btn" data-dg="refresh">Try again</button>`
    } finally {
      el.removeAttribute('aria-busy')
    }
  }

  function draw() {
    const { roles, catalogs, warnings, preset } = state
    const customized = state.customized.includes(preset)
    const name = presets.find(([id]) => id === preset)[1]
    el.innerHTML = `<div class="bar"><h2>${edit ? 'Edit presets' : 'Delegation presets'}</h2></div>
    <p>${edit ? 'Order your preferred clients and models for each role in this preset.' : 'The selected preset controls main chat and workers across all productions.'}</p>
    <div class="dg-presets">${presets
      .map(
        ([id, label, desc, glyph]) => `
      <button data-dg="preset" data-preset="${id}" aria-pressed="${id === preset}">
      ${icon(glyph, 21)}<span><b>${label}</b><small>${state.customized.includes(id) ? 'Custom choices' : desc}</small></span></button>`
      )
      .join('')}</div>
    <div class="bar dg-table-heading"><h2>${name} ${customized ? badge('Customized') : ''}</h2>
      ${edit ? '' : `<button class="btn" data-dg="edit">${icon('pencil', 15)} Edit presets</button>`}
    </div>
    ${warnings.length && !edit ? `<details class="dg-warnings"><summary>${warnings.length} availability note${warnings.length === 1 ? '' : 's'}</summary><ul>${warnings.map((w) => '<li>' + esc(w) + '</li>').join('')}</ul></details>` : ''}
    <div class="dg-table ${edit ? '' : 'dg-summary'}">${edit ? routeTable(state, clientNames(catalogs, roles)) : modelSummary(state)}</div>
    ${
      edit
        ? `<div class="dg-save">
      ${customized ? '<button class="textlink" data-dg="reset">Restore original preset</button>' : ''}
      <small>${dirty ? 'Unsaved changes' : ''}</small>
      <button class="btn" data-dg="discard">Cancel</button>
      <button class="btn primary" data-dg="save" ${dirty ? '' : 'disabled'}>${icon('check', 16)} Save preset</button>
    </div>`
        : ''
    }`
  }

  function changed() {
    dirty = true
    draw()
  }
  const indexes = (node) => [
    node.closest('[data-role]')?.dataset.role,
    node.closest('[data-choice]')?.dataset.choice
  ]
  el.onchange = (e) => {
    const node = e.target
    const field = node.dataset.field
    if (!field || el.hasAttribute('aria-busy')) return
    const [roleId, index] = indexes(node)
    const choice = state.roles.find(({ id }) => id === roleId).choices[index]
    if (field === 'provider') choice.model = ''
    if (field !== 'effort') choice.effort = ''
    choice[field] = node.value
    changed()
    el.querySelector(`[data-role="${roleId}"] [data-choice="${index}"] [data-field="${field}"]`)?.focus({
      preventScroll: true
    })
  }
  el.onclick = (e) => {
    const target = e.target.closest('[data-dg]')
    if (!target || target.disabled || el.hasAttribute('aria-busy')) return
    const action = target.dataset.dg
    if (action === 'refresh' || action === 'preset') {
      if (action === 'preset' && target.dataset.preset === state.preset) return
      if (dirty && !confirm('Discard unsaved changes to this preset?')) return
      return action === 'refresh'
        ? load('read', { refresh: true })
        : load('select', { preset: target.dataset.preset })
    }
    const { preset, roles, catalogs } = state
    if (action === 'save') {
      const edits = roles.map(({ id, label, choices }) => {
        const original = state.recommendations[id]
        if (Array.isArray(original)) {
          const defaults = original.flatMap((row) => (row.choice ? [row.choice] : []))
          if (JSON.stringify(choices) === JSON.stringify(defaults)) return { id, label }
        }
        return { id, label, choices }
      })
      return load('save', { preset, roles: edits, expected: state.revision })
    }
    if (action === 'discard') return (location.hash = home)
    if (action === 'edit') return (location.hash = home + '/edit')
    if (action === 'reset') {
      if (confirm('Restore the original choices for this preset?'))
        return load('reset', { preset, expected: state.revision })
      return
    }
    const [roleId, j] = indexes(target)
    const { choices } = roles.find(({ id }) => id === roleId)
    const index = Number(j)
    if (action === 'choice') {
      const provider = catalogs[0]?.id || 'codex'
      choices.push({ provider, model: '', effort: '' })
    } else if (action === 'remove') {
      choices.splice(index, 1)
    } else {
      const next = index + (action === 'up' ? -1 : 1)
      choices.splice(next, 0, choices.splice(index, 1)[0])
    }
    changed()
  }
  load()
  return (next) => {
    if (state && next && !dirty && next.revision !== state.revision && !el.hasAttribute('aria-busy'))
      load()
  }
}

export function mountSettings(el, options) {
  if (options.section === 'setup') {
    canvaSetup(el.querySelector('.dg-canva'), options)
    opencodeKeys(el.querySelector('.dg-keys'), options)
    return
  }
  if (options.section === 'delegation') return delegationEditor(el, options)
  pluginManager(el, options)
}
