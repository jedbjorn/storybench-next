// Chromium can reuse decoded images with the same URL even with no-store.
export const fileVersion = (file) => (file.changedAt ? '?v=' + encodeURIComponent(file.changedAt) : '')

const structural = (pages) =>
  ['brief', 'assets', 'review', 'direction'].every((name) => pages.includes(name))

// A row can invalidate multiple screens without changing the manifest revision
// (for example a project brief, a new proposal or a replaced file).
export function affectsPage({ id, parentId, pages, removed }, page, project) {
  const parent = project && id && id === project.productionId
  if (removed && (parent || id === project?.id)) return true
  if (!pages.includes(page)) return false
  if (!project || !id || id === project.id) return true
  if (page === 'overview') return parentId === project.id
  // Parent structural changes affect every tab (including the project name).
  // Otherwise only Story and Direction display inherited content.
  if (!parent) return false
  return page === 'story' || page === 'direction' || structural(pages)
}

export function watchChanges({ api, current, activity, refresh, refreshRoster, canSync }) {
  let cursor, timer, request
  let paused = true
  let dirty = false
  let navigation = false
  let picker = false
  let again = false
  let delay = 1800
  function schedule(ms) {
    clearTimeout(timer)
    if (!paused && !document.hidden) timer = setTimeout(check, ms)
  }
  function wake() {
    if (request) again = true
    else schedule(0)
  }
  async function check() {
    if (paused || document.hidden || request) return
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 15000)
    request = controller
    again = false
    try {
      if (cursor === undefined) return await refresh(false)
      const { page, project, decisions, roster } = current()
      const query = new URLSearchParams({ since: cursor })
      if (decisions) query.set('project', project.id)
      const next = await api('changes?' + query, null, controller.signal)
      if (controller.signal.aborted) return
      // Record the invalidation before advancing. A form can stay open through
      // many polls. Only an installed snapshot clears the pending work.
      dirty ||=
        (next.reset && !['agents', 'cost'].includes(page)) ||
        next.changes.some((row) => affectsPage(row, page, project)) ||
        (decisions?.isConnected && decisions.dataset.postureRevision !== String(next.postureRevision))
      // The sidebar shows membership and note/release counts. Story also
      // shows each sibling's artwork and last update time.
      if (roster) {
        for (const row of next.changes) {
          // A duplicate's heading links to its source even after that
          // production has been archived and left the sidebar.
          if (
            row.id === project.sourceId &&
            row.parentId === roster &&
            (row.removed || structural(row.pages))
          )
            navigation = true
          if (row.id !== roster) continue
          navigation ||= row.pages.includes('navigation')
          picker ||= page === 'story' && row.pages.includes('picker')
        }
      }
      cursor = next.cursor
      activity(next)
      if (dirty && canSync()) await refresh(true, controller.signal)
      else if ((navigation || picker) && !document.hidden) {
        // Read compact summaries only. This snapshot does not cover the
        // active editor, so keep polling from the feed cursor above.
        const state = await api('state?project=', null, controller.signal)
        if (controller.signal.aborted) return
        refreshRoster(state, navigation, picker)
        navigation = picker = false
      }
      delay = 1800
    } catch {
      // Retry an interrupted read from its last cursor, or retry a failed paint
      // even if the next batch contains no new rows.
      if (request === controller) delay = Math.min(delay * 2, 15000)
    } finally {
      clearTimeout(timeout)
      if (request === controller) {
        request = null
        schedule(again ? 0 : delay)
      }
    }
  }

  window.addEventListener('focus', wake)
  window.addEventListener('online', wake)
  window.addEventListener('pageshow', wake)
  document.addEventListener('visibilitychange', wake)
  // A deferred media replacement can resume as soon as the player pauses.
  // Recheck the cursor first in case another replacement arrived during play.
  const resume = () => dirty && wake()
  for (const event of ['close', 'reset', 'pause']) document.addEventListener(event, resume, true)
  return {
    wake,
    invalidate() {
      dirty = true
      wake()
    },
    // Navigation and explicit saves supersede any in-flight read. Use the
    // cursor from that state response, never a baseline taken after painting.
    pause() {
      paused = true
      clearTimeout(timer)
      request?.abort()
      request = null
    },
    retry() {
      paused = false
      cursor = undefined
      schedule(delay)
    },
    snapshot(value) {
      paused = false
      cursor = value
      dirty = false
      navigation = picker = false
      delay = 1800
      if (!request) schedule(delay)
    }
  }
}

// Reuse matching rows and controls in markup-only regions. Mounted children
// (players, editors, etc.) have their own update functions and are left intact.
export function paint(host, html, keep) {
  if (!host.firstChild) {
    host.innerHTML = html
    return
  }
  const template = document.createElement('template')
  template.innerHTML = html
  patch(host, template.content, keep)
}

function key(node) {
  if (node.nodeType !== 1) return node.nodeName
  return node.nodeName + ':' + (node.id || node.dataset.key || node.classList[0] || '')
}

function patch(host, next, keep) {
  const rows = new Map()
  for (const child of host.childNodes) {
    const id = key(child)
    if (!rows.has(id)) rows.set(id, [])
    rows.get(id).push(child)
  }
  for (const list of rows.values()) list.reverse()
  let before = host.firstChild
  for (const fresh of [...next.childNodes]) {
    const item = rows.get(key(fresh))?.pop()
    if (!item) {
      host.insertBefore(fresh, before)
      continue
    }
    if (item !== before) {
      // Keep selection, focus and playback when a preceding row disappears.
      if (host.moveBefore) host.moveBefore(item, before)
      else host.insertBefore(item, before)
    }
    before = item.nextSibling
    if (item.nodeType !== 1) {
      if (item.nodeValue !== fresh.nodeValue) item.nodeValue = fresh.nodeValue
      continue
    }
    if ((keep && item.matches(keep)) || item.isEqualNode(fresh)) continue
    if (fresh.dataset.poster && item.getAttribute('src') === fresh.dataset.poster) continue
    if (item.tagName === 'DETAILS') fresh.open = item.open
    for (const name of item.getAttributeNames())
      if (!fresh.hasAttribute(name)) item.removeAttribute(name)
    for (const { name, value } of fresh.attributes)
      if (item.getAttribute(name) !== value) item.setAttribute(name, value)
    if (fresh.firstChild || item.firstChild) patch(item, fresh, keep)
    if (item.type === 'checkbox') item.checked = fresh.checked
    if (item.tagName === 'TEXTAREA' || (item.tagName === 'INPUT' && fresh.hasAttribute('value'))) {
      if (item.value !== item.defaultValue) item.value = item.defaultValue
    }
  }
  while (before) {
    const stale = before
    before = before.nextSibling
    stale.remove()
  }
}
