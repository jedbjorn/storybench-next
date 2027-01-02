import { pathToFileURL } from 'node:url'

const [engine, script] = process.argv.slice(2)
try {
  await import(pathToFileURL(script))
} finally {
  if (engine === 'native') {
    const { stopNative } = await import('./native.mjs')
    await stopNative()
  }
}
