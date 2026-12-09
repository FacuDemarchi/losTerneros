import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

export async function until(probe) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const result = await probe()
    if (result) return result
    await delay(100)
  }
  assert.fail('No se cumplió la condición de la prueba')
}

export async function launchFirefox(scratch, registerDriver, { startupTimeoutMs = 8000 } = {}) {
  const portProbe = createServer()
  await new Promise(done => portProbe.listen(0, '127.0.0.1', done))
  const port = portProbe.address().port
  await new Promise(done => portProbe.close(done))
  const driver = spawn(process.env.GECKODRIVER ?? 'geckodriver', ['--host', '127.0.0.1', '--port', String(port), '--log', 'error'],
    { stdio: 'inherit', env: { ...process.env, TMPDIR: scratch, XDG_CACHE_HOME: scratch } })
  registerDriver(driver)
  let failure
  driver.on('error', error => { failure = error })
  const url = `http://127.0.0.1:${port}`
  await until(async () => {
    if (failure) throw failure
    try { return (await fetch(`${url}/status`)).ok } catch { return false }
  })
  let session = ''
  const command = async (path, body, method = body ? 'POST' : 'GET', timeoutMs = 8000) => {
    const response = await fetch(`${url}${session}${path}`, { method,
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
    })
    const { value } = await response.json()
    if (value?.error === 'no such element') return null
    assert(response.ok, value?.message)
    return value
  }
  const started = await command('/session', { capabilities: { alwaysMatch: {
    browserName: 'firefox', 'moz:firefoxOptions': { binary: process.env.FIREFOX_BINARY, args: ['-headless'], prefs: {
      'network.proxy.type': 1, 'network.proxy.http': '127.0.0.1', 'network.proxy.http_port': 1,
      'network.proxy.ssl': '127.0.0.1', 'network.proxy.ssl_port': 1,
      'network.proxy.no_proxies_on': '127.0.0.1', 'network.proxy.failover_direct': false,
      'network.dns.disablePrefetch': true, 'network.trr.mode': 5,
      'extensions.update.enabled': false, 'extensions.systemAddon.update.enabled': false,
      'browser.newtabpage.enabled': false, 'messaging-system.rsexperimentloader.enabled': false,
    } },
  } } }, 'POST', startupTimeoutMs)
  session = `/session/${started.sessionId}`
  const element = async css => `/element/${Object.values(await until(() => command('/element', { using: 'css selector', value: css })))[0]}`
  await command('/window/rect', { width: 1280, height: 800 })
  return {
    goto: url => command('/url', { url }),
    click: async css => command(`${await element(css)}/click`, {}),
    type: async (css, text) => {
      const node = await element(css)
      await command(`${node}/clear`, {})
      await command(`${node}/value`, { text })
    },
    run: (script, ...args) => command('/execute/sync', { script, args }),
    screenshot: async path => writeFile(path, Buffer.from(await command('/screenshot'), 'base64')),
    close: () => command('', undefined, 'DELETE'),
  }
}
