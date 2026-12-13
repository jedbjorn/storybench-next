import { chromium } from 'playwright-core'
import { chromiumExecutable } from './platform.js'
import { createDeckHost } from './deck-host.js'
import { send } from './server.js'

// Recreate the selected stage on demand. No browser process, screen recordings
// or full slide sheets need to survive the request.
export async function deckFrame(store, projectId, draft, note) {
  const host = await createDeckHost(store, send)
  let browser
  try {
    const { url } = await host.open(projectId, draft.id)
    browser = await chromium.launch({
      executablePath: chromiumExecutable({ bundled: chromium.executablePath() }),
      headless: true
    })
    const page = await browser.newPage({
      viewport: { width: 1366, height: 768 },
      serviceWorkers: 'block'
    })
    page.setDefaultTimeout(10000)
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === host.origin ? route.continue() : route.abort()
    )
    await page.goto(url, { waitUntil: 'domcontentloaded' })
    // Settle transitions before capturing, without reduced-motion mode
    // (which would expose stages the reviewer had not revealed yet).
    await page.addStyleTag({
      content: `
      *, *::before, *::after { animation:none !important; transition:none !important }
      .diagram:not([data-story]) .draw { stroke-dashoffset:0 !important }
    `
    })
    const hasVideo = await page.evaluate(({ slide, slideKey, stage, box }) => {
      const deck = window.Deck
      const row = deck?.inventory()[slide - 1]
      const index = (stage ?? 1) - 1
      if (!row || row.id !== slideKey || index >= (row.sub?.count ?? 1))
        throw new Error('Review stage unavailable')
      document.documentElement.dataset.capture = ''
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
    }, note)
    if (hasVideo) {
      const video = await page.locator('.slide.is-active video:visible').first().elementHandle()
      const target = note.time ?? 0
      await page.waitForFunction((v) => v.readyState >= 1, video)
      await video.evaluate((v, time) => {
        v.currentTime = time
      }, target)
      await page.waitForFunction(
        ({ video, target }) =>
          video.readyState >= 2 && !video.seeking && Math.abs(video.currentTime - target) < 0.1,
        { video, target }
      )
    }
    await page.evaluate(async () => {
      await document.fonts.ready
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })
    const result = await page.screenshot()
    const file = (await store.get(projectId)).files.find((f) => f.id === draft.id)
    if (!file || file.changedAt !== draft.changedAt) throw new Error('Deck changed during capture.')
    return result
  } finally {
    host.close()
    await browser?.close()
  }
}
