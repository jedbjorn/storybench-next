import { esc, icon } from './ui.js'

const tabs = { plugins: 'Plugins', delegation: 'Delegation', setup: 'MCP setup' }
const clients = { codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode' }
const presets = [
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
  const next = `<a class="textlink" href="#agents/delegation">Choose delegation settings ${icon('arrow-right', 15)}</a>`
  return `<div class="bar"><h2>Production plugins</h2>${refresh()}</div>
    <p>Install both pipelines to build video drafts and live slide decks. You can skip this step and work with existing files.</p>
    <article class="dg-plugins panel">
      <div class="dg-pair"><div><span>${icon('clapperboard', 24)}</span><div><h3>Video pipeline</h3><small>Cuts, captions and thumbnails</small></div></div>
      <div><span>${icon('presentation', 24)}</span><div><h3>Presentation pipeline</h3><small>Slides, reveals and speaker notes</small></div></div></div>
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
        <div class="dg-source">${icon(ready ? 'folder-check' : 'download', 16)}<small>${ready ? 'Local source · ' + esc(source) : 'Installing requires a download from github.com/jedbjorn/ai-plugins.'}</small></div>
    </article>
    <div class="bar dg-next">${pending.length ? `<button data-dg="install-all" class="btn primary">${icon('package-plus', 16)} Install for ${pending.length > 1 ? 'all detected clients' : esc(pending[0].name)}</button>` : ''}${next}</div>
    <p class="dg-help">Restart your clients after installation. To use Storybench outside the app, <a href="#agents/setup" class="textlink">copy your MCP setup</a>.</p>`
}

function pluginManager(el, { api, promptForm, toast }) {
  let state
  const load = async (action = 'status', providers = []) => {
    el.setAttribute('aria-busy', 'true')
    try {
      state = await api('plugins', {
        action,
        providers,
        ...(action === 'install' && !state.ready ? { download: true } : {})
      })
      el.innerHTML = pluginPage(state)
      if (action !== 'status')
        toast(
          state.error || state.providers.some((p) => p.error)
            ? 'Check plugin status for details.'
            : 'Plugins updated. Restart your clients.'
        )
    } catch (error) {
      if (state) throw error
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
    const download = !remove && !state.ready
    promptForm(
      (remove ? 'Remove' : update ? 'Update' : 'Install') + ' both pipelines?',
      `
      <ul class="dg-plan">${list}</ul>
      <p>${remove ? 'Your productions and plugin source stay on disk.' : download ? 'This downloads a pinned copy of github.com/jedbjorn/ai-plugins. Only install code you trust.' : 'Use the local plugins in ' + esc(state.source) + '. Only install code you trust.'}</p>
      <p>Restart the selected clients for the changes to take effect.</p>`,
      remove
        ? 'Remove plugins'
        : download
          ? 'Download and install'
          : update
            ? 'Update plugins'
            : 'Install plugins',
      () =>
        load(
          remove ? 'remove' : 'install',
          targeted.map((p) => p.id)
        )
    )
  }
  return load()
}

const clientNames = (catalogs, policy) => {
  const names = new Map(catalogs.map((c) => [c.id, c.name]))
  for (const id of [
    ...Object.keys(clients),
    ...policy.allowed,
    ...policy.roles.flatMap((r) => r.choices.map((c) => c.provider))
  ]) {
    if (!names.has(id)) names.set(id, (Object.hasOwn(clients, id) ? clients[id] : id) + ' · unavailable')
  }
  return names
}

function routeTable({ policy, catalogs }, names) {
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
    const blocked = !policy.allowed.includes(choice.provider)
      ? 'Client not allowed'
      : !provider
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
  return policy.roles
    .map(
      (role, i) => `<article class="dg-role panel" data-role="${i}">
    <div class="dg-role-head"><h3 title="Role ID · ${esc(role.id)}">${esc(role.label)}</h3>${button('rename', 'Rename ' + role.label, 'pencil')}
    ${tools(role.label, i, policy.roles.length)}</div>
    ${role.choices.map((choice, j) => row(choice, role, j)).join('') || '<small>No choices yet. This role will use the fallback.</small>'}
    <button class="textlink" data-dg="choice" ${role.choices.length >= 12 ? 'disabled' : ''}>${icon('plus', 15)} Add choice</button></article>`
    )
    .join('')
}

function modelSummary({ policy, catalogs, recommendations }) {
  const modelName = ({ provider, model }) => {
    const client = catalogs.find((c) => c.id === provider)
    return client?.models.find((m) => m.id === model)?.name || model || 'Client setting'
  }
  const choiceStatus = ({ provider, model, effort }) => {
    const client = catalogs.find((c) => c.id === provider)
    if (!policy.allowed.includes(provider)) return 'Client not allowed'
    if (!client) return 'Client unavailable'
    const selected = client.models.find((m) => (model ? m.id === model : m.default))
    if (model && !selected) return 'Model unavailable'
    if (effort && !selected?.efforts.includes(effort)) return 'Effort unavailable'
    return ''
  }
  return policy.roles
    .map(({ id, label, choices }) => {
      const rows = recommendations?.[id] || choices.map((choice) => ({ choice }))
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

function delegationEditor(el, { api, data, projectId: target, toast, promptForm }) {
  const user = target === 'preferences'
  const projectId = user ? undefined : target
  const project = data.projects.find((p) => p.id === projectId)
  if (projectId && !project) {
    el.innerHTML =
      '<p>Production unavailable. <a class="textlink" href="#agents/delegation">View library defaults</a></p>'
    return
  }
  let state,
    dirty = false,
    preview = '',
    editingModels = false,
    selectedMode = project?.mode
  const scope = user ? 'user' : 'permissions'
  const localSource = project ? 'production' : 'library'
  const load = async (action = 'read', extra = {}) => {
    if (el.hasAttribute('aria-busy')) return
    el.setAttribute('aria-busy', 'true')
    try {
      state = await api('delegation', { action, projectId, scope, ...extra })
      editingModels = user ? !state.preset : state.roleSource === localSource
      preview =
        action === 'preset'
          ? presets.find(([id]) => id === extra.preset)[1] + ' preset'
          : action === 'import'
            ? (extra.mode === 'video' ? 'Video' : 'Slide') + ' profile'
            : ''
      dirty = !!preview
      draw()
      if (action === 'save')
        toast(
          user
            ? 'Model preferences saved'
            : project
              ? 'Production override saved'
              : 'Library permissions saved'
        )
      if (action === 'reset') toast('Using library defaults')
    } catch (error) {
      if (state) toast(error.message)
      else
        el.innerHTML = `<p class="warning">${esc(error.message)}</p><button class="btn" data-dg="refresh">Try again</button>`
    } finally {
      el.removeAttribute('aria-busy')
    }
  }

  function draw() {
    const { policy, catalogs, inherited, configured, warnings, preset, roleSource } = state
    const names = clientNames(catalogs, policy)
    const presetLabel = presets.find(([id]) => id === preset)?.[1]
    const status = preview
      ? preview + ' · Preview'
      : dirty
        ? 'Unsaved changes'
        : user
          ? presetLabel || 'Custom'
          : !configured
            ? 'Not yet configured'
            : inherited
              ? 'Using library defaults'
              : project
                ? 'Production override'
                : 'Library permissions saved'
    const choices = (map, key) =>
      Object.entries(map)
        .map(([id, label]) => option(id, label, policy[key]))
        .join('')
    const canReset = project && configured && !inherited
    const modelSource = roleSource === 'library' ? 'Library model override' : 'Desktop model preferences'
    el.innerHTML = `<div class="dg-scope bar">
      <div><h2>${user ? 'Model preferences' : 'Delegation permissions'}</h2>${badge(status, configured && !dirty)}</div>
      <div><select aria-label="Profile scope" data-field="scope">${option('preferences', 'Desktop model preferences', target)}${option('', 'Library permissions', target || '')}${data.projects.map((p) => option(p.id, p.name, target)).join('')}</select>${refresh()}</div>
    </div>
    <p>${user ? 'Choose your preferred worker models across Storybench libraries, video and slides.' : project ? `Set permissions for <a class="textlink" href="#p/${project.id}">${esc(project.name)} ${icon('arrow-up-right', 14)}</a>.` : 'Set delegation permissions for this library.'}</p>
    ${
      user
        ? `<div class="dg-presets">${presets
            .map(
              ([id, label, desc, glyph]) => `
      <button data-dg="preset" data-preset="${id}" aria-pressed="${id === preset && !editingModels}">
      ${icon(glyph, 21)}<span><b>${label}</b><small>${desc}</small></span></button>`
            )
            .join('')}</div>`
        : ''
    }
    ${
      project
        ? `<div class="dg-import"><select aria-label="Pipeline profile" data-field="pipeline">${option('video', 'Video profile', selectedMode)}${option('slides', 'Slide profile', selectedMode)}</select>
    <button class="textlink" data-dg="import">${icon('file-input', 16)} Preview import</button></div>`
        : ''
    }
    ${
      user
        ? ''
        : `<section class="dg-permissions panel">
      <div class="dg-controls">
        <label>Delegation mode<select data-field="mode">${choices({ ask: 'Ask before delegating', auto: 'Automatic', off: 'Off' }, 'mode')}</select></label>
        <label>Workers at once<select data-field="limit">${Array.from({ length: 6 }, (_, i) => option(i + 1, i + 1, policy.limit)).join('')}</select></label>
        <label>If no choice is available<select data-field="fallback">${choices({ ask: 'Ask me', self: 'Keep with lead agent' }, 'fallback')}</select></label>
      </div>
      <h4>Permitted clients</h4>
      <div class="dg-allowed">${[...names]
        .map(([id, name]) => {
          const catalog = catalogs.find((c) => c.id === id)
          return `<label title="${esc(catalog?.version || '')}"><input type="checkbox" data-field="allow" value="${esc(id)}" ${policy.allowed.includes(id) ? 'checked' : ''}> ${esc(name)}</label>`
        })
        .join('')}</div>
      <p class="dg-policy">${policy.mode === 'auto' ? '<strong>Automatic delegation can consume extra quota.</strong> ' : policy.mode === 'off' ? '<strong>Delegation is off.</strong> ' : ''}Workers may share project content with permitted client accounts. External MCP requests always need initial approval in Storybench.</p>
    </section>`
    }
    ${warnings.length && (!dirty || preview) ? `<details class="dg-warnings" ${preview ? 'open' : ''}><summary>${warnings.length} profile note${warnings.length === 1 ? '' : 's'}</summary><ul>${warnings.map((w) => '<li>' + esc(w) + '</li>').join('')}</ul></details>` : ''}
    <div class="bar dg-table-heading"><h2>Worker roles</h2><div class="actions">
      ${editingModels ? `<button class="btn" data-dg="role" ${policy.roles.length >= 24 ? 'disabled' : ''}>${icon('plus', 16)} Add role</button>` : user || project ? '<button class="btn" data-dg="customize">Customize model choices</button>' : ''}
      ${!user && editingModels ? '<button class="textlink" data-dg="use-desktop">Use inherited model choices</button>' : ''}
    </div></div>
    <p>${user || editingModels ? 'Storybench tries the first available choice for each role.' : roleSource === localSource ? 'Inherited model choices will apply after saving.' : `${modelSource} · <a class="textlink" href="#agents/delegation${roleSource === 'library' ? '' : '/preferences'}">Edit model preferences</a>`}</p>
    <div class="dg-table ${editingModels ? '' : 'dg-summary'}">${editingModels ? routeTable(state, names) || '<p>Add a role to choose its preferred clients.</p>' : roleSource !== localSource ? modelSummary(state) : ''}</div>
    <div class="dg-save">
      <small>${dirty ? 'Save to apply your changes' : ''}</small>
      ${canReset ? '<button class="textlink" data-dg="reset">Use library defaults</button>' : ''}
      ${dirty ? '<button class="btn" data-dg="discard">Discard</button>' : ''}
      <button class="btn primary" data-dg="save" ${user && !dirty ? 'disabled' : ''}>${icon('check', 16)} ${user ? 'Save model preferences' : project ? 'Save override' : 'Save permissions'}</button>
    </div>`
  }

  function changed() {
    dirty = true
    preview = ''
    draw()
  }
  const discard = () => !dirty || !!preview || confirm('Discard the unsaved changes to this profile?')
  const indexes = (node) => [
    node.closest('[data-role]')?.dataset.role,
    node.closest('[data-choice]')?.dataset.choice
  ]
  el.onchange = (e) => {
    const node = e.target
    const field = node.dataset.field
    if (!field || el.hasAttribute('aria-busy')) return
    if (field === 'pipeline') {
      selectedMode = node.value
      return
    }
    if (field === 'scope') {
      if (discard()) location.hash = 'agents/delegation' + (node.value ? '/' + node.value : '')
      else node.value = target || ''
      return
    }
    const p = state.policy
    const [i, j] = indexes(node)
    if (field === 'allow') {
      if (node.checked) p.allowed.push(node.value)
      else p.allowed = p.allowed.filter((x) => x !== node.value)
    } else if (j !== undefined) {
      const choice = p.roles[i].choices[j]
      if (field === 'provider') choice.model = ''
      if (field !== 'effort') choice.effort = ''
      choice[field] = node.value
    } else p[field] = field === 'limit' ? Number(node.value) : node.value
    changed()
    const area = j !== undefined ? el.querySelector(`[data-role="${i}"] [data-choice="${j}"]`) : el
    const control = [...area.querySelectorAll(`[data-field="${field}"]`)].find(
      (x) => x.value === node.value
    )
    control?.focus({ preventScroll: true })
  }
  el.onclick = (e) => {
    const target = e.target.closest('[data-dg]')
    if (!target || target.disabled || el.hasAttribute('aria-busy')) return
    const action = target.dataset.dg
    if (action === 'save') {
      const { roles, ...permissions } = state.policy
      return load(
        'save',
        user
          ? { preference: editingModels ? { roles } : { preset: state.preset } }
          : { policy: editingModels ? { ...permissions, roles } : permissions }
      )
    }
    if (action === 'discard') return load()
    if (action === 'customize') {
      editingModels = true
      changed()
      return
    }
    if (action === 'use-desktop') {
      editingModels = false
      changed()
      return
    }
    if (action === 'reset') {
      if (confirm('Remove this production’s override and use the library defaults?'))
        return load('reset')
      return
    }
    if (['refresh', 'preset', 'import'].includes(action)) {
      if (!discard()) return
      if (action === 'refresh') return load('read', { refresh: true })
      return load(
        action,
        action === 'import' ? { mode: selectedMode } : { preset: target.dataset.preset }
      )
    }
    const [i, j] = indexes(target)
    const { policy, catalogs } = state
    const role = policy.roles[i]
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
            if (policy.roles.some((r) => r.id === id)) throw Error('Choose a unique role ID.')
            policy.roles.push({ id, label, choices: [] })
          }
          changed()
          if (!role) el.querySelector('.dg-role:last-child').scrollIntoView({ block: 'center' })
        }
      )
    }
    const list = j === undefined ? policy.roles : role.choices
    const index = Number(j ?? i)
    if (action === 'choice') {
      const provider = policy.allowed[0] || catalogs[0]?.id || 'codex'
      role.choices.push({ provider, model: '', effort: '' })
    } else if (action === 'remove') {
      if (j === undefined && !confirm('Remove ' + role.label + ' and its choices from the profile?'))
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
