import { esc } from './ui.js'

const number = new Intl.NumberFormat()
const count = (usage, key) => {
  const value = usage?.[key]
  if (!Number.isSafeInteger(value)) return '—'
  return (usage.partial?.includes(key) ? '≥' : '') + number.format(value)
}

export function usageCaption(usage) {
  if (Number.isSafeInteger(usage?.total))
    return count(usage, 'total') + (usage.complete ? ' tokens' : ' tokens reported')
  if (Number.isSafeInteger(usage?.input) || Number.isSafeInteger(usage?.output))
    return count(usage, 'input') + ' in · ' + count(usage, 'output') + ' out'
  if (usage && (Number.isSafeInteger(usage.directInput) || Number.isSafeInteger(usage.cachedInput)))
    return 'Partial usage'
  return 'Usage unavailable'
}

export function usageMetrics(usage) {
  const fields = [
    ['input', 'Input'],
    ['output', 'Output'],
    ['cachedInput', 'Cached input'],
    ['uncachedInput', 'Uncached input']
  ]
  if (usage?.directInput !== undefined && usage.uncachedInput === undefined)
    fields.push(['directInput', 'Base input'])
  if (usage?.cacheWrite !== undefined) fields.push(['cacheWrite', 'Cache writes'])
  if (usage?.reasoning !== undefined) fields.push(['reasoning', 'Reasoning'])
  return `<dl class="agent-token-counts">${fields.map(([key, label]) => `<div><dt>${label}</dt><dd>${count(usage, key)}</dd></div>`).join('')}</dl>`
}

export function renderUsage(target, usage, { label, external, model, chat = false, acceptedCut, busy }) {
  const signature = JSON.stringify([usage, external, model, acceptedCut, busy])
  if (target.signature === signature) return
  target.signature = signature
  const captions = usageCaption(usage)
  const any = !!usage?.reported
  const partial = any && (!usage.complete || usage.partial?.length)
  target.innerHTML = `<summary><b>${label}</b><span>${captions}</span></summary><div>
    ${any ? usageMetrics(usage) : ''}
    ${usage?.lead?.invocations ? `<small>Lead${model ? ' · ' + esc(model) : ''} · ${usageCaption(usage.lead)}</small>` : ''}
    ${external ? '<small>External lead usage unavailable</small>' : ''}
    ${usage?.workers?.invocations ? `<small>Workers · ${usageCaption(usage.workers)}</small>` : ''}
    ${partial ? `<small>${usage.reported} of ${usage.invocations} runs reported usage · Partial coverage</small>` : ''}
    ${acceptedCut ? `<small>Through acceptable cut · ${usageCaption(acceptedCut)}</small>` : ''}
    ${chat && !busy ? (acceptedCut ? '<button type="button" class="textlink" data-chat="clear-cut">Clear cut marker</button>' : '<button type="button" class="textlink" data-chat="mark-cut" title="Save this chat’s token count through the latest turn">Mark acceptable cut</button>') : ''}
    ${chat ? '<a class="textlink" href="#cost">See estimated cost</a><button type="button" class="textlink" data-chat="usage-report">Download production usage</button>' : ''}
    </div>`
}
