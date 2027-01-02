// Served only on the separate deck origin. Rehearsal and presenter windows
// run the engine without intervention. Only the embedded review needs a bridge.
;(() => {
  if (parent === window) return
  const origin = '__STORYBENCH_ORIGIN__'
  const deck = window.Deck
  const publish = (msg) => parent.postMessage(msg, origin)
  if (!deck) return publish({ type: 'storybench-error', error: 'The deck could not start.' })
  const inventory = deck.inventory()
  let last
  function sync(force = false) {
    const state = deck.state()
    if (state.video) state.video.time = Math.floor(state.video.time * 10) / 10
    const key = JSON.stringify([state.index, state.sub?.index, state.video?.paused, state.video?.time])
    if (!force && key === last) return
    last = key
    const notes =
      [...document.querySelectorAll('.slide.is-active .speaker-notes > *')]
        .map((e) => e.textContent.trim())
        .join('\n\n') ||
      document.querySelector('.slide.is-active .speaker-notes')?.textContent.trim() ||
      ''
    publish({ type: 'storybench-state', state, inventory, notes })
  }
  window.addEventListener('message', (e) => {
    if (e.source !== parent || e.origin !== origin || e.data?.type !== 'storybench-control') return
    const { command, index, stage, time } = e.data
    if (command === 'go' && Number.isInteger(index)) deck.go(index, stage)
    if (command === 'select' && Number.isInteger(index)) deck.select(index)
    if (command === 'replay') deck.replay()
    if (command === 'hold' || (command === 'go' && Number.isFinite(time))) {
      const sub = deck.state().sub
      if (sub?.kind === 'stages') deck.select(sub.index)
      for (const video of document.querySelectorAll('.slide.is-active video')) {
        if (video.closest('[hidden]')) continue
        video.dispatchEvent(new Event('pointerdown'))
        video.pause()
        if (Number.isFinite(time) && time >= 0) video.currentTime = time
      }
    }
    sync(true)
  })
  sync()
  setInterval(sync, 100)
})()
