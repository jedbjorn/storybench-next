import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

export const browser = {
  browser: { focus: 'Feedback, MCP, media, PDF pages, ZIP, cleanup and settings' },
  admin: { focus: 'Scoped chat, file and folder imports, questions and denial' },
  arcs: { focus: 'Story history, comparison, stale proposals and scoped MCP' },
  assets: { focus: 'Filters, ZIP selection, picker moves and agent imports' },
  browse: { focus: 'Cross-project browsing, sorting and release filters' },
  chat: {
    runner: 'providers',
    focus: 'Three provider catalogs, context and compaction, resume and stop'
  },
  clip: { focus: 'Clip timestamps, annotation, frame CLI and pixel checks' },
  cost: { focus: 'SQLite history, coverage, charts and range changes' },
  deck: { runner: 'presentations', focus: 'Main server request observer for /poster-probe' },
  delegation: { runner: 'creatives', focus: 'Canva OAuth and three provider catalogs' },
  deliverables: { runner: 'creatives', focus: 'Canva connector and generated release metadata' },
  html: { focus: 'HTML folders, sandbox and separate preview tabs' },
  hype: { focus: 'Template, story and profile defaults' },
  library: { focus: 'Paging, search, feedback, deep links and storage' },
  production: { focus: 'Groups, duplicate, archive, decisions and concurrent writes' },
  project: { focus: 'Shared brief, reuse, storage cleanup, retirement and restore' },
  questions: { focus: 'MCP, multiple answers, denial, skip and cancellation' },
  queue: { focus: 'Captured context, stop, resume, stale beat and reduced motion' },
  quota: {
    runner: 'providers',
    focus: 'Claude weekly model windows plus Codex cutoff. See provider contract'
  },
  references: { focus: 'Screenshots, PDF evidence, MCP findings and scope' },
  sample: { runner: 'presentations', focus: 'Offline signed update transport and install sink' },
  steer: { focus: 'Live delivery, queue and persisted message order' },
  workers: {
    runner: 'providers',
    focus: 'Three provider transports, usage, quiet timeout, cancellation and external MCP'
  }
}
export const contracts = {
  cli: ['POST open', 'POST updates'],
  administration: ['GET project-brief', 'POST inbox', 'POST production', 'GET state'],
  retirement: [
    'POST create',
    'POST output',
    'POST add',
    'GET search',
    'POST update',
    'POST retire-production',
    'GET cleanup',
    'POST clean',
    'GET state'
  ],
  storage: ['POST project-storage'],
  imports: ['POST pick-source', 'POST import-source', 'POST import-request', 'GET import-requests'],
  settings: [
    'GET state',
    'POST style-profile',
    'POST configure',
    'GET postures',
    'POST postures',
    'GET changes',
    'GET arcs'
  ],
  preferences: [
    'POST chat',
    'POST quota',
    'POST plugins',
    'POST canva',
    'POST delegation',
    'POST costs',
    'POST worker'
  ],
  provider: ['POST quota', 'POST chat'],
  feedback: ['POST add', 'POST update', 'POST address', 'POST release', 'GET consumption'],
  dispatch: ['POST chat', 'POST delegation', 'POST worker'],
  specimen: ['POST sample', 'GET deck', 'POST publish-deck'],
  resources: [],
  pipelines: ['POST create']
}

