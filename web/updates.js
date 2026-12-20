import { esc } from './ui.js'

const link = (url, text) =>
  `<a class="textlink" target="_blank" rel="noopener noreferrer" href="${esc(url)}">${text}</a>`

// Plugin releases change agent skills and tools for this app version without reinstalling it.
function pluginSection({ api, modal }, plugins) {
  const box = document.createElement('section')
  box.className = 'plugin-status'
  box.setAttribute('aria-live', 'polite')
  const label = (tag) => esc(tag.replace(/^plugins-v/, ''))
  const name =
    plugins.current === 'bundled'
      ? 'the plugins bundled with this app'
      : 'plugins ' + label(plugins.current)
  if (plugins.error) box.innerHTML = `<p role="alert">Plugin updates: ${esc(plugins.error)}</p>`
  else if (!plugins.version) box.innerHTML = `<p>Plugins are up to date. You’re using ${name}.</p>`
  else if (!plugins.ready)
    box.innerHTML = `<strong>Plugins ${label(plugins.version)} are available</strong>
      <p>Plugin updates install only in the desktop app. ${link(plugins.url, 'View the plugin release')}</p>`
  else {
    box.innerHTML = `<strong>Plugins ${label(plugins.version)} are available</strong>
      <p>You’re using ${name}. ${link(plugins.url, 'Read release notes')}</p>
      <p>Finish active work first. New agent sessions use the updated skills and tools. No restart is needed.</p>
      <footer><button class="btn primary" data-plugins>Update plugins</button></footer>`
    box.querySelector('[data-plugins]').onclick = async () => {
      box.innerHTML = '<p>Downloading and verifying the plugins…</p>'
      try {
        const { plugins: version, warnings = [] } = await api('updates', {
          action: 'install-plugins',
          confirm: true,
          version: plugins.version
        })
        box.innerHTML = `<strong>Plugins ${label(version)} installed</strong>
          <p>New agent sessions use them now. Storybench refreshes managed CLI plugins automatically.</p>
          ${warnings.map((message) => `<p role="alert">${esc(message)} Storybench will retry on launch.</p>`).join('')}`
      } catch (error) {
        box.innerHTML = `<p role="alert">${esc(error.message)}</p>`
      }
    }
  }
  modal.querySelector('.update-status').after(box)
}

export async function updatesDialog({ api, show, modal }) {
  show(
    '<h2>Storybench updates</h2><section class="update-status" aria-live="polite"><p>Checking GitHub for releases…</p></section>'
  )
  const panel = modal.querySelector('.update-status')
  function failure(error) {
    panel.innerHTML = `<p role="alert">${esc(error.message)}</p>
      <p>Check your connection or <a class="textlink" target="_blank" rel="noopener noreferrer" href="https://github.com/jedbjorn/storybench-next/releases">view releases on GitHub</a>.</p>
      <footer><button class="btn">Check again</button></footer>`
    panel.querySelector('button').onclick = () => updatesDialog({ api, show, modal })
  }
  try {
    const { current, version, url, windows, ready, plugins } = await api('updates', {
      action: 'check'
    })
    if (!panel.isConnected) return
    if (plugins) pluginSection({ api, modal }, plugins)
    if (!version) {
      panel.innerHTML = `<strong>${esc(current)} is up to date</strong><p>No newer release is available.</p>`
      return
    }
    panel.innerHTML = `<strong>${esc(version)} is available</strong>
      <p>You’re running ${esc(current)}. <a class="textlink" target="_blank" rel="noopener noreferrer" href="${esc(url)}">Read release notes</a></p>`
    if (!ready) {
      panel.innerHTML +=
        '<p>Automatic installation is unavailable for this build. Follow the setup instructions in the release notes.</p>'
      return
    }
    panel.innerHTML += `<p>Save your work, finish exports and close external agent sessions first. Your library stays in place. Storybench refreshes managed CLI plugins when you reopen the app.</p>
      <p>${windows ? 'Storybench will verify the signed installer, quit and open Windows Setup.' : 'Storybench will verify the download and install it alongside this version. Quit and reopen the desktop app to switch.'}</p>
      <footer><button class="btn" data-do="close">Later</button><button class="btn primary">Update now</button></footer>`
    panel.querySelector('.primary').onclick = async () => {
      panel.innerHTML = '<p>Downloading and verifying the update… Keep Storybench open.</p>'
      const close = modal.querySelector('.close')
      close.disabled = true
      const wait = (e) => e.preventDefault()
      modal.addEventListener('cancel', wait)
      try {
        await api('updates', { action: 'install', confirm: true, version })
        panel.innerHTML = windows
          ? '<strong>Opening Windows Setup</strong><p>Finish setup, reopen Storybench and refresh this tab.</p>'
          : `<strong>${esc(version)} installed</strong><p>Quit Storybench and reopen it from Applications. Refresh this tab to continue.</p>`
      } catch (error) {
        failure(error)
      } finally {
        close.disabled = false
        modal.removeEventListener('cancel', wait)
      }
    }
  } catch (error) {
    failure(error)
  }
}
