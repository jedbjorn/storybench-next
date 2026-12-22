import { launchBrowser } from './browser-driver.js'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { costTables } from '../lib/costs.js'
import { start } from '../lib/server.js'

const home = await mkdtemp(path.join(tmpdir(), 'storybench-cost-'))
const { url, store, server } = await start(path.join(home, 'Library'), 0, {
  home,
  env: { PATH: home },
  runAgent: async () => {}
})
let browser
try {
  await store.createSample()
  browser = await launchBrowser()
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(url)
  await page.getByRole('link', { name: 'Cost', exact: true }).click()
  await page.getByRole('heading', { name: 'No spending recorded yet' }).waitFor()
  assert.equal(await page.locator('.cost svg').count(), 0)

  // Opening the page created the tables. Add 45 days of history.
  const folder = path.join(home, '.local/state/storybench-next')
  await mkdir(folder, { recursive: true })
  const db = new DatabaseSync(path.join(folder, 'chats.sqlite'))
  db.exec(costTables)
  const day = (ago) => {
    const now = new Date()
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() - ago, 0, 1).getTime()
  }
  const run = db.prepare(
    `INSERT INTO cost_runs(id,library,project,role,provider,model,effort,version,started,status,approximate,unpriced,usd,lines)
     VALUES(?,?,'p',?,?,?,'','3.16.0',?,'completed',0,?,?,'[]')`
  )
  for (let ago = 45; ago >= 0; ago--) {
    run.run('lead' + ago, store.root, 'lead', 'codex', 'gpt-6.2-sol', day(ago), 0, 2)
    run.run('bulk' + ago, store.root, 'bulk', 'claude', 'claude-opus-5-6', day(ago), 0, 3)
  }
  run.run('odd', store.root, 'design', 'codex', '<b>new</b>', day(2), 1, null)
  db.prepare("UPDATE cost_runs SET lines=? WHERE id='odd'").run(
    JSON.stringify([{ model: '<b>new</b>', usd: null }])
  )
  const done = db.prepare('INSERT INTO cost_outputs VALUES(?,?,?,?,?,?)')
  for (const [i, ago] of [40, 30, 20, 12, 5, 1].entries())
    done.run(store.root, 'gone', 'f' + i, i % 2 ? 'short' : 'video', day(ago + 1), day(ago))
  done.run(store.root, 'gone', 'waiting', 'video', day(1), null)
  db.prepare('INSERT INTO cost_routing VALUES(?,?,?,?,?)').run('r', day(10), 'select', 'eco', null)
  db.close()

  await page.reload()
  const headline = page.locator('.cost-headline')
  await headline.getByText('per consumed deliverable').waitFor()
  // Thirty days at $5, over the four consumed within them.
  assert.match(await headline.innerText(), /At least\s+\$37\.50/)
  // Work staged in a deleted project stays in its week but no longer waits.
  assert.doesNotMatch(await headline.innerText(), /more staged/)
  assert.equal(await page.locator('.cost-plot svg').count(), 3)
  assert.equal(await page.locator('.cost-event').count(), 1)
  const text = await page.locator('.cost').innerText()
  assert.match(text, /1 run without a full price/)
  assert.match(text, /No published rate found for <b>new<\/b>/)
  assert.match(text, /not a bill/)
  assert.equal(await page.locator('.cost td b').count(), 0)
  assert.equal(
    await page
      .locator('.cost-pair + section tbody tr')
      .first()
      .innerText()
      .then((x) => /Edit assembly/.test(x)),
    true
  )
  console.log('PASS headline, charts, routing table and coverage')

  const plot = page.getByRole('group', { name: /Cost per consumed deliverable by day/ })
  await plot.focus()
  const tip = page.locator('[data-chart=ratio] .cost-tip')
  assert.match(await tip.innerText(), /\$37\.50[\s\S]*4 consumed over 30 days[\s\S]*Storybench 3\.16\.0/)
  for (let i = 0; i < 10; i++) await page.keyboard.press('ArrowLeft')
  assert.match(await tip.innerText(), /Routing: Switched to Eco/)
  await page.keyboard.press('Escape')
  assert.equal(await tip.isVisible(), false)
  await page.locator('[data-chart=spend] .cost-plot').hover()
  assert.match(await page.locator('[data-chart=spend] .cost-tip').innerText(), /Week of/)
  const first = page.locator('.cost-data').first()
  await first.locator('summary').click()
  assert.equal(await first.locator('tbody tr').count(), 46)
  await page.getByRole('button', { name: '1 year' }).click()
  await page.locator('[data-range="365"][aria-pressed=true]').waitFor()
  console.log('PASS keyboard and pointer readouts, table view and range')

  await page.setViewportSize({ width: 390, height: 800 })
  await page.waitForFunction(() => document.querySelector('.cost-plot svg').clientWidth < 380)
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  if (process.env.SHOTS) {
    await page.screenshot({ path: path.join(process.env.SHOTS, 'cost-mobile.png'), fullPage: true })
    await page.setViewportSize({ width: 1280, height: 900 })
    await page.waitForTimeout(200)
    await page.screenshot({ path: path.join(process.env.SHOTS, 'cost.png'), fullPage: true })
  }
  await page.setViewportSize({ width: 1280, height: 900 })

  // Answer the page directly to hold back and change its reports.
  const report = await page.evaluate(async () => {
    const response = await fetch('/api/costs', {
      method: 'POST',
      headers: { 'X-Storybench': '1' },
      body: '{"range":90}'
    })
    return response.json()
  })
  const answers = []
  await page.route('**/api/costs', (route) =>
    answers.push({ data: route.request().postDataJSON(), json: (json) => route.fulfill({ json }) })
  )
  const next = async () => {
    for (let i = 0; i < 100 && !answers.length; i++) await page.waitForTimeout(20)
    return answers.shift()
  }
  await page.reload()
  const refreshing = { ...report, rates: { ...report.rates, refreshing: true } }
  await (await next()).json(refreshing)
  await page.getByText('Checking for newer rates').waitFor()
  const pending = await next()
  assert.equal(pending.data.wait, true)
  assert.equal(await page.locator('.cost-body[aria-busy]').count(), 0)
  await page.locator('.cost-data summary').first().focus()
  await page.keyboard.press('Enter')
  const changed = structuredClone(report)
  changed.headline.perDeliverable = 41
  await pending.json(changed)
  await headline.getByText('$41.00').waitFor()
  assert.equal(await page.getByText('Checking for newer rates').count(), 0)
  assert.equal(await page.locator('.cost-data').first().getAttribute('open'), '')
  assert.equal(await page.evaluate(() => document.activeElement.tagName), 'SUMMARY')

  // A slow answer for an earlier range never replaces the latest one.
  await page.getByRole('button', { name: '1 year' }).click()
  const slow = await next()
  await page.getByRole('button', { name: 'All', exact: true }).click()
  await (await next()).json(report)
  await headline.getByText('$37.50').waitFor()
  await slow.json(changed)
  await page.waitForTimeout(100)
  assert.match(await headline.innerText(), /\$37\.50/)

  // Work without a price is neither an empty library nor free.
  await page.reload()
  const unknown = structuredClone(report)
  Object.assign(unknown.headline, { usd: 0, perDeliverable: null, gaps: 1 })
  await (await next()).json(unknown)
  await page.getByRole('heading', { name: 'No costs to show yet' }).waitFor()
  await page.unroute('**/api/costs')
  await page.route('**/api/costs', (route) =>
    route.fulfill({ status: 500, json: { error: 'Costs are unavailable.' } })
  )
  await page.reload()
  await page.getByRole('alert').getByText('Costs are unavailable.').waitFor()
  await page.unroute('**/api/costs')
  await page.getByRole('button', { name: 'Try again' }).click()
  await headline.getByText('$37.50').waitFor()
  console.log('PASS rate updates, stale answers, unpriced work and retry')

  await page.goto(url + '/#home')
  await page.locator('.cost').waitFor({ state: 'detached' })
  assert.deepEqual(errors, [])
  console.log('PASS narrow layout and leaving the page')
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  await rm(home, { recursive: true, force: true })
}
