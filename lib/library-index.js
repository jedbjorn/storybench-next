import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { retiredIds } from './project-retirement.js'
import { check } from './storage-files.js'
import {
  indexFiles,
  matchesScope,
  searchCategories,
  summarizeLibraryProject
} from './library-summary.js'

// These tables are disposable projections. No path, edit, or cleanup decision
// is authorized by the index. All callers hold the library's existing mutex.
const version = 1
function openIndex(file) {
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1000; PRAGMA foreign_keys=ON')
    const schema = db.prepare('PRAGMA user_version').get().user_version
    if (!schema) {
      db.exec(`BEGIN;
        CREATE TABLE productions(folder TEXT PRIMARY KEY, stamp TEXT NOT NULL, summary TEXT NOT NULL);
        CREATE TABLE files(folder TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL,
          search TEXT NOT NULL, UNIQUE(folder,id));
        PRAGMA user_version=${version}; COMMIT`)
      try {
        db.exec("CREATE VIRTUAL TABLE terms USING fts5(search, tokenize='trigram')")
      } catch (error) {
        if (!/no such (module|tokenizer)/i.test(error.message)) throw error
      }
    }
    check(schema === 0 || schema === version, 'Unknown library index version')
    const indexed = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='terms'").get()
    return { db, indexed }
  } catch (error) {
    db.close()
    throw error
  }
}

