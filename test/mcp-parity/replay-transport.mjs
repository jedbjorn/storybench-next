import assert from 'node:assert/strict'
import { basename, normalize } from 'node:path'
import { StdioClientTransport as SdkTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { argumentsFor, launch, legacyBin } from './launch.mjs'

let starts = 0
let calls = 0

class TracedTransport extends SdkTransport {
  async start() {
    await super.start()
    ++starts
  }

  send(message) {
    if (message.method === 'tools/call') ++calls
    return super.send(message)
  }
}

// Frozen stdio tests use either the original bin directly or a command
// produced by the frozen fixture server for its fake CLI. Keep its args/env.
export class StdioClientTransport extends TracedTransport {
  constructor(config) {
    const [entry, ...args] = config.args
    assert.equal(config.command, process.execPath)
    assert.equal(normalize(entry), legacyBin)
    super({ ...config, ...launch(args, config.env) })
  }
}

// Bridge the server side of an existing linked pair. The SDK Client and
// every JSON-RPC message are untouched. Capture scope at createMcp time as
// the original does, before tests restore their process.env overrides.
export function createMcp(root, project, surface) {
  const stdio = new TracedTransport(launch(argumentsFor(root, project, surface)))
  let peer
  let closing
  function close() {
    return (closing ??= stdio.close())
  }
  return {
    async connect(transport) {
      peer = transport
      peer.onmessage = (message) => stdio.send(message).catch((error) => peer.onerror?.(error))
      peer.onclose = () => void close()
      stdio.onmessage = (message) => peer.send(message).catch((error) => peer.onerror?.(error))
      stdio.onerror = (error) => console.error('MCP replay transport error', error.message)
      stdio.onclose = () => {
        if (!closing) void peer.close()
      }
      await stdio.start()
      await peer.start()
    },
    async close() {
      await close()
      await peer?.close()
    }
  }
}

process.on('exit', () => {
  console.log(
    'MCP replay ' +
      basename(process.argv[1]) +
      ' ran ' +
      starts +
      ' ' +
      process.env.SB_MCP_TARGET +
      ' stdio sessions and sent ' +
      calls +
      ' tools/call requests'
  )
  if (!starts || !calls) process.exitCode = 1
})
