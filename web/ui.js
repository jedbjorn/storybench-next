export const esc = (x) =>
  String(x ?? '').replace(
    /[<>"'&]/g,
    (c) => ({ '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '&': '&amp;' })[c]
  )
export function icon(name, size = 18) {
  const key = name
    .split('-')
    .map((x) => x[0].toUpperCase() + x.slice(1))
    .join('')
  const paths = lucide[key] || lucide.Circle
  return (
    '<svg class="icon" aria-hidden="true" width="' +
    size +
    '" height="' +
    size +
    '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
    paths
      .map(
        ([type, attrs]) =>
          '<' +
          type +
          ' ' +
          Object.entries(attrs)
            .map(([k, v]) => k + '="' + v + '"')
            .join(' ') +
          ' />'
      )
      .join('') +
    '</svg>'
  )
}
export function size(n) {
  const i = Math.min(4, Math.max(0, Math.floor(Math.log(n || 1) / Math.log(1024))))
  return +(n / 1024 ** i).toFixed(i ? 1 : 0) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB'][i]
}
export const when = (x) =>
  new Date(x).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  })
export function art(k) {
  const [bg, ink, highlight] = {
    youtube: ['#ffa284', '#792719', '#ff5125'],
    walkthrough: ['#a6d9fc', '#153776', '#377fe9'],
    hype: ['#ffd970', '#4b2a06', '#ffb01f'],
    presentation: ['#cdc3ff', '#412277', '#846afb'],
    blank: ['#eeede9', '#aaa69d', '#d6d3cd']
  }[k]
  const stars = (x, y) =>
    `<path fill="${ink}" d="M${x} ${y}q1 14 13 14-12 0-13 14-1-14-13-14 12 0 13-14"/>`
  const subject = {
    youtube: `<g transform="rotate(-12 155 79)"><rect x="95" y="46" width="119" height="83" rx="14" fill="${ink}"/><rect x="95" y="39" width="119" height="82" rx="14" fill="#fff6df" stroke="${ink}" stroke-width="2.5"/><circle cx="155" cy="80" r="30" fill="${highlight}"/><path d="M148 64l23 16-23 15z" fill="#fff"/></g>${stars(223, 17)}${stars(80, 90)}`,
    walkthrough: `<g transform="skewY(-7) translate(0 19)" stroke="${ink}" stroke-width="2.3"><rect x="102" y="47" width="116" height="80" rx="7" fill="${highlight}"/><rect x="91" y="36" width="116" height="80" rx="7" fill="#fffef2"/><path d="M91 53h116M100 45h3m4 0h3m4 0h3M105 69h71m-71 10h50"/><rect x="105" y="90" width="37" height="13" rx="3" fill="${highlight}"/><path fill="${ink}" d="m174 73 43 23-19 4 14 23-11 6-14-23-12 14z"/></g>${stars(235, 37)}`,
    hype: `<g stroke="${ink}" stroke-width="2.3"><rect x="96" y="44" width="122" height="80" rx="9" transform="rotate(-5 156 84)" fill="${ink}"/><g transform="rotate(-5 156 80)"><rect x="95" y="38" width="122" height="80" rx="9" fill="#fffef2"/><path d="M95 54h122M113 38l-8 16m28-16-8 16m28-16-8 16m28-16-8 16m28-16-8 16"/><path fill="${highlight}" d="M108 99h9v9h-9zm15-8h9v17h-9zm15-10h9v27h-9zm42-3h9v30h-9zm15-10h9v40h-9z"/><path fill="#ff5125" d="m171 57-19 29h11l-5 24 21-32h-11l8-21z"/></g></g>${stars(238, 26)}${stars(78, 96)}`,
    presentation: `<g stroke="${ink}" stroke-width="2.3"><rect x="91" y="42" width="106" height="77" rx="7" transform="rotate(-22 144 80)" fill="${ink}"/><rect x="99" y="40" width="106" height="77" rx="7" transform="rotate(-8 152 80)" fill="${highlight}"/><g transform="rotate(10 161 80)"><rect x="109" y="39" width="106" height="77" rx="7" fill="#fffef2"/><circle cx="177" cy="66" r="11" fill="#ffc94e"/><path fill="${highlight}" d="m119 100 24-37 20 24 13-9 28 22z"/></g></g>${stars(230, 19)}`,
    blank:
      '<circle r="30" cx="156" cy="80" fill="white"/><path d="M156 68v24m-12-12h24" stroke="' +
      ink +
      '" stroke-width="2.5" stroke-linecap="round"/>'
  }[k]
  return `<svg viewBox="0 0 312 160" aria-hidden="true" class="art" preserveAspectRatio="xMidYMid slice"><rect width="312" height="160" fill="${bg}"/><g fill="${ink}" opacity=".28">${Array.from({ length: 10 }, (_, i) => '<path d="M0 ' + (8 + i * 16) + 'h312" stroke="currentColor" stroke-dasharray="1 15" stroke-width="1.7"/>').join('')}</g>${k === 'blank' ? '' : '<ellipse fill="' + highlight + '" opacity=".42" cx="156" cy="80" rx="81" ry="81"/>'}${subject}</svg>`
}
