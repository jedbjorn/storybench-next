// The metered worker scenarios use an injected lead in the frozen 3.19.0 service.
import { frozenBenchmark } from './benchmark-runtime.mjs'

const args = process.argv.slice(2)
if (args[0] === '--live') await frozenBenchmark('benchmark-iteration.js', args)
else
  console.log(
    'Frozen JavaScript control. Use --live for ten metered workers, --live --editorial for eleven or --live --arcs for one.'
  )
