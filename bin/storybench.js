#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { openLocal, rootPath } from '../lib/platform.js'
const {
  positionals: [command = 'serve'],
  values
} = parseArgs({
  allowPositionals: true,
  options: {
    project: { type: 'string' },
    surface: { type: 'string' },
    note: { type: 'string' },
    output: { type: 'string' },
    root: { type: 'string' },
    port: { type: 'string' },
    open: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' }
  }
})
const root = rootPath(values.root)
if (values.help || command === 'help') {
  console.log(
    'storybench [serve|mcp|skills|frame] [--root DIRECTORY] [--port PORT] [--open]\nFrame: storybench-next frame --project ID --note ID [--output FILE.png]\nLibrary: ' +
      root
  )
} else if (command === 'frame') {
  if (!values.project || !values.note) throw Error('Provide --project ID --note ID')
  const { reviewFrame } = await import('../lib/review-frame.js')
  console.log(await reviewFrame(root, values.project, values.note, values.output))
} else if (command === 'mcp') {
  const { serveMcp } = await import('../lib/mcp.js')
  await serveMcp(
    root,
    values.project,
    values.surface ? JSON.parse(Buffer.from(values.surface, 'base64url').toString('utf8')) : undefined
  )
} else if (command === 'skills') {
  const { installSkills } = await import('../lib/agents.js')
  console.log(await installSkills(root))
} else if (command === 'serve') {
  const { start } = await import('../lib/server.js')
  const port = Number(values.port ?? process.env.SC_DEV_PORT ?? 4716)
  const { probe } = await import('../lib/instance.js')
  const reuse = values.open && port && (await probe(root, port)) === 'open'
  const instance = reuse ? null : await start(root, port)
  const url = instance?.url ?? 'http://127.0.0.1:' + port
  if (instance) {
    const quit = () => {
      instance.server.close()
      instance.server.closeAllConnections()
    }
    process.once('SIGINT', quit)
    process.once('SIGTERM', quit)
  }
  console.log('Storybench • ' + url + '\nLibrary • ' + root + (reuse ? '' : '\nPress Ctrl+C to quit'))
  if (values.open) await openLocal(url).catch(() => console.error('Open ' + url + ' in your browser.'))
} else throw Error('Unknown command. Run storybench --help')
