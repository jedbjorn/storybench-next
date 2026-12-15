# Do the models pitch the same stories?

[Try the blind comparison](arc-comparison.html) before reading the results. Open the HTML file locally, pick a sequence for each story, then reveal the model names and their reasons. Each distinct sequence is shown once. Select **Include alternate pitches** to compare all 36 pitches.

## Findings

On these three short stories, I would start with one Sonnet or Sol worker and let the creator steer. Either cheaper model matched Astra’s top sequence twice in three attempts. Between them they covered all three of Astra’s first choices and two of Fable’s three. The agreement was strongest when the required facts largely determined the edit. The workshop example shows where a designer still has a decision to make.

| Story | First choices | Editorial difference |
| --- | --- | --- |
| Berry experiment | All four chose the same five takes in the same order. | All opened with the question, explained the comparison, gave the corrected tray count and sealed-box count, and closed on the one-batch limitation. Sonnet and Fable both caught the mismatch between “basket” in the hook and “tray” and “box” in the setup. |
| Workshop documentary | All four built around a visitor who returned as a teacher. Sonnet and Astra matched exactly. | Sonnet and Astra ended on people talking outside. Sol closed on unpaid rent. Fable ended on the organizer introducing people. These endings leave a different impression of what matters. |
| Dashboard redesign | Sol, Astra and Fable matched exactly. Sonnet’s top pick was an alternate from all three. | Three led with six weeks spent solving the wrong problem. Sonnet led with a customer question and a pencil exercise. This opens with an unexplained “she”. Astra and Sonnet both noticed a leap from late orders to orders due today. |

### How often did the exact take order match?

Each model proposed three sequences for each story. For each pair, the last column counts identical sequences anywhere in the two lists for that story, ignoring rank. A different order counts as different even if the central idea is the same.

| Models | Identical first choices / 3 | Identical sequences / 9 |
| --- | ---: | ---: |
| Sol and Astra | 2 | 6 |
| Sonnet and Astra | 2 | 3 |
| Sol and Fable | 2 | 4 |
| Sonnet and Fable | 1 | 4 |
| Astra and Fable | 2 | 4 |
| Sonnet and Sol | 1 | 2 |

Agreement measures overlap. The creator may prefer an unusual proposal. All 36 pitches used five different valid takes, kept the required facts or limitations, and avoided the specified exclusions. These checks do not catch every awkward choice. In one alternate, Sonnet included the hesitant washing line and acknowledged the delivery problem. It also questioned whether the last frame could fit the duration, overlooking the gaps between takes. All four correctly described the color bars. For a real production, check the selected story against actual footage and speech.

## Cost and design

One independent high-effort request per model and story used the same user prompt and source lines. The berry test also included identical source images at 7.4, 47.4 and 87.4 seconds. The other stories used transcript lines only. The model received no other model's response. Each selected five existing four-second takes for a 20-second cut, ranked three options and explained risks. The [trial log](arc-trials.csv) includes take IDs and counters for all 12 responses. The comparison page contains the model comments.

| Model | Fresh input including writes | Cache reads | Output | CLI estimate for three requests |
| --- | ---: | ---: | ---: | ---: |
| Sonnet 5.5 | 5,045 | 4,426 | 4,535 | $0.0660 |
| Fable 5.2 | 4,977 | 4,331 | 4,071 | $0.2433 |
| GPT-6.2 Sol | 14,649 | 34,176 | 2,616 | Unavailable |
| GPT-6.3 Astra | 14,598 | 28,416 | 1,318 | Unavailable |

Sonnet’s total CLI estimate was 72.9% lower than Fable’s. Sol used more output tokens than Astra. Codex did not report comparable dollar estimates, so these runs cannot establish the relative quota cost of Sol and Astra. The two providers have different system prompts, caches and token accounting. The estimates cover the pitches alone. The [separate worker test](iteration-trials.md) also included finding evidence, saving a reusable brief and fetching source frames.

These are three short synthetic stories and one sample per model per story. The options from a single response are related. This test cannot establish equivalent creative quality on long recordings or predict the model a creator will prefer. Keep higher-end direction for unresolved creative choices and output QA.

## Reproduce

Use Node 24 or later, installed dependencies, FFmpeg and signed-in Codex and Claude CLIs. Run one of the following commands. The first uses 12 metered requests. The second runs a single model on one story. Each invocation prints the directory containing the prompts and responses. The script uses the installed Claude aliases and explicit Codex model IDs.

```sh
node scripts/benchmark-arcs.js --live
node scripts/benchmark-arcs.js --live workshop sonnet
```

## End-to-end proposal check

A separate synthetic run on December 15 exercised the Storybench proposal workflow using a scripted coordinator and one live Sonnet 5.5 worker. The worker read the timed transcript, saved a cited brief, sampled cleared synthetic frames and submitted three proposals. All three passed Markdown and HTML validation. The three openings focused on the question, the corrected result and the correction itself. [See the in-app review](story-arcs.png).

The CLI reported 14,020 uncached input tokens including cache writes, 37,455 cache reads and 5,790 output tokens over five turns. Its estimate was **$0.118** for that worker. Subscription usage, provider rates and coordinator costs vary. This is a single workflow check with different tools and a longer input than the comparison above. It does not measure typical production cost.

Run `node scripts/benchmark-iteration.js --live --arcs` only if you intend to use model quota. The fixture generates its own recording and transcript, approves sharing that synthetic preview only and writes the results to a temporary directory.
