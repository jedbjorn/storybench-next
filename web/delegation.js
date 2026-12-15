import { esc, icon } from './ui.js'

const tabs = { plugins: 'Plugins', delegation: 'Delegation', setup: 'MCP setup' }
const clients = { codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode' }
const presets = [
  ['iteration', 'Iteration', 'Creator-led arcs, premium design and output checks', 'repeat'],
  ['balanced', 'Balanced', 'High effort with a lighter review option', 'scale'],
  ['eco', 'Eco', 'Lower effort across roles', 'leaf'],
  ['quality', 'Quality', 'High effort across roles', 'sparkles']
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
      ? `<h2>Use Storybench from your own client</h2><p>Copy your client’s setup to connect it to this library through MCP. Your agent can use it even with Storybench closed.</p>
  <div class="stack">${data.connections.map((c) => `<article class="panel"><div class="bar"><h2>${esc(c.name)}</h2><button class="btn" data-do="copy" data-id="${esc(c.id)}">${icon('copy', 15)} Copy setup</button></div><p>${esc(c.instructions)}</p><pre>${esc(c.config)}</pre></article>`).join('')}</div>
  <p>Try asking your agent to open your production and summarize outstanding feedback. For the video or slide pipelines, ask it to call pipeline_skill.</p>`
      : '<div id="view"><p role="status">Reading installed clients…</p></div>'
  }
  </div>`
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
    const blocked = !provider
      ? 'Client unavailable'
      : choice.model && !selected
        ? 'Model unavailable'
        : choice.effort && !efforts.includes(choice.effort)
          ? 'Effort unavailable'
          : ''
    return `<div class="dg-row" data-choice="${i}"><span class="dg-rank">${i + 1}</span>
      ${select('Client', 'provider', names)}${select('Model', 'model', modelOptions)}${select('Effort', 'effort', effortOptions)}
      ${tools(label, i, role.choices.length)}
      ${blocked ? `<small>${blocked} · This choice will be skipped.</small>` : ''}</div>`
  }
  return roles
    .map(
      (role, i) => `<article class="dg-role panel" data-role="${i}">
    <div class="dg-role-head"><h3 title="Role ID · ${esc(role.id)}">${esc(role.label)}</h3>${button('rename', 'Rename ' + role.label, 'pencil')}
    ${tools(role.label, i, roles.length)}</div>
    ${role.choices.map((choice, j) => row(choice, role, j)).join('') || '<small>No choices yet. The lead will handle this work.</small>'}
    <button class="textlink" data-dg="choice" ${role.choices.length >= 12 ? 'disabled' : ''}>${icon('plus', 15)} Add choice</button></article>`
    )
    .join('')
}

function modelSummary({ roles, catalogs, recommendations }) {
  const modelName = ({ provider, model }) => {
    const client = catalogs.find((c) => c.id === provider)
    return client?.models.find((m) => m.id === model)?.name || model || 'Client setting'
  }
  const choiceStatus = ({ provider, model, effort }) => {
    const client = catalogs.find((c) => c.id === provider)
    if (!client) return 'Client unavailable'
    const selected = client.models.find((m) => (model ? m.id === model : m.default))
    if (model && !selected) return 'Model unavailable'
    if (effort && !selected?.efforts.includes(effort)) return 'Effort unavailable'
    return ''
  }
  return roles
    .map(({ id, label, choices }) => {
      const rows = Object.hasOwn(recommendations, id)
        ? recommendations[id]
        : choices.map((choice) => ({ choice }))
      return `<article class="dg-route panel"><h3>${esc(label)}</h3><ol>${
        rows
          .map(
            ({ family, effort, choice, unavailable = choiceStatus(choice) }) => `
      <li><div><b>${esc(family || modelName(choice))}</b> ${effort || choice?.effort ? `<span class="dg-effort">${esc(effort || choice.effort)}</span>` : ''}</div>
        <small ${unavailable ? 'class="dg-unavailable"' : ''}>${[choice && family && modelName(choice), choice && (catalogs.find((c) => c.id === choice.provider)?.name || choice.provider), unavailable].filter(Boolean).map(esc).join(' · ')}</small></li>`
          )
          .join('') || '<li>No choices</li>'
      }</ol></article>`
    })
    .join('')
}

function delegationEditor(el, { api, toast, promptForm }) {
  let state,
    editing = false,
    dirty = false
  async function load(action = 'read', extra = {}) {
    el.setAttribute('aria-busy', 'true')
    try {
      state = await api('delegation', { action, ...extra })
      editing = dirty = false
      draw()
      if (action === 'save') toast('Preset saved')
      if (action === 'reset') toast('Preset restored')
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
    el.innerHTML = `<div class="bar"><h2>Delegation presets</h2>${refresh()}</div>
    <p>Agents automatically share work across all productions using the selected preset. Each client uses its own account and quota.</p>
    <div class="dg-presets">${presets
      .map(
        ([id, label, desc, glyph]) => `
      <button data-dg="preset" data-preset="${id}" aria-pressed="${id === preset}">
      ${icon(glyph, 21)}<span><b>${label}</b><small>${state.customized.includes(id) ? 'Custom choices' : desc}</small></span></button>`
      )
      .join('')}</div>
    <div class="bar dg-table-heading"><h2>${name} ${customized ? badge('Customized') : ''}</h2><div class="actions">
      ${editing ? `<button class="btn" data-dg="role" ${roles.length >= 24 ? 'disabled' : ''}>${icon('plus', 16)} Add role</button>` : `<button class="btn" data-dg="customize">${icon('pencil', 15)} Customize preset</button>`}
    </div></div>
    <p>${editing ? 'Order your preferred clients and models for each role. Saving keeps these choices with this preset.' : preset === 'iteration' ? 'Review proposed arcs in Storybench before spending on design or rendering. Storybench reuses the brief, skips design for precise fixes and checks each new output.' : 'Storybench tries each role’s choices in order. If none are available, the lead handles the work.'}</p>
    ${preset === 'iteration' && !editing ? '<p class="dg-help">New chats prefer Sol or Sonnet when available. Change your chat model in <strong>Agent → Model settings</strong>.</p>' : ''}
    ${warnings.length && !editing ? `<details class="dg-warnings"><summary>${warnings.length} availability note${warnings.length === 1 ? '' : 's'}</summary><ul>${warnings.map((w) => '<li>' + esc(w) + '</li>').join('')}</ul></details>` : ''}
    <div class="dg-table ${editing ? '' : 'dg-summary'}">${editing ? routeTable(state, clientNames(catalogs, roles)) || '<p>Add a role to choose its preferred clients.</p>' : modelSummary(state)}</div>
    ${
      editing
        ? `<div class="dg-save">
      ${customized ? '<button class="textlink" data-dg="reset">Restore original preset</button>' : ''}
      <small>${dirty ? 'Unsaved changes' : ''}</small>
      <button class="btn" data-dg="discard">Cancel</button>
      <button class="btn primary" data-dg="save" ${dirty && roles.length ? '' : 'disabled'}>${icon('check', 16)} Save preset</button>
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
    const [i, j] = indexes(node)
    const choice = state.roles[i].choices[j]
    if (field === 'provider') choice.model = ''
    if (field !== 'effort') choice.effort = ''
    choice[field] = node.value
    changed()
    el.querySelector(`[data-role="${i}"] [data-choice="${j}"] [data-field="${field}"]`)?.focus({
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
      return load('save', { preset, roles: edits })
    }
    if (action === 'discard') return load()
    if (action === 'customize') {
      editing = true
      draw()
      return
    }
    if (action === 'reset') {
      if (confirm('Restore the original choices for this preset?')) return load('reset', { preset })
      return
    }
    const [i, j] = indexes(target)
    const role = roles[i]
    if (action === 'role' || action === 'rename') {
      return promptForm(
        role ? 'Rename role' : 'Add role',
        `
      <label>Role name<input name="label" maxlength="100" required value="${esc(role?.label)}" placeholder="Sound design"></label>
      ${role ? '' : '<label>Role ID<input name="id" maxlength="64" pattern="[a-zA-Z0-9][a-zA-Z0-9_\\x2d]*" placeholder="sound-design" required></label><p>Agents use this ID when requesting a worker.</p>'}`,
        role ? 'Rename' : 'Add role',
        async (form) => {
          const label = form.get('label').trim()
          if (!label) throw Error('Enter a role name.')
          if (role) role.label = label
          else {
            const id = form.get('id').trim()
            if (roles.some((r) => r.id === id)) throw Error('Choose a unique role ID.')
            roles.push({ id, label, choices: [] })
          }
          changed()
          if (!role) el.querySelector('.dg-role:last-child').scrollIntoView({ block: 'center' })
        }
      )
    }
    const list = j === undefined ? roles : role.choices
    const index = Number(j ?? i)
    if (action === 'choice') {
      const provider = catalogs[0]?.id || 'codex'
      role.choices.push({ provider, model: '', effort: '' })
    } else if (action === 'remove') {
      if (j === undefined && !confirm('Remove ' + role.label + ' and its choices from this preset?'))
        return
      list.splice(index, 1)
    } else {
      const next = index + (action === 'up' ? -1 : 1)
      list.splice(next, 0, list.splice(index, 1)[0])
    }
    changed()
  }
  return load()
}

export function mountSettings(el, options) {
  return options.section === 'delegation' ? delegationEditor(el, options) : pluginManager(el, options)
}
