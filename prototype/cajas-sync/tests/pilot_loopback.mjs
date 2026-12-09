// Disposable synthetic backend + real bridge and child. No DB, credentials or sales.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { cp, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { launchFirefox, until } from './firefox.mjs'

const [binary, mode, screenshot] = process.argv.slice(2)
assert(binary && [undefined, '--browser', '--serve'].includes(mode), 'BINARIO [--browser [CAPTURA_TMP] | --serve]')
const root = fileURLToPath(new URL('../../../', import.meta.url))
const modules = resolve(process.env.PILOT_NODE_MODULES ?? join(root, 'node_modules'))
// Resolve test-only packages at the cached dependency root, not as app dependencies.
const fixtureRequire = createRequire(join(modules, '..', 'package.json'))
const { Server } = fixtureRequire('socket.io')
const scratch = await mkdtemp(join(tmpdir(), 'caja-piloto-'))
const store = 'fixture'
const categories = pricePerUnit => [{ id: 'cat', label: 'Vacuno', products: [
  { id: 'cut', name: 'Corte piloto', pricePerUnit, unitType: 'weight' },
] }]
const global = categories(3000)
let scoped = categories(8000), saved, pilot, browser, driver, saleRequests = 0, denied = 0, blockBrowser = false
const denyBrowser = req => blockBrowser && (req.headers.origin || req.headers['user-agent']?.includes('Firefox'))
let resumeBootstrap
const bootstrap = new Promise(done => { resumeBootstrap = done })
const backend = createServer(async (req, res) => {
  if (denyBrowser(req)) { denied++; return res.writeHead(403).end() }
  const origin = req.headers.origin
  if (origin && origin !== pilot?.url) return res.writeHead(403).end()
  if (origin) res.setHeader('Access-Control-Allow-Origin', origin)
  const send = (status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
  if (req.method === 'OPTIONS') return res.writeHead(204, {
    'Access-Control-Allow-Methods': 'GET, POST',
    'Access-Control-Allow-Headers': 'Content-Type, bypass-tunnel-reminder',
  }).end()
  const url = new URL(req.url, 'http://127.0.0.1')
  if (req.method === 'GET') {
    if (url.pathname === '/api/config') {
      const id = url.searchParams.get('storeId')
      if (id === store) await bootstrap
      return send(200, { categories: id === store ? scoped : id ? [] : global })
    }
    if (url.pathname === '/api/stores') return send(200, [{ id: store, name: 'Local descartable' }])
    if (url.pathname === '/api/clients') return send(200, [])
  }
  if (req.method === 'POST' && origin === pilot?.url) {
    if (url.pathname === '/api/login') return send(200, { success: true, role: 'master' })
    if (url.pathname === '/api/config') {
      let raw = ''
      for await (const part of req) {
        raw += part
        if (raw.length > 16384) return send(413, {})
      }
      let config
      try { config = JSON.parse(raw) } catch { return send(400, {}) }
      if (config?.storeId !== store || !Array.isArray(config.categories)) return send(400, {})
      scoped = config.categories
      res.once('finish', () => { saved = { status: res.statusCode, ...config } })
      io.emit('config_updated', { storeId: store, categories: scoped })
      return send(200, { saved: store })
    }
  }
  if (url.pathname === '/api/sales') saleRequests++
  return send(404, {})
})
const io = new Server(backend, { cors: {
  origin: (origin, done) => done(null, origin === pilot?.url), credentials: true,
} })
io.engine.use((req, res, next) => {
  if (!denyBrowser(req)) return next()
  denied++
  res.writeHead(403).end()
})


try {
  // Build in isolated scratch; only copied app sources and pre-cached dependencies.
  const script = 'prototype/cajas-sync/scripts/pilot.mjs'
  await mkdir(join(scratch, 'prototype/cajas-sync/scripts'), { recursive: true })
  for (const path of ['index.html', 'package.json', 'tsconfig.json', 'tsconfig.app.json',
    'tsconfig.node.json', 'vite.config.ts', 'src', 'public', script]) {
    await cp(join(root, path), join(scratch, path), { recursive: true })
  }
  await symlink(modules, join(scratch, 'node_modules'), 'dir')
  const { startPilot } = await import(pathToFileURL(join(scratch, script)))
  await new Promise(done => backend.listen(0, '127.0.0.1', done))
  const backendPort = backend.address().port
  const origin = `http://127.0.0.1:${backendPort}`
  pilot = await startPilot({ binary: resolve(binary), backendPort, store })
  const endpoint = `${pilot.url}/__caja/catalog`
  const readCatalog = async () => {
    const response = await fetch(endpoint)
    return response.ok ? await response.json() : null
  }
  const missing = await fetch(endpoint)
  assert.equal(missing.status, 503)
  assert.deepEqual(await missing.json(), { error: 'Catálogo de Rust no confirmado' })
  assert.equal((await fetch(endpoint, { method: 'POST', body: 'partition' })).status, 405)
  assert.equal((await fetch(endpoint, { headers: { Origin: 'http://127.0.0.1:1' } })).status, 403)
  assert.equal((await fetch(`${pilot.url}/src/App.tsx`)).status, 404)
  resumeBootstrap()
  const before = await until(readCatalog)
  assert.deepEqual(before, { store, pid: before.pid, categories: categories(8000) })

  if (mode === '--serve') {
    console.log(`Fixture sintético: ${pilot.url}/config (Ingresar sin contraseña) → ${pilot.url}/piloto-caja`)
    await new Promise(done => { process.once('SIGINT', done); process.once('SIGTERM', done) })
  } else {
    if (mode === '--browser') {
      browser = await launchFirefox(scratch, child => { driver = child })
      await browser.goto(`${pilot.url}/config`)
      await browser.click('.login-btn')
      await browser.click('.store-card')
      await browser.type('.config-table input[type=number]', '10000')
      await until(async () => {
        const config = await (await fetch(`${origin}/api/config?storeId=${store}`)).json()
        return config.categories?.[0]?.products?.[0]?.pricePerUnit === 10000
      })
    } else {
      const ack = await fetch(`${origin}/api/config`, { method: 'POST',
        headers: { Origin: pilot.url, 'Content-Type': 'application/json' },
        body: JSON.stringify({ storeId: store, categories: categories(10000) }),
      })
      assert.equal(ack.status, 200)
      assert.deepEqual(await ack.json(), { saved: store })
    }
    assert.deepEqual(saved, { status: 200, storeId: store, categories: categories(10000) })
    const after = await until(async () => {
      const result = await readCatalog()
      return result?.categories[0]?.products[0]?.pricePerUnit === 10000 ? result : null
    })
    assert.deepEqual(after, { store, pid: before.pid, categories: categories(10000) })
    assert.deepEqual(await (await fetch(`${origin}/api/config`)).json(), { categories: global })
    console.log(`ACK ${store}; Rust PID ${after.pid}: 8000 → 10000; GET global: 3000`)

    if (browser) {
      const texts = css => browser.run('return [...document.querySelectorAll(arguments[0])].map(el => el.textContent.trim())', css)
      const storage = () => browser.run('return JSON.stringify(localStorage)')
      const ownerStorage = await storage()
      await browser.goto('about:blank')
      blockBrowser = true
      await browser.goto(`${pilot.url}/piloto-caja`)
      await until(async () => (await texts('.ticket-empty')).includes('Sin ítems en el ticket'))
      const weigh = async () => {
        await browser.click('.product-button')
        await browser.type('.weight-modal-input', '0.500')
        await browser.click('.weight-modal-confirm')
      }
      const row = () => until(async () => {
        const cells = await texts('.ticket-row .ticket-cell')
        return cells.length && cells
      })
      await weigh()
      assert.deepEqual(await row(), ['Corte piloto', '0.500', '10.000,00', '5.000,00'])
      assert.deepEqual(await texts('.pos-total-value'), ['5.000,00'])
      if (screenshot) await browser.screenshot(resolve(screenshot))
      assert.equal(await storage(), ownerStorage)
      assert.equal(denied, 0)
      console.log('Ticket piloto: 0.500 kg × $10.000/kg = $5.000; cero peticiones de caja al backend')
      process.kill(after.pid)
      await until(async () => (await fetch(endpoint)).status === 503)
      await browser.click('.ticket-cell-description')
      await weigh()
      await until(async () => (await texts('[role=status]')).includes('Catálogo de Rust no confirmado. No se pueden agregar ítems.'))
      assert.deepEqual(await texts('.ticket-empty'), ['Sin ítems en el ticket'])
      assert.deepEqual(await texts('.pos-total-value'), ['0,00'])
      assert.equal(denied, 0)
      assert.equal(await storage(), ownerStorage)
      // The normal cashier still follows its own web catalog and local ticket, no closing.
      blockBrowser = false
      await browser.goto(pilot.url)
      await weigh()
      assert.deepEqual(await row(), ['Corte piloto', '0.500', '3.000,00', '1.500,00'])
      console.log('PRESERVE /: 0.500 kg × $3.000/kg = $1.500 con Rust detenido')
    } else {
      process.kill(after.pid)
      await until(async () => (await fetch(endpoint)).status === 503)
    }
    assert.equal(saleRequests, 0)
    assert.deepEqual(await (await fetch(`${origin}/api/config?storeId=${store}`)).json(), { categories: categories(10000) })
    console.log('Rust detenido: 503; backend sigue a 10000; cero ventas')
  }
} finally {
  resumeBootstrap()
  try {
    await browser?.close()
  } finally {
    driver?.kill()
    await pilot?.close()
    await io.close()
    await rm(scratch, { recursive: true, force: true })
  }
}
