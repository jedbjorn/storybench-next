import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'

// Playwright-managed Chromium pages emulate focus and stay visible even when
// another tab is selected. Use an unmanaged context for native visibility.
export async function nativeTabs(browser, origin, timeout) {
  const control = await browser.newBrowserCDPSession()
  const { browserContextId } = await control.send('Target.createBrowserContext', {
    disposeOnDetach: true,
    proxyServer: '127.0.0.1:9',
    proxyBypassList: '127.0.0.1'
  })
  let sequence = 0
  const pending = new Map()
  const traffic = new Map()
  // Playwright exposes browser CDP messages through this session. Tunnel tab
  // commands inside it without attaching a Playwright Page to either tab.
  control.on('Target.receivedMessageFromTarget', ({ sessionId, message }) => {
    const event = JSON.parse(message)
    if (event.method === 'Network.requestWillBeSent') {
      traffic.get(sessionId)?.push(new URL(event.params.request.url))
    }
    const result = pending.get(event.id)
    if (result) {
      if (event.error) result.reject(Error(event.error.message))
      else result.resolve(event.result)
    }
  })
  return async (path) => {
    const { targetId } = await control.send('Target.createTarget', {
      browserContextId,
      url: 'about:blank'
    })
    const { sessionId } = await control.send('Target.attachToTarget', { targetId })
    const requests = []
    traffic.set(sessionId, requests)
    async function send(method, params = {}) {
      const id = ++sequence
      const result = Promise.withResolvers()
      pending.set(id, result)
      const deadline = setTimeout(
        () => result.reject(Error(`Chromium did not answer ${method}`)),
        timeout
      )
      try {
        await control.send('Target.sendMessageToTarget', {
          sessionId,
          message: JSON.stringify({ id, method, params })
        })
        return await result.promise
      } finally {
        clearTimeout(deadline)
        pending.delete(id)
      }
    }
    const read = async (expression) => {
      const value = await send('Runtime.evaluate', { expression, returnByValue: true })
      assert.ok(!value.exceptionDetails, value.exceptionDetails?.exception?.description)
      return value.result.value
    }
    await send('Network.enable')
    const navigation = await send('Page.navigate', { url: origin + path })
    assert.ok(!navigation.errorText, navigation.errorText)
    return {
      requests,
      read,
      activate: () => control.send('Target.activateTarget', { targetId }),
      async waitFor(expression) {
        const deadline = Date.now() + timeout
        do {
          if (await read(expression)) return
          await delay(50)
        } while (Date.now() < deadline)
        assert.fail(`Browser condition did not become true: ${expression}`)
      }
    }
  }
}
