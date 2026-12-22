import { esc } from './ui.js'

const roles = {
  lead: 'Main chat',
  design: 'Creative design',
  bulk: 'Edit assembly',
  research: 'Briefs and story options',
  review: 'Output QA',
  learning: 'Style learning',
  compaction: 'Chat compaction'
}
const kinds = { video: ['video', 'videos'], short: ['short', 'shorts'], deck: ['deck', 'decks'] }
const ranges = [
  [90, '90 days'],
  [365, '1 year'],
  [0, 'All']
]
const dollars = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' })
const money = (value) => (value > 0 && value < 0.01 ? '<' + dollars.format(0.01) : dollars.format(value))
const number = new Intl.NumberFormat()
const plural = (n, one, many = one + 's') => number.format(n) + ' ' + (n === 1 ? one : many)
const localDay = (key) => {
  const [y, m, d] = key.split('-').map(Number)
  return new Date(y, m - 1, d, 12)
}
const date = (key, options = { month: 'short', day: 'numeric', year: 'numeric' }) =>
  localDay(key).toLocaleDateString(undefined, options)
const short = (key) => date(key, { month: 'short', day: 'numeric' })
const title = (word) => word[0].toUpperCase() + word.slice(1)
const routingLabel = ({ action, preset }) =>
  ({ select: 'Switched to ', save: 'Edited ', reset: 'Reset ' })[action] + title(preset)
const typeList = (types) =>
  Object.entries(types)
    .map(([type, n]) => plural(n, ...(kinds[type] ?? [type])))
    .join(', ')

// Round ticks from zero, at most five.
function ticks(max, whole) {
  if (!(max > 0)) return [0, 1]
  const rough = max / 4
  const power = 10 ** Math.floor(Math.log10(rough))
  let step = [1, 2, 2.5, 5, 10].map((n) => n * power).find((n) => n >= rough - power * 1e-9)
  if (whole) step = Math.max(1, Math.ceil(step))
  const count = Math.ceil(max / step - 1e-9)
  return Array.from({ length: count + 1 }, (_, i) => i * step)
}

const table = (caption, head, rows) =>
  `<details class="cost-data"><summary>View as table</summary><div class="cost-scroll" tabindex="0" role="region" aria-label="${esc(caption)}"><table><thead><tr>${head
    .map((cell) => `<th scope="col">${esc(cell)}</th>`)
    .join('')}</tr></thead><tbody>${rows
    .map((row) => `<tr>${row.map((cell) => `<td>${esc(cell)}</td>`).join('')}</tr>`)
    .join('')}</tbody></table></div></details>`

