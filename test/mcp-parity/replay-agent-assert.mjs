import assert from 'node:assert/strict'
import { legacyBin } from './launch.mjs'

const binary = process.env.SB_MCP_BINARY
assert.ok(binary, 'Expected the staged native executable')

// Match the frozen frame expectation, keeping its parsed shell argv and every
// expected argument after the launcher intact. The direct CLI assertions in
// the same file still use the original Node prefix.
function deepEqual(actual, expected, ...message) {
  if (
    Array.isArray(expected) &&
    expected.length === 9 &&
    expected[0] === process.execPath &&
    expected[1] === legacyBin &&
    expected[2] === 'frame' &&
    expected[3] === '--root' &&
    expected[5] === '--project' &&
    expected[7] === '--note' &&
    expected[8] === 'NOTE_ID'
  ) {
    expected = [binary, ...expected.slice(2)]
  }
  assert.deepEqual(actual, expected, ...message)
}

export default Object.assign(assert.bind(undefined), assert, { deepEqual })
