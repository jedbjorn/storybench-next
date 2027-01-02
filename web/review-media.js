import { fileVersion } from './changes.js'
import { esc, icon } from './ui.js'

export const isImage = (file) => /\.(avif|gif|jpe?g|png|svg|webp)$/i.test(file.name)
export const isPdf = (file) => /\.pdf$/i.test(file.name)
export const isVideo = (file) => /\.(mp4|m4v|webm|mov|ogv)$/i.test(file.name)

export function stamp(t) {
  const ms = Math.round(t * 1000)
  return (
    [Math.floor(ms / 60000), Math.floor(ms / 1000) % 60]
      .map((v) => String(v).padStart(2, '0'))
      .join(':') +
    '.' +
    String(ms % 1000)
      .padStart(3, '0')
      .slice(0, 1)
  )
}

export function headerTime(note) {
  if (note.slide && note.stage)
    return (
      'Slide ' +
      note.slide +
      ' · Stage ' +
      note.stage +
      (note.stageLabel ? ' · ' + note.stageLabel : '') +
      (note.time != null ? ' · ' + stamp(note.time) : '')
    )
  if (note.slide) return 'Slide ' + note.slide
  if (note.time == null) return 'Draft'
  return stamp(note.time) + (note.end == null ? '' : ' – ' + stamp(note.end))
}

export const tool = (id, label, glyph) =>
  `<button type="button" class="rv-tool" data-rv="${id}" title="${esc(label)}" aria-label="${esc(label)}">${icon(glyph, 18)}</button>`

// Keep the annotation plane exactly on the painted pixels. Containing the whole
// media in a centered frame also supports portrait videos and mixed PDF sizes.
export function fitViewport(stage, frame) {
  let ratio = 16 / 9
  function resize() {
    const w = Math.min(stage.clientWidth, stage.clientHeight * ratio)
    frame.style.width = w + 'px'
    frame.style.height = w / ratio + 'px'
  }
  const observer = new ResizeObserver(resize)
  observer.observe(stage)
  return {
    update(width, height) {
      if (width && height) ratio = width / height
      resize()
    },
    close: () => observer.disconnect()
  }
}

export function mountVideo({ frame, controls, file, ctx, notes, session, ready, clock, jump, fail }) {
  frame.insertAdjacentHTML('afterbegin', '<video preload="auto" playsinline></video>')
  const video = frame.querySelector('video')
  controls.innerHTML = `
    ${tool('play', 'Play', 'play')}
    <output class="rv-time">00:00.0</output>
    <div class="rv-track">
      <input type="range" min="0" max="0" step="0.01" value="0" aria-label="Seek" disabled>
      <div class="rv-markers"></div>
    </div>
    <span class="rv-time rv-total"></span>
    ${tool('sound', 'Mute', 'volume-2')}`
  const seek = controls.querySelector('input')
  const markers = controls.querySelector('.rv-markers')
  const play = controls.querySelector('[data-rv=play]')
  const sound = controls.querySelector('[data-rv=sound]')
  const time = controls.querySelector('output')
  const label = (button, name, glyph) => {
    button.title = button.ariaLabel = name
    button.innerHTML = icon(glyph, 18)
  }
  function tick() {
    session.time = Math.round(video.currentTime * 1000) / 1000
    time.textContent = stamp(session.time)
    seek.value = video.currentTime
    seek.style.setProperty('--played', ((100 * video.currentTime) / video.duration || 0) + '%')
    seek.setAttribute('aria-valuetext', time.textContent)
    clock()
  }
  function go(t) {
    if (!Number.isFinite(video.duration)) return
    video.pause()
    video.currentTime = Math.max(0, Math.min(t, video.duration))
    tick()
  }
  function toggle() {
    if (!video.paused) return video.pause()
    video.play().catch((e) => {
      if (e.name !== 'AbortError') ctx.toast('Playback failed. Try an MP4 or WebM preview.')
    })
  }
  function refreshMarkers() {
    if (!Number.isFinite(video.duration)) return
    markers.replaceChildren()
    for (const note of notes) {
      if (note.resolved || note.time == null) continue
      const marker = document.createElement('button')
      marker.title = marker.ariaLabel = headerTime(note) + ' • ' + note.text
      marker.style.left = Math.min(100, (100 * note.time) / video.duration) + '%'
      marker.onclick = () => jump(note)
      markers.append(marker)
    }
  }
  play.onclick = toggle
  video.onclick = toggle
  video.onplay = () => label(play, 'Pause', 'pause')
  video.onpause = () => label(play, 'Play', 'play')
  video.ontimeupdate = tick
  sound.onclick = () => {
    video.muted = !video.muted
    if (video.muted) label(sound, 'Unmute', 'volume-x')
    else label(sound, 'Mute', 'volume-2')
  }
  seek.oninput = () => go(Number(seek.value))
  video.onerror = () => fail('Could not play this draft. Try an MP4 or WebM preview.')
  video.onloadedmetadata = () => {
    if (!video.videoWidth || !Number.isFinite(video.duration))
      return fail('This file needs a video preview.')
    seek.max = video.duration
    seek.disabled = false
    controls.querySelector('.rv-total').textContent = stamp(video.duration)
    ready(video.videoWidth, video.videoHeight)
    go(session.time || 0)
    refreshMarkers()
  }
  video.src = ctx.media(file)
  return {
    update(_, nextNotes) {
      notes = nextNotes
      refreshMarkers()
    },
    pause: () => video.pause(),
    step: (dir) => go(video.currentTime + 5 * dir),
    goto: (n) => go(n.time ?? 0),
    toggle,
    close() {
      video.ontimeupdate = video.onerror = video.onloadedmetadata = null
      video.pause()
      video.removeAttribute('src')
      video.load()
    }
  }
}