// One y-axis, one x position per item. `draw` returns the marks and `tip`
// the readout for an item, shared by the pointer and the arrow keys.
function chart(el, { label, items, name, max, whole, format, draw, tip, start }) {
  const height = 210
  const pad = { top: 18, right: 14, bottom: 26, left: 52 }
  el.innerHTML = `<div class="cost-plot" tabindex="0" role="group" aria-label="${esc(label)} Use the arrow keys to read values."></div><div class="cost-tip" role="status" hidden></div>`
  const plot = el.firstChild
  const readout = el.lastChild
  let current = -1,
    width = 0,
    x
  const steps = ticks(max, whole)
  const top = steps.at(-1)
  const y = (value) => pad.top + (height - pad.top - pad.bottom) * (1 - value / top)
  function render() {
    width = plot.clientWidth
    if (!width) return
    const inner = width - pad.left - pad.right
    const band = inner / items.length
    x = (index) => pad.left + band * (index + 0.5)
    const every = Math.max(1, Math.ceil(items.length / Math.max(2, Math.floor(inner / 90))))
    const labels = items
      .map((item, i) => [item, i])
      .filter(([, i]) => i % every === 0)
      .map(([item, i]) => {
        // Keep the outer labels inside the plot.
        const at = Math.min(Math.max(x(i), pad.left + 18), width - 24)
        return `<text x="${at}" y="${height - 7}" text-anchor="middle">${esc(name(item))}</text>`
      })
      .join('')
    plot.innerHTML = `<svg width="${width}" height="${height}" aria-hidden="true">
      ${steps.map((step) => `<line class="cost-grid${step ? '' : ' base'}" x1="${pad.left}" x2="${width - pad.right}" y1="${y(step)}" y2="${y(step)}"/><text x="${pad.left - 9}" y="${y(step) + 4}" text-anchor="end">${esc(format(step))}</text>`).join('')}
      ${labels}<line class="cost-cross" y1="${pad.top}" y2="${height - pad.bottom}" hidden/>${draw({ x, y, band, top: pad.top, bottom: height - pad.bottom })}</svg>`
    if (current >= 0) show(current)
  }
  function show(index) {
    current = Math.max(0, Math.min(items.length - 1, index))
    const at = x(current)
    const cross = plot.querySelector('.cost-cross')
    cross.setAttribute('x1', at)
    cross.setAttribute('x2', at)
    cross.removeAttribute('hidden')
    readout.innerHTML = tip(items[current])
    readout.hidden = false
    const half = readout.offsetWidth / 2
    readout.style.left = Math.max(half, Math.min(width - half, at)) + 'px'
  }
  function hide() {
    current = -1
    readout.hidden = true
    plot.querySelector('.cost-cross')?.setAttribute('hidden', '')
  }
  plot.onpointermove = (event) => {
    if (!width) return
    const at = event.clientX - plot.getBoundingClientRect().left - pad.left
    show(Math.floor((at / (width - pad.left - pad.right)) * items.length))
  }
  plot.onpointerleave = () => {
    if (document.activeElement !== plot) hide()
  }
  plot.onfocus = () => width && current < 0 && show(start ?? items.length - 1)
  plot.onblur = hide
  plot.onkeydown = (event) => {
    const next = {
      ArrowLeft: current - 1,
      ArrowRight: current + 1,
      Home: 0,
      End: items.length - 1
    }[event.key]
    if (event.key === 'Escape') hide()
    if (next === undefined || !width) return
    event.preventDefault()
    show(next)
  }
  const observer = new ResizeObserver(() => {
    if (plot.clientWidth !== width) render()
  })
  observer.observe(plot)
  render()
  return () => observer.disconnect()
}

const bar = (x, y, width, bottom, color) => {
  const height = bottom - y
  if (!(height > 0)) return ''
  const r = Math.min(4, height, width / 2)
  return `<path fill="var(${color})" d="M${x} ${bottom}V${y + r}q0 ${-r} ${r} ${-r}h${width - 2 * r}q${r} 0 ${r} ${r}V${bottom}z"/>`
}

function headline({ headline: now, windowDays, since, staged, coverage }) {
  if (!now || (!now.usd && now.gaps))
    return coverage.runs || coverage.external || now
      ? `<section class="panel cost-headline"><h2>No costs to show yet</h2><p>Recent agent work has no token counts or no published rate. See the details below.</p></section>`
      : `<section class="panel cost-headline"><h2>No spending recorded yet</h2><p>Costs appear here after an agent finishes work in this library.</p></section>`
  const early = now.days < windowDays
  const least = now.gaps ? 'At least ' : ''
  const period = early ? `since ${date(since)}` : `in the last ${windowDays} days`
  return `<section class="panel cost-headline" aria-label="Cost per deliverable">
    ${
      now.perDeliverable === null
        ? `<strong>No deliverables consumed yet</strong><p>${least}${money(now.usd)} spent ${period}. Mark a release consumed to see its share.</p>`
        : `<span>${least}</span><strong>${money(now.perDeliverable)}</strong><span>per consumed deliverable</span>
          <p>${least}${money(now.usd)} spent and ${plural(now.consumed, 'deliverable')} consumed ${period}.</p>`
    }
    <small>${staged ? number.format(staged) + ' more staged, not counted yet. ' : ''}${early ? `Only ${plural(now.days, 'day')} of data so far, so expect this to move.` : ''}</small>
  </section>`
}

