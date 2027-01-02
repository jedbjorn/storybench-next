(note) => {
  const style = document.createElement('style')
  style.textContent = `
    *, *::before, *::after { animation:none !important; transition:none !important }
    .diagram:not([data-story]) .draw { stroke-dashoffset:0 !important }
  `
  document.head.append(style)

  const deck = window.Deck
  document.documentElement.dataset.capture = ''
  if (!note) {
    deck.go(0, 0)
    return false
  }
  const { slide, slideKey, stage, box } = note
  const row = deck?.inventory()[slide - 1]
  const index = (stage ?? 1) - 1
  if (!row || row.id !== slideKey || index >= (row.sub?.count ?? 1))
    throw new Error('Review stage unavailable')
  deck.go(slide - 1, index)
  const current = document.querySelector('.slide.is-active')
  const video = [...current.querySelectorAll('video')].find((v) => !v.closest('[hidden]'))
  if (video) {
    video.dispatchEvent(new Event('pointerdown'))
    video.pause()
    video.removeAttribute('poster')
    video.preload = 'auto'
  }
  if (box) {
    const rect = document.createElement('div')
    Object.assign(rect.style, {
      zIndex: '2147483647',
      position: 'fixed',
      boxSizing: 'border-box',
      border: '3px solid #ff3423',
      left: box.x * 100 + '%',
      top: box.y * 100 + '%',
      width: box.w * 100 + '%',
      height: box.h * 100 + '%'
    })
    document.body.append(rect)
  }
  return !!video
}
