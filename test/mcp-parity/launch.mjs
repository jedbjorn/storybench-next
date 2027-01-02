import assert from 'node:assert/strict'
import { isAbsolute, join, relative, sep } from 'node:path'

export const snapshot = process.env.SB_MCP_SNAPSHOT
export const legacyBin = join(snapshot, 'bin', 'storybench.js')

// Every server receives the disposable profile from the runner. In replay,
// also pass the turn/worker settings or local media fixture tools supplied
// by the frozen test. Only use a worker port explicitly set by a fixture.
export function launch(args, scopeEnv, target = process.env.SB_MCP_TARGET) {
  assert.equal(args[0], 'mcp')
  const rootIndex = args.indexOf('--root')
  assert.ok(rootIndex !== -1, 'Expected an explicit fixture root')
  const scratch = relative(process.env.SB_MCP_TRIAL, args[rootIndex + 1])
  assert.ok(scratch && !isAbsolute(scratch) && scratch !== '..' && !scratch.startsWith('..' + sep))
  const env = { STORYBENCH_PORT: '0' }
  for (const [key, value] of Object.entries({ ...process.env, ...scopeEnv })) {
    if (!key.startsWith('SB_MCP_')) env[key] = value
  }
  if (target === 'baseline') return { command: process.execPath, args: [legacyBin, ...args], env }
  assert.equal(target, 'native')
  return { command: process.env.SB_MCP_BINARY, args, env }
}

export function argumentsFor(root, project, surface) {
  const args = ['mcp', '--root', root]
  if (project) args.push('--project', project)
  if (surface) args.push('--surface', Buffer.from(JSON.stringify(surface)).toString('base64url'))
  return args
}
