// Render only the selected page. No browser PDF plugins, scratch files, or active content.
import { execFile } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { runtimeEnv } from './platform.js'
import { promisify } from 'node:util'

const run = promisify(execFile)

async function poppler(tool, file, options = [], suffix = []) {
  if (!isAbsolute(file) || !/\.pdf$/i.test(file)) throw new Error('Expected a PDF draft')
  try {
    const { stdout } = await run(tool, [...options, file, ...suffix], {
      env: { ...runtimeEnv(), LC_ALL: 'C' },
      timeout: 15_000,
      maxBuffer: 20 * 1024 ** 2,
      encoding: 'buffer',
      windowsHide: true
    })
    return stdout
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Install Poppler to review PDF drafts.')
    throw new Error('Could not render this PDF. Check that it opens without a password.')
  }
}

export async function pdfPages(file) {
  const details = await poppler('pdfinfo', file)
  const pages = Number(/^Pages:\s*(\d+)\s*$/m.exec(details.toString())?.[1])
  if (!Number.isInteger(pages) || pages < 1 || pages > 10000)
    throw new Error('Unsupported PDF page count')
  return pages
}

export async function pdfImage(file, page, pixels = 1800) {
  if (!/^[1-9]\d{0,4}$/.test(String(page)) || Number(page) > 10000) throw new Error('Invalid PDF page')
  return poppler('pdftoppm', file, [
    '-png',
    '-scale-to',
    String(pixels),
    '-f',
    String(page),
    '-singlefile'
  ])
}