// Keys are test declaration line numbers at c5abffb. Assert that each anchor
// actually exists and contains assertions before printing the coverage map.
const serverCases = {
  46: 'POST html-folder',
  69: 'GET identity, GET state, POST create',
  101: 'POST update, GET history',
  116: 'POST output, POST project-brief, GET project-brief, POST copy-asset',
  153: 'POST add',
  217: 'GET zip',
  242: 'POST configure, GET cleanup, POST pin, POST clean',
  265: 'POST reference-upload, POST reference, GET changes',
  290: 'POST decision',
  314: 'POST sample, GET deck',
  351: 'GET zip',
  383: 'POST address, POST deliverable, POST release',
  431: 'POST publish-deck'
}
const count = (source) => (source.match(/\bassert(?:\.\w+)?\(/g) ?? []).length
export function inventory(read, tree, files) {
  const paths = tree.filter((p) => /^test\/(?:browser|[^/]+\.browser)\.js$/.test(p))
  const configured = Object.keys(browser).map((name) => 'test/' + files[name])
  assert.deepEqual(configured.sort(), paths.sort())
  assert.deepEqual(
    JSON.parse(read('package.json'))
      .scripts['test:browser'].split(' && ')
      .map((line) => line.slice(5))
      .sort(),
    paths
  )
  console.log('Frozen browser suites (static assertion sites, not executed results)')
  for (const [name, info] of Object.entries(browser)) {
    const source = read('test/' + files[name])
    assert.match(source, /import \{ start \} from '..\/lib\/server.js'/)
    assert(count(source) > 0)
    console.log(files[name], count(source), info.focus, info.runner ?? 'main')
  }
  const cases = readFileSync(new URL('./contracts.mjs', import.meta.url), 'utf8')
  const map = new Map()
  function link(route, label) {
    if (!map.has(route)) map.set(route, [])
    map.get(route).push(label)
  }
  for (const [name, routes] of Object.entries(contracts)) {
    const start = cases.indexOf('async function ' + name + '(')
    assert(start >= 0 && count(cases.slice(start, cases.indexOf('\n}', start))) > 0, name)
    for (const route of routes) link(route, name)
  }
  const lines = read('test/server.test.js').split('\n')
  assert.equal(lines.filter((line) => line.startsWith('test(')).length, Object.keys(serverCases).length)
  for (const [line, routes] of Object.entries(serverCases)) {
    const title = lines[line - 1].match(/^test\('(.+)', async/)[1]
    assert(count(lines.slice(line).join('\n').split('\ntest(')[0]) > 0, title)
    for (const route of routes.split(', ')) link(route, 'server L' + line)
  }
  assert(count(read('test/html-host.test.js')) > 0)
  link('GET html', 'htmlHost')
  link('POST arcs', 'arcs')
  const server = read('lib/server.js')
  const post = server.indexOf("if (req.method === 'POST')")
  const get = server.indexOf("check(['GET', 'HEAD']")
  const end = server.indexOf("if (area === 'reference')")
  assert(post > 0 && get > post && end > get)
  const expected = new Set()
  for (const [method, source] of [
    ['POST', server.slice(post, get)],
    ['GET', server.slice(get, end)]
  ]) {
    for (const [, op] of source.matchAll(/(?:op === |case )'([a-z-]+)'/g))
      expected.add(method + ' ' + op)
  }
  assert.deepEqual(new Set(map.keys()), expected)
  console.log('\nHTTP route families and assertion owners (GET routes also accept HEAD)')
  for (const route of [...expected].sort()) {
    const [method, op] = route.split(' ')
    console.log(
      method,
      '/api/' + op,
      '→',
      map.get(route).join(', '),
      op === 'updates' ? '(origin rejection only)' : ''
    )
  }
  console.log('GET /oauth/callback → cli (invalid return only)')
  console.log('GET/HEAD /, /<asset> → resources, server L69 and browser loads')
  console.log('GET/HEAD /media → server L153, /pdf → browser, /poster → specimen and server L314')
  console.log('GET/HEAD /reference → server L265 and settings, /reference/*/*/poster → references UI')
  console.log('Separate preview hosts → server L314, htmlHost, clip, html, sample and deck')
  const bin = read('bin/storybench.js')
  const commands = [...bin.matchAll(/command === '([a-z]+)'/g)].map((m) => m[1])
  assert.deepEqual(commands.sort(), ['frame', 'help', 'mcp', 'serve', 'skills'])
  console.log(
    '\nCLI serve --root --port 0, --open reuse, help/-h/--help, skills and mcp → cli, pipeline_skill → pipelines'
  )
  console.log(
    'mcp --project, --surface, frame --note --output → feedback, administration, browser, clip, deck'
  )
  console.log('Frozen integration references (inventory only)')
  console.log(
    tree
      .filter(
        (p) => p.endsWith('.test.js') || p.endsWith('.native.js') || p.endsWith('installed-clients.js')
      )
      .join(' ')
  )
  console.log(
    paths.length,
    'browser files,',
    Object.keys(browser).length,
    'full adapters,',
    expected.size,
    'API method/operation pairs'
  )
}
