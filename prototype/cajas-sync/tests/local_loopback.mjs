// Browser + actual launcher/Rust, with only an explicitly provisioned disposable catalog.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchFirefox, until } from './firefox.mjs'

assert(process.argv[2], 'Uso: node local_loopback.mjs BINARIO_CAJA')
const binary = resolve(process.argv[2])
const root = fileURLToPath(new URL('../../../', import.meta.url))
const scratch = await mkdtemp(join(tmpdir(), 'caja-local-'))
const data = join(scratch, 'data')
const catalog = join(data, 'catalog.json')
const script = 'prototype/cajas-sync/scripts/pilot.mjs'
const provision = pricePerUnit => writeFile(catalog, JSON.stringify({ storeId: 'local-prueba', categories: [
  { id: 'vacuno', label: 'Vacuno', products: [{ id: 'cut', name: 'Corte prueba', pricePerUnit, unitType: 'weight' }] },
] }))
let app, driver, browser
async function start() {
  let output = '', errors = ''
  app = spawn(process.execPath, [script, binary, '--local', data, '0'], { cwd: scratch })
  app.stdout.on('data', part => { output += part })
  app.stderr.on('data', part => { errors += part })
  return until(() => {
    assert.equal(app.exitCode, null, `La caja no arrancó: ${errors}`)
    return output.match(/^Caja local: (http:\/\/127\.0\.0\.1:\d+\/caja-local)$/m)?.[1]
  })
}
async function stop() {
  if (!app || app.exitCode !== null || app.signalCode !== null) return
  const exited = once(app, 'exit')
  app.kill('SIGTERM')
  assert.deepEqual(await exited, [0, null])
}
try {
  await mkdir(join(scratch, 'prototype/cajas-sync/scripts'), { recursive: true })
  await mkdir(data)
  for (const path of ['index.html', 'package.json', 'tsconfig.json', 'tsconfig.app.json',
    'tsconfig.node.json', 'src', 'public', script]) {
    await cp(join(root, path), join(scratch, path), { recursive: true })
  }
  await symlink(resolve(process.env.PILOT_NODE_MODULES ?? join(root, 'node_modules')), join(scratch, 'node_modules'), 'dir')
  let url = await start()
  const request = (path, options) => fetch(new URL(`/__caja/${path}`, url), { ...options, signal: AbortSignal.timeout(4000) })
  browser = await launchFirefox(scratch, process => { driver = process })
  const texts = css => browser.run('return [...document.querySelectorAll(arguments[0])].map(el => el.textContent.trim())', css)
  const waitText = (css, value) => until(async () => (await texts(css)).includes(value))
  const row = () => texts('.ticket-row .ticket-cell')
  const close = '.local-close'
  const history = () => request('history').then(async res => {
    assert.equal(res.status, 200)
    return res.json()
  })
  await browser.goto(url)
  await waitText('[role=status]', 'No hay catálogo local. Provisione catalog.json.')
  assert.deepEqual(await texts('.mobile-show-prices-btn, a[href="/config"], .config-table'), [])
  assert.equal(await browser.run(`return getComputedStyle(document.querySelector('.mobile-ticket-actions')).display`), 'none')
  assert.equal((await fetch(new URL('/config', url))).status, 404)
  assert.deepEqual(await texts('.product-button'), [])
  assert.equal((await request('catalog')).status, 404)
  await writeFile(catalog, '{')
  await browser.click('.local-refresh')
  await waitText('[role=status]', 'No se pudo leer el catálogo local.')
  assert.deepEqual(await texts('.product-button'), [])
  assert.equal((await request('catalog')).status, 422)
  console.log('1. Catálogo faltante e inválido se distinguen; ningún precio inventado')

  await provision(10000)
  await browser.click('.local-refresh')
  await browser.click('.product-button')
  await browser.type('.weight-modal-input', '0.500')
  await browser.click('.weight-modal-confirm')
  await waitText('.pos-total-value', '5.000,00')
  const expectedRow = ['Corte prueba', '0.500', '10.000,00', '5.000,00']
  assert.deepEqual(await row(), expectedRow)
  assert.deepEqual(await history(), [])
  await browser.run(`window.closeRequests = []; window.closeStatuses = []; const original = window.fetch;
    window.fetch = async (...args) => {
      const closing = args[0] === '/__caja/close'; if (closing) closeRequests.push(args[1].body);
      const response = await original(...args); if (closing) closeStatuses.push(response.status); return response;
    }`)
  await writeFile(join(data, 'local-prueba'), 'bloqueo descartable')
  await browser.click(close)
  await waitText('[role=alert]', 'No se pudo guardar el ticket local. El ticket sigue abierto.')
  assert.deepEqual(await row(), expectedRow)
  assert.deepEqual(await texts('.local-close-result'), [])
  await rename(join(data, 'local-prueba'), join(data, 'bloqueo'))
  assert.deepEqual(await history(), [])
  console.log('2. Fallo real de guardado: ticket intacto, sin éxito ni historial escrito')

  await browser.run(`const button = document.querySelector(arguments[0]); button.click(); button.click()`, close)
  await waitText('.local-close-result', 'Ticket de prueba guardado localmente.')
  await waitText('.ticket-empty', 'Sin ítems en el ticket')
  const bodies = await browser.run('return closeRequests')
  assert.equal(bodies.length, 2)
  assert.equal(bodies[0], bodies[1])
  assert.deepEqual(await browser.run('return closeStatuses'), [503, 200])
  const [ticket] = await history()
  assert.deepEqual(ticket, { id: JSON.parse(bodies[0]).id, timestamp: ticket.timestamp, store: 'local-prueba',
    type: 'normal', items: [{ productId: 'cut', name: 'Corte prueba', quantity: 0.5, pricePerUnit: 10000, unitType: 'weight' }], total: 5000 })
  assert(Number.isSafeInteger(ticket.timestamp) && ticket.timestamp > 0)
  const replay = await request('close', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: bodies[0] })
  assert.equal(replay.status, 200)
  assert.deepEqual(await replay.json(), ticket)
  assert.deepEqual(await history(), [ticket])
  console.log('3. Cierre único aun si se reenvía la solicitud: 0.500 kg × $10.000/kg = $5.000')

  const before = app.pid
  await stop()
  await provision(12000)
  url = await start()
  assert.notEqual(app.pid, before)
  await browser.goto(url)
  await waitText('[role=status]', 'Catálogo local de Rust · Local local-prueba')
  await browser.click('.history-toggle-button')
  await waitText('.local-history-line', 'Corte prueba · 0.500 kg × $10.000,00')
  assert.deepEqual(await texts('.local-history-total'), ['Local local-prueba · $5.000,00'])
  assert.deepEqual(await texts('.local-history-reference'), [`Ticket ${ticket.id.slice(0, 8)}`])
  assert.equal((await texts('.local-history-ticket')).length, 1)
  assert.deepEqual(await history(), [ticket])
  assert.equal((await (await request('catalog')).json()).categories[0].products[0].pricePerUnit, 12000)
  assert.deepEqual(await browser.run(`return performance.getEntriesByType('resource')
    .map(entry => entry.name).filter(name => !name.startsWith(location.origin + '/'))`), [])
  console.log('4. Proceso reiniciado: 1 ticket idéntico en pantalla y por HTTP, aunque el catálogo cambió a $12.000/kg')
} finally {
  try { await browser?.close() } finally {
    driver?.kill()
    await stop()
    await rm(scratch, { recursive: true, force: true })
  }
}
