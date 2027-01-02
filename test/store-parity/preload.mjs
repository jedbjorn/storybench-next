import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const bridge = new URL('./store.mjs', import.meta.url).href
const frozen = (relative) => pathToFileURL(join(process.env.STORE_CONTRACT_SNAPSHOT, relative)).href
const replacements = new Map([
  [frozen('lib/store.js'), ['Store', 'sharedScope']],
  [frozen('lib/release-admin.js'), ['releaseInfo', 'releaseList', 'editReleases']]
])
const partial = new Map([
  [frozen('lib/source-import.js'), 'planImport'],
  [frozen('lib/templates.js'), 'effectiveStyle']
])

// Use load so relative imports and the data-URL Workers in the frozen test
// both resolve the identical Store URL. The original source stays on disk.
registerHooks({
  load(url, context, nextLoad) {
    if (partial.has(url)) {
      return {
        format: 'module',
        source: `export * from ${JSON.stringify(url + '?frozen-helper')};
          export { ${partial.get(url)} } from ${JSON.stringify(bridge)}`,
        shortCircuit: true
      }
    }
    const names = replacements.get(url)
    return names
      ? {
          format: 'module',
          source: `export { ${names.join(', ')} } from ${JSON.stringify(bridge)}`,
          shortCircuit: true
        }
      : nextLoad(url, context)
  }
})
