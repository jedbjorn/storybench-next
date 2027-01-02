import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as httpsServer } from 'node:https'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'

// Only the disposable Storybench process uses these trust roots. The proxy has
// no outbound socket. CONNECT goes straight to the frozen canvaFetch callback.
export async function loopbackCanva(canvaFetch) {
  const cwd = process.env.PARITY_DIR
  assert(cwd, 'Missing disposable fixture directory')
  const host = 'mcp.canva.com'
  const openssl = (...args) => execFileSync('/usr/bin/openssl', args, { cwd, stdio: 'pipe' })
  const key = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes']
  openssl(
    'req',
    '-x509',
    ...key,
    '-keyout',
    'ca.key',
    '-out',
    'ca.pem',
    '-days',
    '1',
    '-subj',
    '/CN=Disposable Storybench test CA',
    '-addext',
    'basicConstraints=critical,CA:TRUE'
  )
  openssl('req', '-new', ...key, '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=' + host)
  writeFileSync(
    join(cwd, 'extensions'),
    'subjectAltName=DNS:' + host + '\nextendedKeyUsage=serverAuth\n'
  )
  openssl(
    'x509',
    '-req',
    '-in',
    'server.csr',
    '-CA',
    'ca.pem',
    '-CAkey',
    'ca.key',
    '-set_serial',
    '2',
    '-days',
    '1',
    '-extfile',
    'extensions',
    '-out',
    'server.pem'
  )

  const requests = []
  const designs = []
  let redirect
  const tls = httpsServer(
    {
      key: readFileSync(join(cwd, 'server.key')),
      cert: readFileSync(join(cwd, 'server.pem'))
    },
    async (req, res) => {
      try {
        assert.equal(req.headers.host, host)
        assert(['/register', '/token', '/mcp'].includes(req.url), req.url)
        const raw = await text(req)
        const body = req.url === '/token' ? new URLSearchParams(raw) : raw
        const operation = req.url === '/mcp' && raw ? JSON.parse(raw).method : req.url
        requests.push(operation)
        if (req.url === '/register') {
          const { redirect_uris } = JSON.parse(raw)
          assert.equal(redirect_uris.length, 1)
          redirect = redirect_uris[0]
          assert.match(redirect, /^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/)
        }
        if (req.url === '/mcp') assert.equal(req.headers.authorization, 'Bearer private-token')
        if (operation === 'tools/call') {
          const { params } = JSON.parse(raw)
          assert.equal(params.name, 'read-design')
          designs.push(params.arguments.design_id)
        }
        if (req.url === '/token') {
          assert.equal(body.get('grant_type'), 'authorization_code')
          assert.equal(body.get('code'), 'fake')
          assert.equal(body.get('client_id'), 'fixture')
          assert(body.get('code_verifier'))
          assert.equal(body.get('redirect_uri'), redirect)
          assert.equal(body.get('resource'), 'https://' + host + '/mcp')
        }
        const result = await canvaFetch('https://' + host + req.url, {
          method: req.method,
          headers: req.headers,
          body
        })
        res.writeHead(result.status, Object.fromEntries(result.headers))
        res.end(Buffer.from(await result.arrayBuffer()))
      } catch (error) {
        console.error('Canva fixture failed', error)
        process.exitCode = 1
        res.writeHead(500).end()
      }
    }
  )
  const proxy = createServer((_, res) => res.writeHead(403).end())
  proxy.on('connect', (req, socket, head) => {
    if (req.url !== host + ':443') return socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head.length) socket.unshift(head)
    tls.emit('connection', socket)
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  proxy.unref()
  process.env.HTTPS_PROXY = 'http://127.0.0.1:' + proxy.address().port
  process.env.SSL_CERT_FILE = process.env.NODE_EXTRA_CA_CERTS = join(cwd, 'ca.pem')
  return {
    close() {
      proxy.close()
    },
    verify(name) {
      const count = (op) => requests.filter((item) => item === op).length
      assert.equal(count('/register'), 2)
      const exchanges = name === 'delegation' ? 1 : 2
      assert.equal(count('/token'), exchanges)
      assert(count('initialize') >= 2)
      assert.equal(count('tools/list'), count('initialize'))
      assert.equal(count('notifications/initialized'), count('initialize'))
      assert.deepEqual(designs, name === 'delegation' ? [] : ['StudioTour', 'StudioTour', 'Lighting'])
      console.log(
        'Verified OAuth and Canva MCP',
        exchanges,
        'callbacks,',
        count('tools/list'),
        'catalogs,',
        count('tools/call'),
        'calls'
      )
    }
  }
}
