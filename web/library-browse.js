// Home, file search and agent discovery share the same stages. One production
// can be in several, such as a consumed Short beside a cut still in review.
export const stages = {
  review: 'Review',
  published: 'Published',
  consumed: 'Consumed',
  retired: 'Retired'
}

export function stagesOf(stats, retired) {
  if (retired) return ['retired']
  return [stats.review && 'review', stats.staged && 'published', stats.consumed && 'consumed'].filter(
    Boolean
  )
}

// Several stages match work in any of them. No stage means everything.
export function matchesStages(stats, wanted, retired) {
  return !wanted.length || stagesOf(stats, retired).some((stage) => wanted.includes(stage))
}

export function combineStats(parts) {
  const total = {
    active: 0,
    review: 0,
    staged: 0,
    consumed: 0,
    open: 0,
    pending: !parts.length,
    updatedAt: ''
  }
  for (const part of parts) {
    total.active += part.active
    total.review += part.review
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

export function browse(groups, { scope = 'all', query = '', status = [], sort = 'recent' }) {
  const rows = []
  const counts = { projects: 0, productions: 0, videos: 0, shorts: 0, decks: 0 }
  // Rows in each stage before the stage filter, for the numbers on its chips.
  const totals = { review: 0, published: 0, consumed: 0, retired: 0 }
  const projects = scope === 'all' || scope === 'projects'
  const term = query.trim().toLowerCase()
  const match = (name) => name.toLowerCase().includes(term)
  function add(row) {
    for (const stage of stagesOf(row.stats, row.retired)) totals[stage]++
    if (matchesStages(row.stats, status, row.retired)) rows.push(row)
  }

  for (const group of groups) {
    const closed = !!group.owner.retired
    counts.projects++
    const parts = []
    const formats = new Set()
    const parentMatch = match(group.name)
    let firstMatch
    for (const item of [...group.active, ...group.retired]) {
      const retired = closed || !!item.retired
      counts.productions++
      const byType = item.stats.browse
      const types = categories.filter((key) => byType[key])
      for (const key of types) counts[key]++
      if (projects) {
        if (item.retired && !closed) continue
        for (const key of types) formats.add(key)
        parts.push(...Object.values(byType))
        if (term && scope === 'all' && !firstMatch && match(item.name)) firstMatch = item
        continue
      }
      const stats = scopeStats(byType, scope)
      if (stats && (parentMatch || match(item.name)))
        add({ group, item, stats, retired, formats: scope === 'productions' ? types : [scope] })
    }
    // All has its own page for retired projects.
    if (!projects || (closed && scope === 'all')) continue
    const stats = combineStats(parts)
    stats.updatedAt = group.updatedAt
    if (parentMatch || firstMatch)
      add({ group, item: firstMatch || group.last, stats, retired: closed, formats: [...formats] })
  }

  const title = (row) => (projects ? row.group.name : row.item.name)
  rows.sort((a, b) => {
    // Retired work never pushes current work down the list.
    if (a.retired !== b.retired) return a.retired ? 1 : -1
    if (sort === 'recent') return 0
    const byUse = Number(!!a.stats.consumed) - Number(!!b.stats.consumed)
    if (sort === 'consumed' && byUse) return -byUse
    if (sort === 'unconsumed' && byUse) return byUse
    if (sort !== 'name' && a.stats.updatedAt !== b.stats.updatedAt)
      return a.stats.updatedAt < b.stats.updatedAt ? 1 : -1
    return names.compare(title(a), title(b)) || names.compare(a.group.name, b.group.name)
  })
  return { rows, counts, totals }
}
