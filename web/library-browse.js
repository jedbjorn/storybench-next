// Home and indexed file search share the same definitions. Published work
// can still have pending releases, later drafts or unresolved review notes.
export function matchesStatus(stats, status) {
  switch (status) {
    case 'pending':
      return stats.pending
    case 'unpublished':
      return !stats.consumed
    case 'published':
      return stats.consumed > 0
    case 'done':
      return stats.consumed > 0 && !stats.pending
    default:
      return true
  }
}

export function combineStats(parts) {
  const total = { active: 0, staged: 0, consumed: 0, open: 0, pending: !parts.length, updatedAt: '' }
  for (const part of parts) {
    total.active += part.active
    total.staged += part.staged
    total.consumed += part.consumed
    total.open += part.open
    total.pending ||= part.pending
    if (part.updatedAt > total.updatedAt) total.updatedAt = part.updatedAt
  }
  return total
}

export function scopeStats(browse, scope) {
  return scope === 'productions' ? combineStats(Object.values(browse)) : browse[scope]
}

const categories = ['videos', 'shorts', 'decks']
const names = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

export function browse(groups, { scope = 'all', query = '', status = 'all', sort = 'recent' }) {
  const rows = []
  const counts = { projects: 0, productions: 0, videos: 0, shorts: 0, decks: 0 }
  const projects = scope === 'all' || scope === 'projects'
  const term = query.trim().toLowerCase()
  const match = (name) => name.toLowerCase().includes(term)

  for (const group of groups) {
    if (group.owner.retired) continue
    counts.projects++
    const parts = []
    const formats = new Set()
    const parentMatch = match(group.name)
    let firstMatch
    for (const item of group.active) {
      counts.productions++
      const byType = item.stats.browse
      const types = categories.filter((key) => byType[key])
      for (const key of types) {
        counts[key]++
        formats.add(key)
      }
      if (projects) {
        parts.push(...Object.values(byType))
        if (term && scope === 'all' && !firstMatch && match(item.name)) firstMatch = item
        continue
      }
      const all = scope === 'productions'
      const stats = scopeStats(byType, scope)
      if (!stats || !matchesStatus(stats, status)) continue
      if (parentMatch || match(item.name))
        rows.push({ group, item, stats, formats: all ? types : [scope] })
    }
    if (!projects) continue
    const stats = combineStats(parts)
    stats.updatedAt = group.updatedAt
    if (!matchesStatus(stats, status)) continue
    if (parentMatch || firstMatch)
      rows.push({ group, item: firstMatch || group.last, stats, formats: [...formats] })
  }

  if (sort !== 'recent') {
    const title = (row) => (projects ? row.group.name : row.item.name)
    rows.sort((a, b) => {
      const byStatus = Number(!!a.stats.consumed) - Number(!!b.stats.consumed)
      if (sort === 'published' && byStatus) return -byStatus
      if (sort === 'unpublished' && byStatus) return byStatus
      if (sort !== 'name' && a.stats.updatedAt !== b.stats.updatedAt)
        return a.stats.updatedAt < b.stats.updatedAt ? 1 : -1
      return names.compare(title(a), title(b)) || names.compare(a.group.name, b.group.name)
    })
  }
  return { rows, counts }
}
