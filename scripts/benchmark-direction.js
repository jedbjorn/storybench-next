// Metered direction comparisons depend on the 3.19.0 provider observation callback.
import { resolve } from 'node:path'
import { frozenBenchmark } from './benchmark-runtime.mjs'

const args = process.argv.slice(2)
if (args[0] === '--observe') {
  const [, trace, root, id] = args
  await frozenBenchmark('benchmark-direction.js', ['--observe', resolve(trace), resolve(root), id], {
    quiet: true
  })
} else if (args[0] === '--live') {
  await frozenBenchmark('benchmark-direction.js', args)
} else {
  console.log(
    'Frozen JavaScript control. Use --live sonnet|gpt-6.2-sol [decisions|learning|arcs|empty] for a metered synthetic trial.'
  )
}
