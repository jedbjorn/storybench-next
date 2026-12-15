# Worker costs for a second cut

On December 15, 2026, two trims and one change of story order each produced the same MP4 as making that target from scratch. Estimated worker cost fell 40.0% and 62.3% on the trims and 2.4% on the reorder. In all three cases Storybench encoded one segment and reused four. Reusing the media helped rendering far more consistently than it helped model cost.

See the [four-model comparison](arc-trials.md) for a separate experiment on which story each model would choose.

## Measured workers

The [per-worker log](iteration-trials.csv) includes initial cuts, models, tools, review frame counts and token counters. Each pair compares the marginal work after the first cut is already available. Fresh builds started in separate productions without a brief or cached segments. The estimates come from the Claude CLI. They exclude the scripted lead and do not measure subscription quota, cash charged or Astra usage.

| Task | Approach | CLI turns | Fresh input incl. cache writes | Cache reads | Output | CLI estimate |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Trim 1 | Fresh | 25 | 29,605 | 131,398 | 11,006 | $0.5556 |
| Trim 1 | Revise | 18 | 16,254 | 89,294 | 3,764 | $0.3331 |
| Trim 2 | Fresh | 17 | 22,769 | 116,732 | 7,610 | $0.4090 |
| Trim 2 | Revise | 8 | 8,515 | 71,464 | 2,133 | $0.1543 |
| Reorder | Fresh | 21 | 25,876 | 121,368 | 8,592 | $0.4927 |
| Reorder | Revise | 21 | 22,377 | 115,373 | 6,643 | $0.4807 |
| Explore | Brief and three options | 5 | 13,197 | 39,801 | 5,391 | $0.1107 |

Sonnet 5.5 handled research and assembly. Fable 5.2 handled design and output review. Both ran at high effort. A fixed lead used the sidebar server and its real MCP connection to start one workflow and wait. Only the workers used real inference. The trials used Claude Code 2.1.346 with restricted tools and no production plugins. Ordinary desktop agents can have additional capabilities.

### What changed between trials

- The first trim reused the brief and skipped creative planning. The reviewer sampled eleven frames. For the second trim we gave the worker a focused comparison with the parent, including joins, and directed review to the change. The reviewer sampled five frames. Prompt cache state and model choices varied, so the difference between the two runs cannot be credited to that change alone.
- During the second initial cut, Fable flagged a roughly 3 dB drop when converting mono audio to stereo. Both trim pairs used that earlier renderer. We changed mono handling, invalidated the old segment cache and added a regression check. The reorder trial used the fix and the new per-segment level comparison. All five segments measured a source-to-output difference of 0.0 dB at the reported precision.
- The reorder needed a creative decision. Both designers chose to open on the sealed-box result. Fable design and QA accounted for $0.4206 of the $0.4807 revision. The designer inspected the prior output and spent more than on the fresh design. Fresh input fell 13.5% and output fell 22.7%, but the estimated cost difference was small enough to be noise.
- A separate Sonnet exploration produced a reusable brief, inspected three source thumbnails and proposed opening on the question, leading with the result, or setting up the next experiment. It retained the corrected count and limitation, flagged inconsistent wording and identified the test pattern in the images. It made no draft. This measures the cost of exploring ideas. Savings depend on whether the discussion avoids a later revision. Reuse of that brief on a later creator turn is covered by an integration test with simulated workers.

The earlier [single-editor trial](efficiency.md) averaged about $0.16 for a guided edit on related material. It used a different task without a separate designer and output reviewer. Extra workers have real overhead. Use exploration for undecided stories and keep simple, already specified changes narrow.

## Quality checks and limitations

The 90-second synthetic source contains 18 timed takes, a late factual correction, a private aside, misleading takes and a caveat. The video shows test patterns with source timecodes. Distinct test tones stand in for speech. Each starting cut was 20.4 seconds long, with five takes and an extra 0.4 seconds of opening silence. Both targets required 20 seconds, 320 × 180 at 25 fps. The reorder allowed either of the two results to lead.

All nine exports passed the automated checks for intact inputs, registration, picture samples, selected takes, complete tones, pacing and format. The final hashes matched within each pair. The reviewer sampled actual output and checked omissions, joins and timing. This small, constrained test leaves natural speech, graphics, narrative quality and long-form performance for human review. The [longer render test](revision-benchmark.md) reproduces the structure of a real production plan with synthetic media. Neither test recreates the actual production.

## A silent footage check

In a separate run, Sonnet sampled three synthetic silent clips and proposed two stories for $0.0702. A scripted lead chose one for this test. Fable handled design and output review. Sonnet assembled a nine-second first cut for a combined $0.5088 in worker estimates. The target change was a 0.4-second trim.

| 8.6-second target | Fresh input incl. cache writes | Cache reads | Output | Output frames reviewed | CLI estimate |
| --- | ---: | ---: | ---: | ---: | ---: |
| Design, assemble and review again | 39,220 | 46,273 | 3,745 | 8 | $0.5726 |
| Revise and review | 24,651 | 41,722 | 1,437 | 6 | $0.2668 |

The revision cost 53.4% less in this pair. Both paths had warm media caches, reused three segments and produced identical MP4 files. We checked all 215 frames for order and decoded the audio to confirm silence. These figures compare the final successful worker runs only. They exclude the scripted lead, earlier development attempts and retries. This small, controlled test measures the cost of following a precise instruction. It cannot predict how much work a different creative direction will require.

## Repeat the trials

Use Linux with Node 24 or later, dependencies installed, FFmpeg and ffprobe, and a signed-in Claude CLI with the two model families available. Each command makes metered requests on generated data. The commands run one, ten and eleven workers respectively. The harness requests a $2 budget and 12 turns per worker from the CLI. It prints a temporary directory containing the local reports and drafts. The trim command uses the current implementation.

```sh
node scripts/benchmark-iteration.js --live --arcs
node scripts/benchmark-iteration.js --live
node scripts/benchmark-iteration.js --live --editorial
```

For a production comparison include the real lead in [usage exports](usage.md). Compare both versions against the same creator-approved brief, then watch and listen without the version labels.