export function mountSlides({ frame, controls, file, files, ctx, session, ready, loading, fail }) {
  const pdf = isPdf(file)
  const images = (rows) =>
    rows
      .filter((f) => isImage(f) && f.kind === file.kind && f.mode === file.mode && !f.missing)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
  let slides = images(files)
  const base = '/pdf/' + encodeURIComponent(ctx.project.id) + '/' + encodeURIComponent(file.id)
  const abort = new AbortController()
  let count = pdf ? 0 : slides.length
  if (!pdf) session.slide = slides.findIndex((f) => f.id === file.id) + 1
  controls.innerHTML = `
    ${tool('prev', 'Previous slide', 'chevron-left')}
    <div class="rv-counter">Slide <input aria-label="Slide number" type="number" min="1" value="1" disabled>
      <span></span></div>
    ${tool('next', 'Next slide', 'chevron-right')}`
  const prev = controls.querySelector('[data-rv=prev]')
  const next = controls.querySelector('[data-rv=next]')
  const page = controls.querySelector('input')
  const total = controls.querySelector('.rv-counter span')
  let picture
  function show(n) {
    if (!count) return
    const to = Math.max(1, Math.min(Math.floor(n) || session.slide, count))
    if (!pdf && to !== session.slide) return ctx.select(slides[to - 1].id)
    page.max = count
    page.value = session.slide = to
    total.textContent = 'of ' + count
    prev.disabled = to <= 1
    next.disabled = to >= count
    page.disabled = count < 2
    loading()
    picture?.remove()
    const img = (picture = new Image())
    img.alt = file.name + ', slide ' + to
    img.onload = () => {
      if (picture === img) ready(img.naturalWidth, img.naturalHeight)
    }
    img.onerror = () => {
      if (picture === img) fail('Could not read this slide.')
    }
    frame.prepend(img)
    img.src = pdf ? base + '/' + to + fileVersion(file) : ctx.media(file)
  }
  const step = (dir) => show(session.slide + dir)
  prev.onclick = () => step(-1)
  next.onclick = () => step(1)
  page.onchange = () => show(Number(page.value))
  page.onkeydown = (e) => {
    if (e.key === 'Enter') page.blur()
  }
  if (pdf) {
    // A cold Poppler start can take longer than the first navigation click.
    // Keep the controls unavailable until show() knows the page bounds.
    prev.disabled = next.disabled = true
    fetch(base, { signal: abort.signal })
      .then(async (response) => {
        const result = await response.json()
        if (!response.ok || !result.pages) throw new Error(result.error || 'Could not open this PDF.')
        count = result.pages
        show(session.slide)
      })
      .catch((e) => {
        if (!abort.signal.aborted) fail(e.message)
      })
  } else show(session.slide)
  return {
    step,
    update(nextFiles) {
      if (pdf) return
      slides = images(nextFiles)
      count = slides.length
      page.max = count
      session.slide = slides.findIndex((f) => f.id === file.id) + 1
      if (document.activeElement !== page) page.value = session.slide
      total.textContent = 'of ' + count
      prev.disabled = session.slide <= 1
      next.disabled = session.slide >= count
      page.disabled = count < 2
    },
    goto: (n) => {
      if (pdf && session.slide !== n.slide) show(n.slide)
    },
    close() {
      abort.abort()
      picture = null
    }
  }
}