function update({ db, indexed }, changes, removed) {
  const save = db.prepare('INSERT OR REPLACE INTO productions VALUES (?,?,?)')
  const rows = db.prepare('SELECT rowid, id, data, search FROM files WHERE folder=?')
  const put = db.prepare('INSERT INTO files(folder,id,data,search) VALUES(?,?,?,?)')
  const drop = db.prepare('DELETE FROM files WHERE rowid=?')
  const forget = db.prepare('DELETE FROM productions WHERE folder=?')
  const addTerms = indexed && db.prepare('INSERT INTO terms(rowid, search) VALUES(?,?)')
  const dropTerms = indexed && db.prepare('DELETE FROM terms WHERE rowid=?')
  function remove(row) {
    if (indexed) dropTerms.run(row.rowid)
    drop.run(row.rowid)
  }
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const folder of removed) {
      for (const row of rows.all(folder)) remove(row)
      forget.run(folder)
    }
    for (const { project, stamp, summary } of changes) {
      const folder = project.folder
      save.run(folder, stamp, summary)
      const previous = new Map(rows.all(folder).map((row) => [row.id, row]))
      for (const { search, ...file } of indexFiles(project)) {
        const old = previous.get(file.id)
        previous.delete(file.id)
        const data = JSON.stringify(file)
        if (old?.data === data && old.search === search) continue
        if (old) remove(old)
        const result = put.run(folder, file.id, data, search)
        if (indexed) addTerms.run(result.lastInsertRowid, search)
      }
      for (const row of previous.values()) remove(row)
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

function search({ db, indexed }, query, projects, scope, status) {
  const q = query.trim().toLowerCase()
  if (!q) return { total: 0, items: [] }
  const useIndex = indexed && [...q].length >= 3
  const filter = useIndex
    ? 'terms JOIN files f ON f.rowid=terms.rowid WHERE terms MATCH ?'
    : 'files f WHERE instr(f.search,?)'
  const value = useIndex ? '"' + q.replaceAll('"', '""') + '"' : q
  const hidden = retiredIds(projects)
  const excluded = projects
    .filter((p) => hidden.has(p.id) || !matchesScope(p, scope, status))
    .map((p) => p.folder)
  const categories = searchCategories(scope)
  const parameters = [value, JSON.stringify(excluded)]
  if (categories) parameters.push(JSON.stringify(categories))
  const rows = db
    .prepare(
      `SELECT f.folder, f.data, count(*) OVER () AS total FROM ${filter}
        AND f.folder NOT IN (SELECT value FROM json_each(?))
        ${categories ? "AND json_extract(f.data, '$.category') IN (SELECT value FROM json_each(?))" : ''}
        ORDER BY f.rowid DESC LIMIT 30`
    )
    .all(...parameters)
  return {
    total: rows[0]?.total || 0,
    items: rows.map((row) => ({ folder: row.folder, ...JSON.parse(row.data) }))
  }
}

export class LibraryIndex {
  #watched = new Map()
  #watchCount = 0
  #checked = ''
  constructor(root) {
    this.file = path.join(root, '.storybench', 'index.sqlite')
  }
  #stop(folder) {
    const item = this.#watched.get(folder)
    if (!item) return
    for (const watcher of item.handles) watcher.close()
    this.#watchCount -= item.handles.length
    this.#watched.delete(folder)
  }
  close() {
    for (const folder of this.#watched.keys()) this.#stop(folder)
  }
  // Watch only directories reached by the safe walker. Never follow links.
  // A missed event gets a periodic verification, and a failed watch falls
  // back to scanning on demand. No timers or open database handles at rest.
  #observe(folder, stamp) {
    this.#stop(folder)
    // Stagger verification so a large library doesn't get rescanned in one poll.
    const item = { dirty: false, stamp, until: Date.now() + 30000 + Math.random() * 30000, handles: [] }
    this.#watched.set(folder, item)
    return (directory) => {
      if (item.dirty) return
      if (this.#watchCount >= 4096) {
        item.dirty = true
        return
      }
      try {
        const watcher = fs.watch(directory, { persistent: false }, (_event, name) => {
          if (!name || !name.startsWith('.')) item.dirty = true
        })
        watcher.on('error', () => {
          item.dirty = true
        })
        item.handles.push(watcher)
        this.#watchCount++
      } catch {
        item.dirty = true
      }
    }
  }

  #open() {
    for (const suffix of ['', '-journal', '-wal', '-shm']) {
      const info = fs.lstatSync(this.file + suffix, { throwIfNoEntry: false })
      check(!info || (info.isFile() && info.nlink === 1), 'Unsafe library index file')
    }
    try {
      return openIndex(this.file)
    } catch (error) {
      if (![11, 26].includes(error.errcode)) throw error
      fs.renameSync(this.file, this.file + '.damaged-' + randomUUID())
      return openIndex(this.file)
    }
  }

  read({ entries, load, selected, query, scope, status, style, warnings }) {
    let source
    try {
      source = this.#open()
      const { db } = source
      const info = fs.lstatSync(this.file, { bigint: true })
      const identity = [info.dev, info.ino, info.birthtimeNs].join('/')
      if (identity !== this.#checked) {
        check(db.prepare('PRAGMA quick_check').get().quick_check === 'ok', 'Corrupt library index')
        this.#checked = identity
      }
      const cached = new Map(
        db
          .prepare('SELECT * FROM productions')
          .all()
          .map((row) => [row.folder, row])
      )
      const changes = []
      const projects = []
      const byFolder = new Map()
      const ids = new Set()
      for (const entry of entries) {
        const { folder, stamp } = entry
        const old = cached.get(folder)
        const watch = this.#watched.get(folder)
        let summary, full
        if (
          old?.stamp === stamp &&
          watch?.stamp === stamp &&
          !watch.dirty &&
          watch.until > Date.now() &&
          watch.summary === old.summary &&
          // Production proposals also depend on shared project style.
          (!watch.proposal || (!watch.fixedMode && watch.style === style))
        ) {
          summary = JSON.parse(old.summary)
          if (selected === summary.id) full = load(entry)
        } else {
          const observe = this.#observe(folder, stamp)
          const project = load(entry, observe)
          if (!project) {
            this.#stop(folder)
            continue
          }
          summary = summarizeLibraryProject(project)
          if (selected === project.id) full = project
          const text = JSON.stringify(summary)
          Object.assign(this.#watched.get(folder), {
            stamp: entry.stamp,
            summary: text,
            style,
            proposal: !!project.proposal,
            fixedMode: project.fixedMode
          })
          if (!watch || old?.stamp !== entry.stamp || old.summary !== text)
            changes.push({ project, stamp: entry.stamp, summary: text })
        }
        if (selected === summary.id && !full) {
          this.#stop(folder)
          continue
        }
        check(
          !ids.has(summary.id),
          'Duplicate project ID in ' + folder + '. Move one copy outside this workspace.'
        )
        ids.add(summary.id)
        byFolder.set(folder, summary)
        projects.push(full ? { ...full, stats: summary.stats } : { ...summary, files: [] })
        cached.delete(folder)
      }
      for (const folder of this.#watched.keys()) if (!byFolder.has(folder)) this.#stop(folder)
      if (changes.length || cached.size) update(source, changes, cached.keys())
      if (query !== undefined) {
        const matches = search(source, query, projects, scope, status)
        matches.items = matches.items.map(({ folder, category, ...file }) => {
          const p = byFolder.get(folder)
          check(
            p &&
              ['assets', 'review', 'release'].includes(file.view) &&
              typeof file.targetId === 'string' &&
              /^[a-zA-Z0-9_-]{1,128}$/.test(file.targetId),
            'Invalid search entry'
          )
          return { ...file, projectId: p.id, projectName: p.name }
        })
        return matches
      }
      return projects.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    } catch (error) {
      if (error.message.startsWith('Duplicate project ID')) throw error
      warnings.push('Library index unavailable · ' + error.message)
      return null
    } finally {
      source?.db.close()
    }
  }
}
