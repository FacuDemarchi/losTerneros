// Run the real /config screen against two disposable stores, without a database.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { cp, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { launchFirefox, until } from './firefox.mjs'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const modules = resolve(process.env.PILOT_NODE_MODULES ?? join(root, 'node_modules'))
const require = createRequire(join(modules, '..', 'package.json'))
const { build } = await import(pathToFileURL(require.resolve('vite')))
const scratch = await mkdtemp(join(tmpdir(), 'gestion-locales-'))
const catalog = (name, pricePerUnit) => [{ id: 'cat', label: 'Vacuno', products: [
  { id: 'cut', name, unitType: 'weight', pricePerUnit },
] }]
const stores = new Map([['A', catalog('Corte A', 8000)], ['B', catalog('Corte B', 14500)]])
const writes = [], assets = new Map()
let browser, driver
const server = createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1')
  const json = (value, code = 200) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(value))
  if (req.method === 'POST' && pathname === '/api/login') return json({ success: true, role: 'master' })
  if (req.method === 'GET' && pathname === '/api/stores') return json([...stores.keys()].map(id => ({ id, name: `Local ${id}` })))
  if (req.method === 'GET' && pathname === '/api/config') return json({
    categories: stores.get(searchParams.get('storeId')) ?? catalog('Global', 3000),
  })
  if (req.method === 'POST' && pathname === '/api/config') {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const { storeId, categories } = JSON.parse(raw)
    writes.push([storeId, categories])
    if (!stores.has(storeId)) return json({}, 400)
    stores.set(storeId, categories)
    return json({ success: true })
  }
  const file = assets.get(pathname)
  if (!file) return json({}, 404)
  res.writeHead(200, { 'Content-Type': file.type }).end(file.body)
})

try {
  for (const name of ['src', 'index.html', 'package.json', 'tsconfig.json', 'tsconfig.app.json', 'tsconfig.node.json']) {
    await cp(join(root, name), join(scratch, name), { recursive: true })
  }
  await symlink(modules, join(scratch, 'node_modules'), 'dir')
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const origin = `http://127.0.0.1:${server.address().port}`
  const bundle = await build({ root: scratch, configFile: false, envFile: false, publicDir: false,
    logLevel: 'error', define: { 'import.meta.env.VITE_API_URL': JSON.stringify(`${origin}/api`) }, build: { write: false } })
  for (const item of bundle.output) {
    const html = item.fileName === 'index.html'
    assets.set(html ? '/config' : `/${item.fileName}`, { type: html ? 'text/html' : item.fileName.endsWith('.css') ? 'text/css' : 'application/javascript',
      body: item.type === 'chunk' ? item.code : item.source })
  }
  // A cold Firefox profile can take longer to start on a hosted runner.
  browser = await launchFirefox(scratch, p => { driver = p }, { startupTimeoutMs: process.env.GITHUB_ACTIONS === 'true' ? 45000 : 8000 })
  const login = async () => { await browser.goto(`${origin}/config`); await browser.click('.login-btn') }
  const price = '.config-table input[type=number]'
  const waitPrice = expected => until(async () => await browser.run(
    'return document.querySelector(arguments[0])?.value === arguments[1]', price, String(expected)))

  await login()
  await browser.click('.store-card:first-child')
  await waitPrice(8000)
  await browser.type(price, '10000')
  await browser.run('document.querySelector(arguments[0]).blur()', price)
  await until(() => stores.get('A')[0].products[0].pricePerUnit === 10000)
  await login() // Reload and reopen the previously selected A.
  await waitPrice(10000)
  await browser.click('.store-card:nth-child(2)')
  await waitPrice(14500)
  assert.deepEqual(stores.get('B'), catalog('Corte B', 14500))
  assert.deepEqual(stores.get('A'), catalog('Corte A', 10000))
  assert.deepEqual(writes.map(([id, cats]) => [id, cats[0].products[0].pricePerUnit]), [['A', 10000]])
  console.log('OK: un POST de A por $10.000, persiste al recargar; B sigue en $14.500 sin guardados.')
} finally {
  try { await browser?.close() } finally {
    driver?.kill()
    server.closeAllConnections()
    await new Promise(done => server.close(done))
    await rm(scratch, { recursive: true, force: true })
  }
}
