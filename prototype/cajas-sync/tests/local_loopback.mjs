// Browser + actual launcher/Rust, with only an explicitly provisioned disposable catalog.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { cp, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { launchFirefox, until } from './firefox.mjs'

assert(process.argv[2], 'Uso: node local_loopback.mjs BINARIO_CAJA')
const binary = resolve(process.argv[2])
const root = fileURLToPath(new URL('../../../', import.meta.url))
const scratch = await mkdtemp(join(tmpdir(), 'caja-local-'))
const data = join(scratch, 'data')
const catalog = join(data, 'catalog.json')
const script = 'prototype/cajas-sync/scripts/pilot.mjs'
const categories = pricePerUnit => ['Vacuno', ...Array.from({ length: 12 }, (_, i) => `Categoría ${i + 1}`)]
  .map((label, i) => ({ id: `cat-${i}`, label, products: [{ id: i ? `cut-${i}` : 'cut',
    name: i ? `Producto ${i}` : 'Corte prueba', pricePerUnit, unitType: 'weight' }] }))
const provision = pricePerUnit => writeFile(catalog, JSON.stringify({ storeId: 'local-prueba', categories: categories(pricePerUnit) }))
let app, driver, browser, web, backend
async function start(args = ['--local', data], ready = /^Caja local: (http:\/\/127\.0\.0\.1:\d+\/caja-local)$/m) {
  let output = '', errors = ''
  app = spawn(process.execPath, [script, binary, ...args, '0'], { cwd: scratch })
  app.stdout.on('data', part => { output += part })
  app.stderr.on('data', part => { errors += part })
  return until(() => {
    assert.equal(app.exitCode, null, `La caja no arrancó: ${errors}`)
    return output.match(ready)?.[1]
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
  const cashClose = '.local-payment-actions button:first-child'
  const cardClose = '.local-payment-actions button:nth-child(2)'
  const disabled = css => browser.run('return document.querySelector(arguments[0]).disabled', css)
  const saleAlert = 'No se pudo guardar el ticket local. El ticket sigue abierto.'
  const saleOK = 'Ticket guardado localmente.'
  const history = () => request('history').then(async res => {
    assert.equal(res.status, 200)
    return res.json()
  })
  await browser.goto(url)
  await waitText('[role=status]', 'No hay catálogo local. Provisione catalog.json.')
  assert.deepEqual(await texts('.mobile-show-prices-btn, a[href="/config"], .config-table'), [])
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
  const originalCatalog = await readFile(catalog, 'utf8')
  await browser.click('.local-refresh')
  await waitText('.product-button', 'Corte prueba')
  const layout = `const check = doc => {
    const rect = css => doc.querySelector(css).getBoundingClientRect();
    const strip = rect('.pos-category-strip'), buttons = rect('.pos-category-buttons');
    const productGrid = rect('.pos-products-grid'), product = rect('.product-button');
    const mobile = doc.querySelector('.mobile-ticket-toggle').getBoundingClientRect();
    return strip.top <= buttons.top && strip.bottom >= buttons.bottom &&
      strip.height <= buttons.height + mobile.height + 24 &&
      strip.bottom <= productGrid.top && product.height > 0 && product.bottom <= productGrid.bottom;
  };`
  assert.deepEqual(await texts('.category-button'), categories(10000).map(cat => cat.label))
  assert.deepEqual(await texts('.pos-main strong'), [], 'Sin encabezado diagnóstico')
  assert(await browser.run(`${layout} return check(document)`), 'Categorías compactas, sin solapar productos')
  await browser.run("document.querySelector('.category-button:last-child').click()")
  await waitText('.product-button', 'Producto 12')
  await browser.click('.category-button:first-child')
  assert.deepEqual(await texts('.mobile-ticket-actions'), [])
  assert.deepEqual(await texts('.local-payment-actions button'), ['Efectivo', 'Tarjeta'])
  const belowTotal = `const checkCart = doc => {
    const footer = doc.querySelector('.ticket-footer'), actions = doc.querySelector('.local-payment-actions');
    return footer.nextElementSibling === actions && footer.textContent.includes('Total Kg/Uni') &&
      [...actions.querySelectorAll('button')].every(button => {
        const box = button.getBoundingClientRect();
        return box.top >= footer.getBoundingClientRect().bottom && box.height >= 44 &&
          box.left >= 0 && box.right <= doc.defaultView.innerWidth && box.bottom <= doc.defaultView.innerHeight;
      });
  };`
  assert(await browser.run(`${belowTotal} return checkCart(document)`), 'Botones dentro del carrito, debajo del total')
  assert(await disabled(cashClose) && await disabled(cardClose))
  await browser.run(`const frame = document.createElement('iframe'); frame.id = 'mobile'; frame.src = location.href;
    frame.style.cssText = 'position:fixed;inset:0;width:390px;height:714px;border:0;z-index:9999'; document.body.append(frame)`)
  const mobile = (script, ...args) => browser.run(`const doc = document.querySelector('#mobile').contentDocument; ${script}`, ...args)
  await until(() => mobile("return doc?.querySelectorAll('.category-button').length === 13"))
  assert(await mobile(`${layout} return check(doc)`), 'Categorías y acceso al carrito sin solapamiento en móvil')
  await mobile("doc.querySelector('.mobile-ticket-toggle').click()")
  await until(() => mobile(`${belowTotal} return checkCart(doc)`))
  assert.deepEqual(await mobile("return [...doc.querySelectorAll('.local-payment-actions button')].map(button => button.textContent.trim())"), ['Efectivo', 'Tarjeta'])
  await browser.run("document.querySelector('#mobile').remove()")
  console.log('2. Sin diagnóstico; 13 categorías y productos accesibles; cierres debajo de Total Kg/Uni en escritorio y móvil')

  const weigh = async () => {
    await browser.click('.product-button')
    await browser.type('.weight-modal-input', '1.000')
    await browser.click('.weight-modal-confirm')
    await waitText('.pos-total-value', '10.000,00')
  }
  await weigh()
  const expectedRow = ['Corte prueba', '1.000', '10.000,00', '10.000,00']
  assert.deepEqual(await row(), expectedRow)
  assert.deepEqual(await history(), [])
  await browser.run(`window.closeRequests = []; window.closeStatuses = []; const original = window.fetch;
    window.fetch = async (...args) => {
      if (args[0] !== '/__caja/close') return original(...args);
      const body = args[1].body;
      closeRequests.push(body);
      const response = await original(...args);
      closeStatuses.push(response.status);
      if (JSON.parse(body).tender === 'card' && !window.releaseReply) {
        await new Promise(resolve => { window.releaseReply = resolve });
        throw new Error('Respuesta descartada por el fixture');
      }
      return response;
    }`)
  await writeFile(join(data, 'local-prueba'), 'bloqueo descartable')
  await browser.click(cashClose)
  await waitText('[role=alert]', saleAlert)
  assert.deepEqual(await row(), expectedRow)
  assert.deepEqual(await texts('.local-close-result'), [])
  assert(await disabled(cardClose))
  assert(await disabled('.ticket-clear-button'))
  await browser.run(`document.querySelector(arguments[0]).click(); document.querySelector('.ticket-cell-description').click()`, cardClose)
  assert.deepEqual(await row(), expectedRow)
  await rename(join(data, 'local-prueba'), join(data, 'bloqueo'))
  assert.deepEqual(await history(), [])

  await browser.run(`const button = document.querySelector(arguments[0]); button.click(); button.click()`, cashClose)
  await waitText('.local-close-result', saleOK)
  await waitText('.ticket-empty', 'Sin ítems en el ticket')
  const [cash] = await history()
  assert.deepEqual(cash, { id: cash.id, timestamp: cash.timestamp, store: 'local-prueba', tender: 'cash',
    type: 'normal', items: [{ productId: 'cut', name: 'Corte prueba', quantity: 1, pricePerUnit: 10000, unitType: 'weight' }], total: 10000 })
  assert(Number.isSafeInteger(cash.timestamp) && cash.timestamp > 0)
  console.log('3. Error real 503: conserva ítems y medio; doble toque y reintento guardan un solo cierre en efectivo')

  await weigh()
  await browser.click(cardClose)
  await until(() => browser.run("return typeof window.releaseReply === 'function'"))
  assert(await disabled(cashClose) && await disabled(cardClose))
  assert.deepEqual(await row(), expectedRow)
  await browser.run(`document.querySelector(arguments[0]).click(); document.querySelector(arguments[1]).click(); window.releaseReply()`, cashClose, cardClose)
  await waitText('[role=alert]', saleAlert)
  assert.deepEqual(await row(), expectedRow)
  assert(await disabled(cashClose))
  const card = (await history()).find(ticket => ticket.tender === 'card')
  assert.deepEqual(card, { ...cash, id: card.id, timestamp: card.timestamp, tender: 'card' })
  assert.notEqual(card.id, cash.id)
  await browser.click(cardClose)
  await waitText('.local-close-result', saleOK)
  await waitText('.ticket-empty', 'Sin ítems en el ticket')
  const bodies = await browser.run('return closeRequests')
  assert.equal(bodies.length, 4)
  assert.equal(bodies[0], bodies[1])
  assert.deepEqual(JSON.parse(bodies[0]), { id: cash.id, store: cash.store, items: cash.items, tender: 'cash' })
  assert.equal(bodies[2], bodies[3])
  assert.deepEqual(JSON.parse(bodies[2]), { id: card.id, store: card.store, items: card.items, tender: 'card' })
  assert.deepEqual(await browser.run('return closeStatuses'), [503, 200, 200, 200])
  assert.deepEqual(await history(), [card, cash])
  assert.equal(await readFile(catalog, 'utf8'), originalCatalog)
  console.log('4. Tarjeta: mismo total de $10.000; respuesta perdida, bloqueo y reintento sin duplicación')

  const { tender: ignored, ...legacy } = { ...cash, id: '00000000-0000-4000-8000-000000000001', timestamp: 1 }
  await writeFile(join(data, 'local-prueba', `${legacy.id}.json`), JSON.stringify(legacy))
  const before = app.pid
  await stop()
  await provision(12000)
  url = await start()
  assert.notEqual(app.pid, before)
  await browser.goto(url)
  await waitText('.product-button', 'Corte prueba')
  await browser.click('.history-toggle-button')
  const line = 'Corte prueba · 1.000 kg × $10.000,00'
  await waitText('.local-history-line', line)
  assert.deepEqual(await texts('.local-history-line'), [line, line, line])
  assert.deepEqual(await texts('.local-history-tender'), ['Tarjeta', 'Efectivo', 'Medio no registrado'])
  assert.deepEqual(await texts('.local-history-total'), Array(3).fill('Local local-prueba · $10.000,00'))
  assert.deepEqual(await history(), [card, cash, legacy])
  assert.equal((await (await request('catalog')).json()).categories[0].products[0].pricePerUnit, 12000)
  assert.deepEqual(await browser.run(`return performance.getEntriesByType('resource')
    .map(entry => entry.name).filter(name => !name.startsWith(location.origin + '/'))`), [])
  console.log('5. Historial tras reinicio: tarjeta, efectivo y ticket anterior sin medio; precios originales intactos')

  // Standard cashier keeps its web catalog/controls and never calls the local ticket endpoint.
  const { startPilot } = await import(pathToFileURL(join(scratch, script)))
  let backendRequests = 0
  backend = createServer((req, res) => {
    backendRequests++
    if (web && req.headers.origin === web.url) res.setHeader('Access-Control-Allow-Origin', web.url)
    if (req.method === 'OPTIONS') return res.writeHead(204, {
      'Access-Control-Allow-Methods': 'GET', 'Access-Control-Allow-Headers': 'Content-Type, bypass-tunnel-reminder',
    }).end()
    const path = new URL(req.url, 'http://127.0.0.1').pathname
    const content = path === '/api/config' ? { categories: categories(3000) } : path === '/api/clients' ? [] : null
    res.writeHead(content ? 200 : 404, { 'Content-Type': 'application/json' }).end(JSON.stringify(content))
  })
  await new Promise(done => backend.listen(0, '127.0.0.1', done))
  const rejected = [['--local', data], [String(backend.address().port), 'web-fixture']].map(args =>
    spawnSync(process.execPath, [script, binary, ...args, '0', 'extra'], { cwd: scratch, encoding: 'utf8', timeout: 10000 }))
  const usage = 'Uso: node prototype/cajas-sync/scripts/pilot.mjs BINARIO_CAJA --local DIR_DATOS PUERTO_WEB\n  o: node prototype/cajas-sync/scripts/pilot.mjs BINARIO_CAJA PUERTO_BACKEND LOCAL PUERTO_WEB\n'
  assert.deepEqual(rejected.map(({ status, stdout, stderr }) => [status, stdout, stderr]), [[2, '', usage], [2, '', usage]])
  assert.deepEqual([backendRequests, await history(), await readFile(catalog, 'utf8')],
    [0, [card, cash, legacy], JSON.stringify({ storeId: 'local-prueba', categories: categories(12000) })])
  web = await startPilot({ binary, backendPort: backend.address().port, store: 'web-fixture' })
  await browser.goto(web.url)
  await browser.click('.product-button')
  await browser.type('.weight-modal-input', '0.500')
  await browser.click('.weight-modal-confirm')
  await waitText('.pos-total-value', '1.500,00')
  assert.deepEqual(await row(), ['Corte prueba', '0.500', '3.000,00', '1.500,00'])
  assert.deepEqual(await texts('.local-payment-actions'), [])
  assert.deepEqual(await texts('.mobile-ticket-actions button'), ['Cerrar Cliente', 'Tiquet B', 'Tiquet A'])
  assert.deepEqual(await browser.run("return performance.getEntriesByType('resource').filter(e => e.name.includes('/__caja/')).map(e => e.name)"), [])
  console.log('6. PRESERVE: caja web usa su catálogo, total de $1.500 y cierres originales, sin llamadas a caja local')
  await stop()
  assert(await start([String(backend.address().port), 'web-fixture'], /^Caja piloto: (http:\/\/127\.0\.0\.1:\d+)\/piloto-caja \| Dueño: \1\/config$/m))
  console.log('7. CLI: ambos modos rechazan argumentos sobrantes y conservan los arranques válidos')
} finally {
  try { await browser?.close() } finally {
    driver?.kill()
    await stop()
    await web?.close()
    if (backend) await new Promise(done => backend.close(done))
    await rm(scratch, { recursive: true, force: true })
  }
}
