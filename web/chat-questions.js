import { esc, icon } from './ui.js'

export function questionPanel(panel, send, report) {
  let current, timer
  return (live) => {
    const q = live?.question
    if (q?.id === current) return
    clearInterval(timer)
    current = q?.id
    panel.hidden = !q
    panel.replaceChildren()
    if (!q) return
    panel.innerHTML = `<form>
      <header>${icon('message-circle-question-mark', 17)}<strong>${esc(q.title)}</strong><small></small></header>
      ${q.source ? '<small>' + esc(q.source) + '</small>' : ''}
      <div class="agent-prompt">${esc(q.prompt)}</div>
      ${q.multiple && q.choices.length ? '<small>Choose any that apply</small>' : ''}
      ${q.choices.map(({ label, description }, i) => `<label class="agent-pick"><input name="responsePick" value="${i}" type="${q.multiple ? 'checkbox' : 'radio'}"><span>${esc(label)}${description ? '<small>' + esc(description) + '</small>' : ''}</span></label>`).join('')}
      <textarea rows="2" maxlength="4000" aria-label="Your answer" placeholder="${q.choices.length ? 'Or write your own answer…' : 'Write your answer…'}"></textarea>
      <small>Shared with this agent and saved in history. Keep secrets out.</small>
      <div class="actions"><button type="button" class="btn">Skip</button><button type="submit" class="btn primary" disabled>Answer</button></div></form>`
    const form = panel.querySelector('form'),
      field = form.querySelector('textarea')
    field.hidden = q.custom === false
    const submit = form.querySelector('[type=submit]'),
      skip = form.querySelector('button')
    const clock = form.querySelector('header small')
    const tick = () => {
      const s = Math.max(0, Math.ceil((q.expires - Date.now()) / 1000))
      clock.textContent = Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0')
    }
    tick()
    timer = setInterval(tick, 1000)
    const picks = () => [...form.querySelectorAll('input:checked')].map((x) => q.choices[x.value].label)
    form.oninput = (e) => {
      if (!q.multiple) {
        if (e.target === field) for (const x of form.querySelectorAll('input')) x.checked = false
        else field.value = ''
      }
      submit.disabled = !field.value.trim() && !picks().length
    }
    async function respond(answers) {
      submit.disabled = skip.disabled = true
      try {
        await send('answer', { turn: live.id, request: q.id, answers })
      } catch (e) {
        if (current !== q.id) return
        report(e.message)
        submit.disabled = skip.disabled = false
      }
    }
    form.onsubmit = (e) => {
      e.preventDefault()
      if (!submit.disabled) respond([...picks(), field.value.trim()].filter(Boolean))
    }
    skip.onclick = () => respond(null)
  }
}
