import { esc } from './ui.js'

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
    const { current, version, url, windows, ready } = await api('updates', { action: 'check' })
    if (!panel.isConnected) return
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
    panel.innerHTML += `<p>Save your work, finish exports and close external agent sessions first. Your library stays in place.</p>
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
