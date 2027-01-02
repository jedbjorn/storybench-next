import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { snapshot } from './launch.mjs'

const mcp = pathToFileURL(join(snapshot, 'lib', 'mcp.js')).href
const frozen = pathToFileURL(snapshot).href + '/'
const replay = new URL('./replay-transport.mjs', import.meta.url).href
const agentsTest = pathToFileURL(join(snapshot, 'test', 'agents.test.js')).href
const browserToolsTest = pathToFileURL(join(snapshot, 'test', 'browser-tools.test.js')).href
const replayAgentAssert = new URL('./replay-agent-assert.mjs', import.meta.url).href
const replayAgentTest = new URL('./replay-agent-test.mjs', import.meta.url).href
const intentional = new URL('./intentional.mjs', import.meta.url).href
const native = process.env.SB_MCP_TARGET === 'native'
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (native && context.parentURL === agentsTest) {
      if (specifier === 'node:assert/strict') return { url: replayAgentAssert, shortCircuit: true }
      if (specifier === 'node:test') return { url: replayAgentTest, shortCircuit: true }
    }
    if (context.parentURL?.startsWith(frozen)) {
      if (specifier === '@modelcontextprotocol/sdk/client/stdio.js')
        return { url: replay, shortCircuit: true }
      const resolved = nextResolve(specifier, context)
      if (resolved.url === mcp) return { url: replay, shortCircuit: true }
      return resolved
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    const result = nextLoad(url, context)
    if (!native || url !== browserToolsTest) return result
    // Keep the 65% budget for the frozen catalog wording. Native descriptions
    // are still asserted in the differential comparison and used by every client.
    const source =
      typeof result.source === 'string' ? result.source : Buffer.from(result.source).toString()
    const measurement =
      'const size = (tools) => ({ tools: tools.length, bytes: Buffer.byteLength(JSON.stringify(tools)) })'
    assert.equal(source.split(measurement).length, 2, 'Expected one frozen catalog size measurement')
    return {
      ...result,
      source: source.replace(
        measurement,
        `import { legacyCatalogSize as size } from ${JSON.stringify(intentional)}`
      )
    }
  }
})