function perDeliverable(el, { series, routing, windowDays }) {
  const events = Map.groupBy(routing, (event) => event.day)
  const known = series.filter((point) => point.perDeliverable !== null)
  if (!known.length) {
    el.innerHTML = '<p>No consumed deliverables in this range yet.</p>'
    return
  }
  return chart(el, {
    label: 'Cost per consumed deliverable by day.',
    items: series,
    name: (point) => short(point.day),
    max: Math.max(...known.map((point) => point.perDeliverable)),
    format: (value) => dollars.format(value).replace(/\.00$/, ''),
    draw({ x, y, top, bottom }) {
      let path = ''
      let gap = true
      const alone = []
      series.forEach((point, i) => {
        if (point.perDeliverable === null) return (gap = true)
        path += (gap ? 'M' : 'L') + x(i) + ' ' + y(point.perDeliverable)
        // A day between two gaps has no line to show it.
        if (gap && (series[i + 1]?.perDeliverable ?? null) === null) alone.push(i)
        gap = false
      })
      const last = series.lastIndexOf(known.at(-1))
      return (
        series
          .map((point, i) =>
            events.has(point.day)
              ? `<line class="cost-event" x1="${x(i)}" x2="${x(i)}" y1="${top}" y2="${bottom}"/>`
              : ''
          )
          .join('') +
        `<path class="cost-line" d="${path}"/>` +
        [...new Set([...alone, last])]
          .map(
            (i) => `<circle class="cost-dot" cx="${x(i)}" cy="${y(series[i].perDeliverable)}" r="4.5"/>`
          )
          .join('')
      )
    },
    tip: (
      point
    ) => `<strong>${point.perDeliverable === null ? 'None consumed' : (point.gaps ? 'At least ' : '') + money(point.perDeliverable)}</strong>
      <span>${date(point.day)}</span>
      <span>${atLeast(point.usd, point.gaps)} spent, ${number.format(point.consumed)} consumed over ${plural(Math.min(point.days, windowDays), 'day')}</span>
      ${point.consumed ? `<span>${esc(typeList(point.types))}</span>` : ''}
      ${point.version ? `<span>Storybench ${esc(point.version)}</span>` : ''}
      ${(events.get(point.day) ?? []).map((event) => `<span>Routing: ${esc(routingLabel(event))}</span>`).join('')}`
  })
}

// Some of the work behind this figure has no price or no token counts.
const atLeast = (value, gaps) => (gaps ? '≥ ' : '') + money(value)
const weekName = (week) => 'Week of ' + date(week.start)

function spending(el, { weeks }) {
  return chart(el, {
    label: 'Estimated spend by week.',
    items: weeks,
    name: (week) => short(week.start),
    max: Math.max(...weeks.map((week) => week.usd)),
    format: (value) => dollars.format(value).replace(/\.00$/, ''),
    draw({ x, y, band, bottom }) {
      const width = Math.max(1, Math.min(32, band - 2))
      return weeks.map((week, i) => bar(x(i) - width / 2, y(week.usd), width, bottom, '--cost')).join('')
    },
    tip: (week) => `<strong>${atLeast(week.usd, week.gaps)}</strong><span>${weekName(week)}</span>`
  })
}

function output(el, { weeks }) {
  return chart(el, {
    label: 'Deliverables consumed and staged by week.',
    items: weeks,
    name: (week) => short(week.start),
    max: Math.max(...weeks.map((week) => Math.max(week.consumed, week.staged))),
    whole: true,
    format: (value) => number.format(value),
    draw({ x, y, band, bottom }) {
      const width = Math.max(1, Math.min(20, (band - 4) / 2))
      return weeks
        .map(
          (week, i) =>
            bar(x(i) - width - 1, y(week.consumed), width, bottom, '--cost') +
            bar(x(i) + 1, y(week.staged), width, bottom, '--staged')
        )
        .join('')
    },
    tip: (week) =>
      `<strong>${number.format(week.consumed)} consumed</strong><strong>${number.format(week.staged)} staged</strong><span>${weekName(week)}</span>`
  })
}

