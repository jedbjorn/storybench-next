import { chromium, webkit } from 'playwright-core'
import { chromiumExecutable } from '../lib/platform.js'

const useWebkit = process.env.STORYBENCH_BROWSER === 'webkit'
export const movieType = useWebkit ? 'mp4' : 'webm'
export const codec = useWebkit ? ['libx264', '-preset', 'ultrafast'] : ['libvpx', '-speed', '8']

export function launchBrowser() {
  const headless = !process.env.HEADED
  return useWebkit
    ? webkit.launch({ headless })
    : chromium.launch({
        executablePath: chromiumExecutable({ bundled: chromium.executablePath() }),
        headless
      })
}

// Playwright only supports printing fixtures to PDF through Chromium.
// All subsequent upload, review and delivery still use the selected browser.
export async function fixturePDF(page, options) {
  if (!useWebkit) return page.pdf(options)
  const printer = await chromium.launch({
    executablePath: chromiumExecutable({ bundled: chromium.executablePath() })
  })
  try {
    const copy = await printer.newPage()
    await copy.setContent(await page.content())
    return await copy.pdf(options)
  } finally {
    await printer.close()
  }
}
