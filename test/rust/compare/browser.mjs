import assert from 'node:assert/strict'

// Apply the two native behavior changes before checking launcher-only edits.
// Each replacement must match exactly once in the pinned browser inputs.
export function nativeBrowser(name, source) {
  function replace(before, after) {
    assert.equal(source.split(before).length, 2, name + ' missing or duplicate: ' + before)
    source = source.replace(before, () => after)
  }
  if (name === 'browser') {
    replace(
      "  await button('Library changed · Refresh').click({ timeout: 11000 })",
      "  await page.getByLabel('Draft version').locator('option').nth(1).waitFor({ state: 'attached', timeout: 11000 })\n" +
        "  assert.equal(await $('[data-do=refresh]').count(), 0)\n" +
        "  assert.equal(await page.getByLabel('Draft version').evaluate((el) => el.selectedIndex), 1)"
    )
  }
  if (name === 'production') {
    replace(
      `    await $('#alert [data-do=refresh]').waitFor()
    assert(await $(selector).isVisible())
    assert.equal(await $('.brief').getByText(brief).count(), 0)
    await $('#alert [data-do=refresh]').click()
    await $('.story-notes summary').click()
    await $('.brief').getByText(brief).waitFor()`,
      `    await $('.brief').getByText(brief).waitFor({ timeout: 11000 })
    assert(await $(selector).isVisible())
    assert.equal(await $('[data-do=refresh]').count(), 0)
    assert.equal(await $('.brief').getByText(brief).count(), 1)`
    )
  }
  if (name === 'assets') {
    replace(
      `  picked.push(take)
  await click('Import from disk…')
  const dialog = $('dialog')
  await dialog.getByText('The originals are moved out of their current location.').waitFor()
  await dialog.getByText('Take 7.mp4 · 10 B').waitFor()
  await dialog.locator('[name=folder]').fill('recordings')
  await click('Move into Source')
  await $('.toast').filter({ hasText: 'Moved 1 file into Source' }).waitFor()`,
      `  const imports = []
  page.on('request', (req) => {
    const path = new URL(req.url()).pathname
    if (/^\\/api\\/(pick-source|import-source|import-requests?)\\//.test(path))
      imports.push([req.method(), path, req.postDataJSON()])
  })
  picked.push(take)
  await page.getByLabel('Folder in Source (optional)').fill('recordings')
  await click('Import from disk…')
  await $('.toast').filter({ hasText: 'Moved 1 file into Source/recordings' }).waitFor()
  assert.equal(await $('dialog[open]').count(), 0)
  assert.deepEqual(imports, [['POST', '/api/pick-source/' + id, { folder: 'recordings' }]])`
    )
    replace(
      `  await click('Import from disk…')
  assert.equal(await $('dialog[open]').count(), 0)`,
      `  await click('Import from disk…')
  await $('.toast').filter({ hasText: 'Import cancelled' }).waitFor()
  assert.equal(await $('dialog[open]').count(), 0)`
    )
    assert.equal(source.split('store.requestImport(').length, 4)
    source = source.replaceAll('store.requestImport(', 'store.importSource(')
    replace(
      `  await page.reload()
  const requests = $('.import-requests article')
  await requests.first().waitFor()
  assert.equal(await requests.count(), 2)
  assert.match(await requests.first().innerText(), /An agent asks to import 1 file/)
  assert.equal(await requests.first().locator('.import-paths code').innerText(), agentTake)
  assert.match(await requests.first().innerText(), /originals are moved out of their current location/)
  assert.equal(existsSync(agentTake), true)
  await requests.first().getByRole('button', { name: 'Approve and move' }).click()
  await $('.toast').filter({ hasText: 'Moved 1 file into Source' }).waitFor()`,
      `  assert.equal(asked.files[0].originalRemoved, true)
  assert.equal(asked.files[0].from, agentTake)
  assert.equal(asked.files[0].size, 10)`
    )
    replace(
      `  await $('.import-requests article').getByRole('button', { name: 'Dismiss' }).click()
  await page.getByText('Import request dismissed').waitFor()
  assert.equal(await $('.import-requests').count(), 0)
  assert.equal(readFileSync(extra, 'utf8'), 'spare')
  assert.deepEqual(await store.importRequests(id), [])`,
      `  assert.equal(existsSync(extra), false)
  assert.equal(readFileSync(join(root, 'Source/Spare.mp4'), 'utf8'), 'spare')
  for (const path of ['Source/recordings/Agent take.mp4', 'Source/Spare.mp4'])
    await card({ path }).waitFor({ timeout: 11000 })
  assert.equal(await $('.import-requests, dialog[open], [data-do=refresh]').count(), 0)
  assert.equal(await location.inputValue(), 'source')
  assert.deepEqual(imports.slice(1), [['POST', '/api/pick-source/' + id, {}]])
  const { checkLiveAssets } = await import(${JSON.stringify(new URL('./live.mjs', import.meta.url).href)})
  await checkLiveAssets({ page, store, id, write, search, card })`
    )
  }
  return source
}
