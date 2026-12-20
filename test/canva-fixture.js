// Exercise the real MCP client and OAuth exchange without contacting Canva.
export function canvaFixture() {
  const requests = []
  const calls = []
  const fixture = {
    requests,
    calls,
    async canvaFetch(input, init) {
      const url = new URL(input)
      const authorization = new Headers(init.headers).get('authorization')
      requests.push({ url: url.href, authorization, body: init.body })
      if (url.pathname === '/fixture-artwork') return Response.json({ mediaId: 'Media' })
      if (url.hostname === 'media.canva.com') return new Response(Buffer.from('89504e470d0a1a0a', 'hex'))
      if (url.pathname === '/register') {
        if (fixture.blocked) return Response.json({ error: 'invalid_redirect_uri' }, { status: 400 })
        return Response.json({ ...JSON.parse(init.body), client_id: 'fixture' })
      }
      if (url.pathname.endsWith('/token'))
        return Response.json({
          token_type: 'Bearer',
          access_token: init.body.has('refresh_token') ? 'renewed' : 'private-token',
          refresh_token: 'private-refresh'
        })
      if (init.method === 'GET') return new Response(null, { status: 405 })
      if (fixture.expired && authorization !== 'Bearer renewed')
        return new Response(null, { status: 401 })
      const { id, method, params } = JSON.parse(init.body)
      const result = (result) => Response.json({ jsonrpc: '2.0', id, result })
      if (method === 'initialize')
        return result({
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'fixture', version: '1' }
        })
      if (method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (method === 'tools/list')
        return result({
          tools: fixture.empty
            ? []
            : [
                'search-designs',
                'upload-asset-from-url',
                'create-design',
                'generate-image',
                'create-upload-url',
                'read-design',
                'import-design-from-url'
              ].map((name) => ({
                name,
                inputSchema: { type: 'object' }
              }))
        })
      if (method === 'tools/call') {
        calls.push(params)
        return result(fixture.response || { content: [{ type: 'text', text: 'Studio tour' }] })
      }
      throw Error('Unexpected request')
    }
  }
  return fixture
}
