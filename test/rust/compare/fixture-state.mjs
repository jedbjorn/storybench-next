// Fixture records for the inputs pinned by snapshot.mjs at c5abffb. The
// native server reads the files, validates the Markdown and handles every
// browser operation. These helpers never serve requests or produce UI data.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const read = (file) => JSON.parse(readFileSync(file, 'utf8'))
const hash = (value) => createHash('sha256').update(value).digest('hex')

function write(file, data) {
  const temp = file + '.' + randomUUID() + '.tmp'
  writeFileSync(temp, JSON.stringify(data, null, 2) + '\n')
  renameSync(temp, file)
}

// clip.browser.js and deck.browser.js run the bundled plugin in a fresh HOME.
export function nativePlugin(name) {
  return join(import.meta.dirname, '..', 'plugins', name)
}

export function captureVideoInput(folder, path) {
  const info = statSync(join(folder, path), { bigint: true })
  const fingerprint = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs, info.nlink].join('/')
  return { path, fingerprint }
}

// Both pinned arc generators use a plain # title, untagged frontmatter and
// literal ## section headings. Only normalize that fixture's blank lines.
function document(source) {
  const [title, ...sections] = source.trim().split(/\n+## /)
  assert(title.startsWith('# ') && sections.length)
  const header = '---\ntitle: ' + JSON.stringify(title.slice(2)) + '\ntags: []\n---'
  return [header, ...sections.map((s) => '## ' + s.replace(/\n+/, '\n\n'))].join('\n\n') + '\n'
}

export function saveArcRound(folder, projectId, next) {
  const dir = join(folder, '.storybench-video', 'arcs')
  const index = join(dir, 'index.json')
  const empty = () => ({ format: 1, projectId, revision: 0, rounds: [], chosen: null, dismissed: false })
  const root = existsSync(index) ? read(index) : empty()
  const history = next.storyFormat === 'short' ? (root.short ??= empty()) : root
  assert.equal(history.projectId, projectId)
  assert.equal(history.revision, next.baseRevision)
  const id = randomUUID()
  const documents = next.documents.map(document)
  const summary = {
    id,
    name: next.name,
    model: next.model,
    createdAt: new Date().toISOString(),
    count: documents.length,
    parent: next.parent
  }
  mkdirSync(dir, { recursive: true })
  mkdirSync(join(folder, 'Arcs', id), { recursive: true })
  for (const [i, text] of documents.entries()) {
    writeFileSync(join(folder, 'Arcs', id, 'ABC'[i] + '.md'), text, { mode: 0o600 })
  }
  write(join(dir, id + '.json'), {
    format: 1,
    projectId,
    summary,
    inputs: next.inputs,
    hashes: documents.map(hash)
  })
  history.rounds.unshift(summary)
  history.revision++
  history.chosen = null
  history.dismissed = false
  delete history.storyMode
  // Publish the index last so a concurrent page read sees a complete round.
  write(index, root)
  return { round: { id } }
}

// production.browser.js inserts one previously learned preference into an
// existing production history. All subsequent edits go through the UI.
export function recordObservation(store, { projectId, topic, decision, trigger }, capture) {
  const output = read(join(store.projectFolder(projectId), '.storybench.json'))
  const primary = output.productionId ?? projectId
  const file = join(store.projectFolder(primary), '.storybench-postures', 'index.json')
  const history = read(file)
  assert.equal(history.projectId, primary)
  // The original schema serialized existing decisions in this field order
  // when reading back a restored or output-specific decision.
  history.items = history.items.map(({ scope, outputId, learning, status, createdAt, ...fields }) => ({
    scope,
    ...fields,
    outputId,
    learning,
    status,
    createdAt
  }))
  const id = randomUUID()
  history.items.unshift({
    topic,
    decision,
    scope: 'production',
    rationale: '',
    source: 'Learned',
    id,
    lineage: id,
    learning: { trigger },
    status: 'active',
    createdAt: new Date().toISOString()
  })
  history.revision++
  capture(projectId, id)
  write(file, history)
}

// server.test.js supplies a library-wide proposal with an analyzed reference
// and no specimens. Bind it to the original evidence before the test edits it.
export function makeProposal(data, { style, summary, sources }) {
  const proposal = {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    style,
    summary,
    sources,
    specimens: []
  }
  const evidence = sources.map(({ id, version }) => {
    const ref = data.references.find((entry) => entry.id === id)
    assert.equal(ref.status, 'analyzed')
    assert.equal(ref.version, version)
    return ref
  })
  proposal.seal = hash(JSON.stringify([proposal, null, data.style, null, null, evidence, []]))
  data.proposal = proposal
}

// cost.browser.js writes synthetic spend history using the 3.19.0 schema.
export const costTables = `
  CREATE TABLE IF NOT EXISTS cost_runs (
    id TEXT PRIMARY KEY, library TEXT NOT NULL, project TEXT NOT NULL, turn TEXT, worker TEXT,
    role TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL,
    preset TEXT, version TEXT, started INTEGER NOT NULL, ended INTEGER, status TEXT NOT NULL,
    approximate INTEGER NOT NULL, unpriced INTEGER NOT NULL, usd REAL, lines TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS cost_runs_library ON cost_runs(library,started);
  CREATE INDEX IF NOT EXISTS cost_runs_turn ON cost_runs(turn);
  CREATE TABLE IF NOT EXISTS cost_outputs (
    library TEXT NOT NULL, project TEXT NOT NULL, file TEXT NOT NULL, type TEXT NOT NULL,
    staged INTEGER NOT NULL, consumed INTEGER, PRIMARY KEY(library,project,file)
  );
  CREATE TABLE IF NOT EXISTS cost_routing (
    id TEXT PRIMARY KEY, at INTEGER NOT NULL, action TEXT NOT NULL, preset TEXT NOT NULL, roles TEXT
  );
  CREATE TABLE IF NOT EXISTS cost_imports (name TEXT PRIMARY KEY, at INTEGER NOT NULL);`
