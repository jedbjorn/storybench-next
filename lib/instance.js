// Treat only a refused loopback connection as an invitation to start a server.
// Don't open an unrelated service, follow its redirects, or send it any paths.
import { get } from 'node:http'
import { realpathSync } from 'node:fs'

export function probe(root, port = 4716) {
  return new Promise((resolve, reject) => {
    const conflict = Error(
      `Port ${port} is busy. Quit the other service or Storybench library and try again.`
    )
    const request = get(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/identity',
        signal: AbortSignal.timeout(2500)
      },
      (response) => {
        let body = ''
        response.on('error', () => reject(conflict))
        if (response.statusCode !== 200) return response.destroy(conflict)
        response.setEncoding('utf8').on('data', (chunk) => {
          body += chunk
          if (body.length > 8192) response.destroy(conflict)
        })
        response.on('end', () => {
          try {
            const identity = JSON.parse(body)
            if (
              identity.app === 'storybench-next' &&
              (identity.root === root || identity.root === realpathSync.native(root))
            )
              return resolve('open')
          } catch {
            /* malformed or unknown identity */
          }
          reject(conflict)
        })
      }
    )
    request.on('error', (error) => (error.code === 'ECONNREFUSED' ? resolve('start') : reject(conflict)))
  })
}
if (process.argv[1] === import.meta.filename) {
  try {
    console.log(await probe(process.argv[2], Number(process.argv[3] ?? 4716)))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