function routingTable({ roles: rows }) {
  if (!rows.length) return '<p>No runs in this range.</p>'
  return `<div class="cost-scroll" tabindex="0" role="region" aria-label="Cost by role and model"><table>
    <thead><tr><th scope="col">Role</th><th scope="col">Model</th><th scope="col">Runs</th><th scope="col">Per run</th><th scope="col">Total</th><th scope="col">Used</th></tr></thead>
    <tbody>${rows
      .map((row) => {
        const from = new Date(row.first).toLocaleDateString(undefined, {
          month: 'short',
          day: 'numeric'
        })
        const to = new Date(row.last).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
        return `<tr><td>${esc(roles[row.role] ?? row.role)}</td><td>${esc(row.model || 'Unknown')}</td><td>${number.format(row.runs)}</td>
          <td>${row.priced ? atLeast(row.usd / row.priced, row.gaps) : '—'}</td><td>${row.priced ? atLeast(row.usd, row.gaps) : 'Unknown'}</td><td>${esc(from === to ? from : from + ' – ' + to)}</td></tr>`
      })
      .join('')}</tbody></table></div>`
}

function coverage({ coverage: c, rates }) {
  const notes = [
    c.unpriced &&
      `<b>${plural(c.unpriced, 'run')} without a full price.</b> ${c.models.length ? 'No published rate found for ' + c.models.map(esc).join(', ') : 'Some tokens could not be matched to one model'}.`,
    c.uncounted &&
      `<b>${plural(c.uncounted, 'run')} without token counts.</b> The agent failed, stopped or was interrupted before reporting any.`,
    c.external &&
      `<b>${plural(c.external, 'external session')}.</b> Your own client led the work. Only its Storybench workers are counted.`,
    c.approximate &&
      `<b>${plural(c.approximate, 'approximate run')}.</b> These use turn totals, such as history from before cost tracking.`
  ].filter(Boolean)
  return `${notes.length ? `<ul>${notes.map((note) => `<li>${note}</li>`).join('')}</ul>` : `<p>${c.runs ? `Runs in this range: ${number.format(c.runs)}. All have measured costs.` : 'No runs in this range.'}</p>`}
    <p>These are estimates at published API rates, not a bill. Subscriptions charge differently. Rates come from ${esc(rates.source)}, checked ${date(rates.asOf)}${rates.refreshing ? '. Checking for newer rates…' : '.'}</p>`
}

const notes = (report) => '<h2>Coverage and rates</h2>' + coverage(report)

