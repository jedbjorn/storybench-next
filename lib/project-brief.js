import fs from 'node:fs'
import { check, checkedPath, writeText } from './storage-files.js'

export function validateProjectBrief(value) {
  check(
    typeof value === 'string' && value.length <= 16000 && !value.includes('\0') && value.isWellFormed(),
    'Use up to 16,000 characters of text in PROJECT.md.'
  )
}

// PROJECT.md is creator-owned. An external editor may change it without
// touching the manifest revision, so compare the document itself on save.
export function projectBrief(folder, input) {
  const file = checkedPath(folder, 'PROJECT.md')
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  check(!stat || (stat.isFile() && stat.nlink === 1), 'Expected a regular PROJECT.md file.')
  check(!stat || stat.size <= 48000, 'PROJECT.md exceeds the 16,000 character limit.')
  const brief = stat ? fs.readFileSync(file, 'utf8') : ''
  validateProjectBrief(brief)
  if (input === undefined) return { brief }
  validateProjectBrief(input?.brief)
  check(
    input.previous === brief,
    'PROJECT.md changed. Copy your edits and reload the page to compare.',
    409
  )
  if (input.brief !== brief) writeText(file, input.brief)
  return { brief: input.brief }
}
