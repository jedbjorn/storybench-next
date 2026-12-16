import { codexConnector } from './chat-codex.js'

const connectorId = 'connector_68df33b1a2d081918778431a9cfca8ba'
const server = 'codex_apps'

// Check both the runtime policy and each tool's identity in the same thread.
// The display name and the prefix alone cannot establish connector ownership.
function canvaTool([key, tool]) {
  const meta = tool?._meta
  return (
    /^canva\.[A-Za-z0-9_-]+$/.test(key) &&
    tool?.name === key &&
    (meta?.connector_id ?? meta?.connectorId) === connectorId &&
    (meta?.connectorId ?? connectorId) === connectorId
  )
}

export async function codexCanva({ executable, env, cwd }, { operation, parameters }, signal) {
  try {
    return await codexConnector({ executable, env, cwd, signal }, async (call, threadId) => {
      const { apps } = await call('app/installed', { threadId, forceRefresh: false })
      if (!apps.some((app) => app.id === connectorId && app.enabled === true && app.callable === true))
        throw Error('Canva unavailable.')
      const { data } = await call('mcpServerStatus/list', {
        threadId,
        serverName: server,
        connectorId
      })
      const catalog = data.find((item) => item.name === server)
      const tools = Object.entries(catalog?.tools ?? {}).filter(canvaTool)
      if (!tools.length) throw Error('Canva tools unavailable.')
      if (!operation) return tools.map(([key]) => key.slice('canva.'.length))
      const tool = tools.find(([key]) => key === 'canva.' + operation)?.[1]
      if (!tool) return { error: 'Unknown Canva operation. List the available operations first.' }
      if (!parameters) return { description: tool.description, inputSchema: tool.inputSchema }
      const { content, structuredContent, isError } = await call('mcpServer/tool/call', {
        threadId,
        server,
        tool: tool.name,
        arguments: parameters
      })
      return { content, structuredContent, isError }
    })
  } catch {
    // Neither raw protocol errors nor Codex stderr may reach the caller.
    signal?.throwIfAborted()
    throw Error('Could not reach Canva in Codex. Check that the Canva app is connected and enabled.')
  }
}
