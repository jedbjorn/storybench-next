# Estimated cost

Open **Settings → Cost** to see what your agents’ work would cost at published API rates, and how that compares with what you finished and used. Subscription plans charge differently, so treat it as a yardstick for comparing changes, not a bill.

## Cost per deliverable

The headline divides all spending in the last 30 days by the deliverables you marked consumed in the same 30 days.

- **All spending counts.** This includes main chat, delegated workers, style learning, chat compaction, and productions you abandoned, retired or deleted.
- **Every consumed release counts as one**, whether it is a long video, a short or a deck. Hover over the chart, or use the arrow keys, to see the mix. A period with more shorts can look cheaper.
- **Staged releases appear separately.** Their cost counts on the day the work ran, so using them later lowers the figure without adding spend.

The main chart plots the same calculation for each day. Dashed lines mark preset switches and edits. The routing table shows the cost per run for each role and model, which is the better place to judge a single routing change.

## Rates

Storybench looks up the exact provider and model for each request.

1. [LiteLLM’s public price list](https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json) covers OpenAI and Anthropic models.
2. [models.dev](https://models.dev) fills in models that LiteLLM lacks.
3. Storybench bundles a [dated copy of the rates](../crates/chat/src/rates.json) for offline use. It also holds the Ollama Cloud rate for DeepSeek V4.1 Flash, which doubles from 12:00 to 18:00 UTC on weekdays.

Opening the page checks for new rates at most once a day. A run with an unknown model can trigger another check, at most hourly. Storybench downloads the public lists and sends nothing about you, your library or your usage.

Each run keeps the first rate it used for a model, so a later price change never rewrites past costs. A model without a published rate stays **unpriced** and is never shown as free. It gets a price if one appears later.

## Precision

New runs are priced request by request. That covers separate cache read and write prices, five-minute and one-hour Claude cache writes, the higher OpenAI rate above 272,000 input tokens, priority processing and peak hours.

**At least** means that some work in the period has no price or no token counts. **Coverage and rates** explains each gap:

- An agent that fails or stops early can end without reporting usage.
- When your own client leads through MCP, only its Storybench workers are counted.
- Work a provider hides from its CLI is missing. Compaction can report nothing.
- Runs from before this feature are imported once from saved totals and marked approximate. Claude cache writes are assumed to last one hour, as they do on subscriptions. Long requests are priced at the standard rate, and peak hours follow the start of the turn.
- Codex reported no cache writes in the history checked for this feature, so those tokens use the ordinary input rate. API list prices charge 25% more for them.

## What is stored

Cost records live in the local `chats.sqlite` with token counts, rates, model, role, effort, preset, Storybench version, times, and project, turn and worker IDs. They contain no messages, assignments, reports or names. Deleting a chat or project removes its content but keeps these records, so past costs stay correct. Releases are remembered by ID, type and date for the same reason, even after you retire them or delete their files.