export function mountCost(view, { api }) {
  let range = 90
  let ended = false
  let request = 0
  let charts = []
  let shown, last
  const clear = () => {
    for (const stop of charts) stop?.()
    charts = []
  }
  view.className = 'cost'
  view.innerHTML = `<h1>Cost</h1><p>What your agents’ work would cost at published API rates, compared with what you finished and used. Abandoned work counts too.</p>
    <div class="cost-body"><p role="status">Adding up costs…</p></div>`
  const body = view.querySelector('.cost-body')

  // Newer rates often change nothing but their date. Leave the charts alone
  // then, and otherwise keep the reader's place.
  function update(report) {
    const figures = JSON.stringify({ ...report, rates: null, range })
    if (figures === shown) {
      body.querySelector('.cost-notes').innerHTML = notes(report)
      return
    }
    const controls = () => [...body.querySelectorAll('button,summary,[tabindex]')]
    const before = controls()
    const focused = before.indexOf(document.activeElement)
    const open = [...body.querySelectorAll('details')].map((details) => details.open)
    draw(report)
    shown = figures
    const after = controls()
    if (after.length !== before.length) return
    for (const [i, details] of body.querySelectorAll('details').entries()) details.open = !!open[i]
    after[focused]?.focus({ preventScroll: true })
  }

  function draw(report) {
    const { series, weeks, routing, windowDays } = report
    clear()
    body.innerHTML = `${headline(report)}
    ${
      report.headline
        ? `<div class="switch" role="group" aria-label="Date range">${ranges.map(([days, name]) => `<button type="button" data-range="${days}" aria-pressed="${days === range}">${name}</button>`).join('')}</div>
    <section class="panel"><h2>Cost per deliverable</h2><p>Each point covers the ${windowDays} days up to that date.</p>
      <div class="cost-chart" data-chart="ratio"></div>
      ${routing.length ? '<div class="cost-legend"><span class="event">Routing change</span></div>' : ''}
      ${table(
        'Cost per deliverable by day',
        ['Date', 'Per deliverable', 'Spent', 'Consumed', 'By type', 'Version', 'Routing changes'],
        series.toReversed().map((point) => [
          date(point.day),
          point.perDeliverable === null ? '—' : atLeast(point.perDeliverable, point.gaps),
          atLeast(point.usd, point.gaps),
          number.format(point.consumed),
          typeList(point.types) || '—',
          point.version || '—',
          routing
            .filter((event) => event.day === point.day)
            .map(routingLabel)
            .join(', ') || '—'
        ])
      )}</section>
    <div class="cost-pair">
      <section class="panel"><h2>Weekly spend</h2><div class="cost-chart" data-chart="spend"></div>
        ${table(
          'Spend by week',
          ['Week of', 'Spend'],
          weeks.toReversed().map((week) => [date(week.start), atLeast(week.usd, week.gaps)])
        )}</section>
      <section class="panel"><h2>Weekly output</h2><div class="cost-chart" data-chart="output"></div>
        <div class="cost-legend"><span class="consumed">Consumed</span><span class="staged">Staged</span></div>
        ${table(
          'Deliverables by week',
          ['Week of', 'Consumed', 'Staged'],
          weeks
            .toReversed()
            .map((week) => [date(week.start), number.format(week.consumed), number.format(week.staged)])
        )}</section>
    </div>
    <section class="panel"><h2>Where it goes</h2><p>Compare the cost per run when you change which model does a job.</p>${routingTable(report)}</section>`
        : ''
    }
    <section class="panel cost-notes">${notes(report)}</section>`
    if (!report.headline) return
    const at = (name) => body.querySelector(`[data-chart=${name}]`)
    charts = [
      perDeliverable(at('ratio'), report),
      spending(at('spend'), report),
      output(at('output'), report)
    ]
    for (const button of body.querySelectorAll('[data-range]'))
      button.onclick = async () => {
        range = Number(button.dataset.range)
        await load()
        body.querySelector(`[data-range="${range}"]`)?.focus()
      }
  }

  async function load(wait = false) {
    const id = ++request
    let refreshing = false
    if (!wait) body.setAttribute('aria-busy', 'true')
    try {
      const report = await api('costs', { range, wait })
      if (ended || id !== request) return
      update(report)
      last = report
      refreshing = report.rates.refreshing
    } catch (error) {
      if (ended || id !== request) return
      if (wait) {
        last.rates.refreshing = false
        body.querySelector('.cost-notes').innerHTML = notes(last)
        return
      }
      clear()
      shown = undefined
      body.innerHTML = `<section class="panel"><p role="alert">${esc(error.message)}</p><button type="button" class="btn">Try again</button></section>`
      body.querySelector('button').onclick = () => load()
    } finally {
      if (id === request) body.removeAttribute('aria-busy')
    }
    // Show what is known now, then again once newer rates arrive.
    if (refreshing && !wait) void load(true)
  }
  void load()
  return () => {
    ended = true
    clear()
  }
}
