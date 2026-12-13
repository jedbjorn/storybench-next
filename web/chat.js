import { settingsHTML, clientSettings } from './chat-settings.js'
import { draftName } from './deck.js'
import { esc, icon, when } from './ui.js'

const button = (id, label, symbol) =>
  `<button class="icon-btn" type="button" data-chat="${id}" title="${label}" aria-label="${label}">${icon(symbol, 17)}</button>`
const clock = (sec) => Math.floor(sec / 60) + ':' + String(Math.floor(sec % 60)).padStart(2, '0')
const names = {
  story: 'Story',
  direction: 'Style',
  options: 'Compare',
  review: 'Review',
  release: 'Release',
  history: 'History',
  assets: 'Assets'
}

export function createChat({ api, toast, refresh }) {
  const panel = document.querySelector('#agent-pane')
  const $ = (q) => panel.querySelector(q)
  const drafts = new Map()
  let project,
    page,
    library,
    picked,
    review,
    beat,
    epoch = 0,
    expanded = false,
    providers = [],
    thread,
    live,
    threads = [],
    cursor,
    poll,
    submitting = false
  const send = (action, body = {}) => api('chat/' + project.id, { action, ...body })
  panel.innerHTML = `
    <div class="agent-drag" role="separator" aria-label="Resize chat" tabindex="0" aria-orientation="vertical"></div>
    <div class="agent-top"><span class="agent-emblem">${icon('messages-square', 17)}</span><strong>Agent</strong>
    ${button('history', 'Chat history', 'history')}${button('new', 'New chat', 'square-pen')}${button('hide', 'Close chat', 'panel-right-close')}</div>
    <div class="agent-history" hidden></div>
    <button class="textlink agent-older" data-chat="older" hidden>Earlier messages</button>
    <div class="agent-feed" tabindex="0" aria-label="Messages"></div>
    <div class="agent-progress" role="status" hidden></div>
    <div class="agent-permission" hidden></div>
    <div class="agent-error" role="alert" hidden></div>
    <div class="agent-base">
      <div class="agent-source"><span>${icon('scan', 15)}<b></b></span>${button('clear', 'Clear beat selection', 'x')}${button('copy', 'Copy project context', 'copy')}</div>
      <form class="agent-composer">
        <textarea rows="3" maxlength="24000" aria-label="Message agent" placeholder="Ask about this production…"></textarea>
        <div class="agent-controls">
          <select aria-label="Coding agent"></select>
          ${button('model', 'Model settings', 'sliders-horizontal')}
          <button type="submit" class="btn primary" aria-label="Send message" title="Send message">${icon('arrow-up')}</button>
          <button type="button" class="btn" data-chat="stop" aria-label="Stop agent" title="Stop agent" hidden>${icon('square', 14)}</button>
        </div>
      </form>
      ${settingsHTML}
    </div>`
  const field = $('textarea'),
    select = $('select'),
    feed = $('.agent-feed'),
    history = $('.agent-history'),
    progress = $('.agent-progress'),
    permission = $('.agent-permission'),
    error = $('.agent-error')
  const pref = (key) => 'storybench.agent.' + library + '.' + key
  const settings = clientSettings({ panel, send, select, pref, report: showError })
  const draftKey = () => project?.id + '/' + (thread?.id || 'new')
  function remember() {
    if (project) drafts.set(draftKey(), field.value)
  }
  function showError(text = '') {
    error.textContent = text
    error.hidden = !text
  }
  function snapshot() {
    return {
      mode: project.mode,
      page,
      ...(page === 'story' && beat ? { beatId: beat.id } : {}),
      ...(['assets', 'release'].includes(page) && picked.size ? { files: [...picked] } : {}),
      ...(page === 'review' ? review?.() : {})
    }
  }
  function context() {
    const toggle = document.querySelector('.agent-toggle')
    if (toggle) {
      toggle.setAttribute('aria-expanded', String(expanded))
      if (live && !expanded) toggle.dataset.state = live.approval ? 'Needs permission' : 'Working'
      else delete toggle.dataset.state
    }
    if (!expanded || !project) return
    const s = snapshot(),
      r = s.review
    const info = [s.mode === 'slides' ? 'Slides' : 'Video', names[page]]
    if (beat) info.push(beat.title)
    if (s.files) info.push(s.files.length + ' selected')
    if (r) {
      info[1] = draftName(project.files.find((x) => x.id === r.fileId))
      if (r.slide) info.push('Slide ' + r.slide)
      if (r.stage) info.push('Stage ' + r.stage)
      if (r.time != null) info.push(clock(r.time) + (r.end != null ? '–' + clock(r.end) : ''))
      if (r.box) info.push('Box')
      if (s.noteId) info.push('Feedback')
    }
    const label = info.join(' · ')
    const el = $('.agent-source b')
    if (el.textContent !== label) {
      el.textContent = label
      el.title = label
    }
    $('[data-chat=clear]').hidden = !beat
  }
  function controls() {
    const available = providers.find((x) => x.id === select.value)?.executable
    select.disabled = !!thread || !!live || submitting
    settings.lock(!!live || submitting || !available)
    $('[type=submit]').disabled = !!live || submitting || !available || !field.value.trim()
    $('[data-chat=stop]').hidden = !live
    $('[type=submit]').hidden = !!live
    $('[data-chat=new]').disabled = !!live || submitting
    field.placeholder = available
      ? 'Message ' + (providers.find((x) => x.id === select.value)?.name || 'agent') + '…'
      : 'Copy context for your external agent'
    field.disabled = !available
    select.title = available || 'Client unavailable'
  }
  function configure() {
    select.innerHTML = providers
      .map(
        (x) =>
          `<option value="${x.id}" ${x.executable ? '' : 'disabled'}>${esc(x.name)}${x.executable ? '' : ' · Missing'}</option>`
      )
      .join('')
    select.value =
      thread?.provider ||
      providers.find((x) => x.id === localStorage.getItem(pref('provider')) && x.executable)?.id ||
      providers.find((x) => x.executable)?.id ||
      ''
    settings.reset(thread)
    field.value = drafts.get(draftKey()) || ''
    controls()
  }
  function intro() {
    const ready = providers.some((x) => x.executable)
    const prompt =
      page === 'review'
        ? 'Review this moment'
        : page === 'assets'
          ? 'Work with these files'
          : page === 'direction'
            ? 'Refine the style'
            : 'Shape the story'
    return `<div class="agent-intro"><span>${icon('messages-square', 25)}</span>
      <h2>${ready ? esc(prompt) : 'Bring your agent'}</h2>
      <p>${ready ? 'Your message includes the current view of <strong>' + esc(project.name) + '</strong>. The agent can request a marked still when you’re reviewing a draft.' : 'Install and sign in to Codex, Claude Code or OpenCode, then reopen Storybench. You can also copy the current context into your external agent.'}</p>
      ${ready ? ['What needs my attention?', page === 'review' ? 'Suggest one change here.' : page === 'assets' ? 'How could these fit the story?' : 'Suggest a stronger opening.'].map((x) => `<button type="button" data-chat="suggest">${esc(x)} ${icon('corner-down-left', 14)}</button>`).join('') : '<a href="#agents" class="textlink">Connect agents →</a>'}
      <small>${ready ? 'Send starts the selected CLI in this folder with its own account, tools and permissions. Only run agents in projects you trust.' : ''}</small>
      <code>${esc(library + '/' + project.folder)}</code></div>`
  }
  function message(t, agent) {
    const section = document.createElement('section')
    section.dataset.turn = t.id
    section.innerHTML = `<div class="agent-user"><small>${esc(t.context)}</small>${esc(t.message)}</div><h4>${esc(agent)}${t.model ? ' · ' + esc(t.model) : ''}${t.effort ? ' · ' + esc(t.effort) : ''}</h4><div class="agent-answer"></div><p></p>`

    reply(section, t)
    return section
  }
  function reply(section, t) {
    const text = section.querySelector('.agent-answer')
    if (text.textContent !== t.reply) text.textContent = t.reply
    const failure = section.querySelector('p')
    failure.hidden = !t.error
    failure.textContent = t.error || ''
  }
  function renderTurns(turns, reset) {
    const pinned = reset || feed.scrollHeight - feed.clientHeight - feed.scrollTop < 65
    if (!turns.length) feed.innerHTML = intro()
    else {
      const agent = providers.find((x) => x.id === thread?.provider)?.name
      if (reset || feed.firstElementChild?.dataset.turn !== turns[0].id) feed.replaceChildren()
      for (const [index, t] of turns.entries()) {
        let section = feed.children[index]
        if (!section) {
          section = message(t, agent)
          feed.append(section)
        }
        reply(section, t)
      }
    }
    if (pinned) feed.scrollTop = feed.scrollHeight
  }
  function draw(result, reset = false) {
    if (result.providers) providers = result.providers
    threads = result.threads
    const wasRunning = live
    live = result.live
    if (!live || live.id !== wasRunning?.id) $('[data-chat=stop]').disabled = false
    thread = threads.find((t) => t.id === result.current)
    cursor = result.key
    if (reset) configure()
    if (result.delta && feed.lastElementChild?.dataset.turn === result.delta.id) {
      const pinned = feed.scrollHeight - feed.clientHeight - feed.scrollTop < 65
      reply(feed.lastElementChild, result.delta)
      if (pinned) feed.scrollTop = feed.scrollHeight
    }
    if (!result.delta && (result.turns || reset)) $('.agent-older').hidden = !result.older

    if (result.turns || !thread) renderTurns(result.turns || [], reset)
    const ask = live?.approval
    progress.hidden = !live
    progress.textContent = live ? (ask ? 'Waiting for permission' : live.status) : ''
    if (ask?.id !== permission.dataset.request) {
      permission.replaceChildren()
      if (ask) {
        permission.dataset.request = ask.id
        permission.innerHTML = `<strong>${esc(ask.title)}</strong><pre>${esc(ask.detail)}</pre><div class="actions"><button class="btn" data-chat="deny">Deny</button><button class="btn primary" data-chat="allow">Allow once</button></div>`
      } else delete permission.dataset.request
    }
    permission.hidden = !ask
    controls()
    if (wasRunning && !live) refresh(project.id)
    clearTimeout(poll)
    if (live) poll = setTimeout(() => read(live.chat, false), 400)
    context()
  }
  async function read(id, reset = true) {
    const token = ++epoch
    clearTimeout(poll)
    if (reset) {
      remember()
      field.disabled = true
      showError()
      history.hidden = true
      $('.agent-model').hidden = true
    }
    try {
      const data = await send('read', { id, since: reset ? undefined : cursor })
      if (token !== epoch) return
      if (data.live && id !== undefined && id !== data.live.chat) return read(data.live.chat)
      showError()
      draw(data, reset)
    } catch (e) {
      if (token !== epoch) return
      showError(e.message)
      if (live) poll = setTimeout(() => read(live.chat, false), 1500)
    }
  }
  function open() {
    expanded = true
    document.body.classList.add('with-agent')
    panel.hidden = false
    context()
    if (!submitting) read(thread?.id ?? (field.value ? null : undefined))
  }
  function hide() {
    expanded = false
    panel.hidden = true
    document.body.classList.remove('with-agent')
    context()
  }
  function bind(p, tab, root, selection, getReview) {
    if (p?.id !== project?.id || root !== library) {
      remember()
      epoch++
      clearTimeout(poll)
      thread = live = cursor = undefined
      submitting = false
      feed.replaceChildren()
      $('.agent-older').hidden = true
      field.value = ''
      history.hidden = permission.hidden = progress.hidden = true
      showError()
      if (!p) hide()
    }
    const switched = p?.id !== project?.id
    project = p
    page = tab
    library = root
    picked = selection
    review = getReview
    beat = page === 'story' ? p?.beats.find((b) => b.id === beat?.id) : null
    if (!project) return
    $('.agent-top strong').textContent = project.name
    if (switched) field.value = drafts.get(draftKey()) || ''
    if (!expanded) {
      context()
      return
    }
    if (switched) read()
    else if (!thread && !live) feed.innerHTML = intro()
    context()
  }
  async function submit(e) {
    e.preventDefault()
    if (!field.value.trim() || submitting || live || field.disabled) return
    const token = ++epoch
    submitting = true
    const text = field.value
    const selection = settings.get()
    const provider = select.value
    showError()
    controls()
    try {
      const result = await send('send', {
        text,
        provider,
        ...selection,
        id: thread?.id,
        last: feed.lastElementChild?.dataset.turn,
        surface: snapshot()
      })
      if (token !== epoch) return
      localStorage.setItem(pref('provider'), provider)
      settings.save(selection)
      settings.close()
      drafts.delete(draftKey())
      if (field.value === text) field.value = ''
      draw(result)
    } catch (e) {
      if (token === epoch) showError(e.message)
    } finally {
      if (token === epoch) {
        submitting = false
        controls()
      }
    }
  }
  $('form').onsubmit = submit
  select.onchange = () => {
    settings.reset()
    controls()
  }
  field.oninput = controls
  field.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) submit(e)
  }
  panel.onkeydown = (e) => {
    e.stopPropagation()
    if (e.key === 'Escape') hide()
  }
  panel.onclick = async (e) => {
    const el = e.target.closest('[data-chat]')
    if (!el) return
    const action = el.dataset.chat
    try {
      if (action === 'older') {
        el.disabled = true
        const first = feed.firstElementChild
        try {
          const result = await send('older', { id: thread.id, before: first.dataset.turn })
          if (feed.firstElementChild === first) {
            const height = feed.scrollHeight
            const agent = providers.find((p) => p.id === thread.provider)?.name
            feed.prepend(...result.turns.map((t) => message(t, agent)))
            feed.scrollTop += feed.scrollHeight - height
            el.hidden = !result.older
          }
        } finally {
          el.disabled = false
        }
      }
      if (action === 'hide') hide()
      if (action === 'clear') {
        beat = null
        context()
      }
      if (action === 'suggest') {
        field.value = el.textContent.trim()
        field.focus()
        controls()
      }
      if (action === 'new') {
        beat = null
        await read(null)
      }
      if (action === 'history') {
        history.hidden = !history.hidden
        history.innerHTML =
          threads
            .map(
              (t) =>
                `<div><button data-chat="resume" data-id="${t.id}" ${live || submitting ? 'disabled' : ''}><b>${esc(t.title)}</b><small>${esc(t.provider)} · ${when(t.updated)}</small></button>${live || submitting ? '' : button('delete', 'Delete chat', 'trash-2')}</div>`
            )
            .join('') || '<p>No previous chats for this production.</p>'
      }
      if (action === 'resume') await read(el.dataset.id)
      if (
        action === 'delete' &&
        confirm('Delete this Storybench chat? Production files and the CLI’s own history will stay.')
      ) {
        const id = el.previousElementSibling.dataset.id
        const token = epoch
        await send('delete', { id })
        if (token === epoch) {
          drafts.delete(project.id + '/' + id)
          await read()
        }
      }
      if (action === 'copy') {
        const request = send('brief', { surface: snapshot() })
        await navigator.clipboard.write([
          new ClipboardItem({
            'text/plain': request.then(({ brief }) => new Blob([brief], { type: 'text/plain' }))
          })
        ])
        toast('Project context copied')
      }
      if (['stop', 'allow', 'deny'].includes(action)) {
        el.disabled = true
        await send(action === 'stop' ? 'stop' : 'approve', {
          turn: live.id,
          request: permission.dataset.request,
          allow: action === 'allow'
        })
      }
    } catch (e) {
      el.disabled = false
      showError(e.message)
    }
  }
  const divider = $('.agent-drag')
  function resize(px) {
    const width = Math.max(326, Math.min(px, 620))
    document.body.style.setProperty('--chat-width', width + 'px')
    localStorage.setItem('storybench.chat.width', String(width))
  }
  resize(Number(localStorage.getItem('storybench.chat.width')) || 388)
  divider.onpointerdown = (e) => divider.setPointerCapture(e.pointerId)
  divider.onpointermove = (e) => {
    if (divider.hasPointerCapture(e.pointerId)) resize(innerWidth - e.clientX)
  }
  divider.onkeydown = (e) => {
    if (['ArrowLeft', 'ArrowRight'].includes(e.key))
      resize(panel.offsetWidth + (e.key === 'ArrowLeft' ? 20 : -20))
  }
  return {
    bind,
    context,
    toggle() {
      if (expanded) hide()
      else open()
    },
    beat(item) {
      beat = item
      if (!expanded) open()
      context()
      field.focus()
    }
  }
}
