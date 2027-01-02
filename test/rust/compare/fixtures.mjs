import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// The pinned browser sources import these names from the old lib/ layout.
// Provide only the data writers used to set up those tests in a private copy.
// The control continues to use its archived modules unchanged.
export function installBrowserFixtures(repo, target) {
  const lib = join(target, 'lib')
  mkdirSync(lib, { recursive: true })
  for (const name of ['templates.js', 'arc-choice.js', 'platform.js'])
    copyFileSync(join(repo, 'lib', name), join(lib, name))
  copyFileSync(new URL('./fixture-state.mjs', import.meta.url), join(lib, 'fixture-state.mjs'))
  for (const [module, name] of Object.entries({
    agents: 'nativePlugin',
    'arc-store': 'saveArcRound',
    costs: 'costTables',
    postures: 'recordObservation',
    'storage-style': 'makeProposal',
    'video-input': 'captureVideoInput'
  })) {
    writeFileSync(join(lib, module + '.js'), `export { ${name} } from './fixture-state.mjs'\n`)
  }
}
