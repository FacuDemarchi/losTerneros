#!/usr/bin/env node
import { execFile, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const root = new URL('../../../', import.meta.url)
const host = '127.0.0.1'
const routes = new Set(['/', '/config', '/piloto-caja'])
const kinds = { html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css',
  svg: 'image/svg+xml', png: 'image/png', json: 'application/json' }

// Use only the generated bundle and listed public assets, never request-derived file paths.
async function frontend(backend, local = false) {
  const bundle = await build({
    root: fileURLToPath(root), configFile: false, envFile: false, publicDir: false,
    define: {
      'import.meta.env.VITE_API_URL': JSON.stringify(`${backend}/api`),
      'import.meta.env.VITE_CAJA_PILOT': JSON.stringify(local ? 'local' : '1'),
    },
    build: { write: false },
  })
  const files = new Map(bundle.output.map(asset => [
    `/${asset.fileName}`, asset.type === 'chunk' ? asset.code : asset.source,
  ]))
  for (const name of ['vite.svg', 'manifest.json', 'icons/icon-192.png', 'icons/icon-512.png']) {
    files.set(`/${name}`, await readFile(new URL(`public/${name}`, root)))
  }
  return files
}

async function serve({ files, pages, connections, port, api }) {
  const server = createServer(async (req, res) => {
    const authority = `${host}:${server.address().port}`
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    if (req.headers.host !== authority || (req.headers.origin && req.headers.origin !== `http://${authority}`)) {
      return res.writeHead(403).end()
    }
    if (await api(req, res)) return
    if (req.method !== 'GET') return res.writeHead(405, { Allow: 'GET' }).end()
    const path = pages.has(req.url) ? '/index.html' : req.url
    if (!files.has(path)) return res.writeHead(404).end()
    res.setHeader('Content-Security-Policy', `default-src 'self'; connect-src 'self'${connections}; style-src 'self' 'unsafe-inline'; img-src 'self' data:`)
    res.writeHead(200, { 'Content-Type': kinds[path.split('.').at(-1)] ?? 'application/octet-stream' })
    res.end(files.get(path))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
  return {
    url: `http://${host}:${server.address().port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

function invokeLocal(binary, dir, command, body) {
  return new Promise(resolve => {
    const child = execFile(binary, ['--local', dir, command], { timeout: 2000 }, (error, stdout) => {
      try {
        if (!error) return resolve(JSON.parse(stdout))
      } catch { /* Treat an invalid Rust reply as unavailable. */ }
      resolve([503, null])
    })
    child.stdin.on('error', () => {})
    child.stdin.end(body)
  })
}

async function startLocal(binary, dir, port) {
  const files = await frontend('', true)
  return serve({ files, pages: new Set(['/caja-local']), connections: '', port, api: async (req, res) => {
    const command = req.url?.match(/^\/__caja\/(catalog|history|close)$/)?.[1]
    if (!command) return false
    const method = command === 'close' ? 'POST' : 'GET'
    if (req.method !== method) {
      res.writeHead(405, { Allow: method }).end()
      return true
    }
    let reply = [503, null]
    try {
      let body = ''
      if (command === 'close') {
        req.setEncoding('utf8')
        for await (const part of req) {
          body += part
          if (body.length > 32_768) { res.writeHead(413).end(); return true }
        }
      }
      reply = await invokeLocal(binary, dir, command, body)
    } catch { /* Report an unavailable save; the cashier keeps its draft. */ }
    res.writeHead(reply[0], { 'Content-Type': kinds.json }).end(JSON.stringify(reply[1]))
    return true
  } })
}

export async function startPilot({ binary, backendPort, store, port = 0 }) {
  if (!Number.isInteger(backendPort) || backendPort < 1 || backendPort > 65535 ||
      !Number.isInteger(port) || port < 0 || port > 65535 || !/^[\w-]{1,80}$/.test(store ?? '')) {
    throw new Error('Se requiere puerto local del backend y local descartable explícitos')
  }
  const backend = `http://${host}:${backendPort}`
  const files = await frontend(backend)
  let child, pending, requestId = 0
  const finish = (payload = null) => {
    if (!pending) return
    const { resolve, timer } = pending
    pending = undefined
    clearTimeout(timer)
    resolve(payload)
  }
  const catalog = () => {
    if (!child?.stdin.writable) return null
    if (pending) return pending.promise
    const id = ++requestId
    const timer = setTimeout(finish, 1500)
    let resolve
    const promise = new Promise(done => { resolve = done })
    pending = { id, resolve, promise, timer }
    child.stdin.write(`catalog ${id}\n`)
    return promise
  }
  const web = await serve({ files, pages: routes, connections: ` ${backend} ws://${host}:${backendPort}`, port, api: async (req, res) => {
    if (req.method !== 'GET' || req.url !== '/__caja/catalog') return false
    const data = await catalog()
    res.writeHead(data ? 200 : 503, { 'Content-Type': kinds.json })
    res.end(JSON.stringify(data ?? { error: 'Catálogo de Rust no confirmado' }))
    return true
  } })
  child = spawn(binary, ['--pilot-catalog', '--name', 'Piloto', '--base', backend, '--store', store],
    { stdio: ['pipe', 'pipe', 'inherit'] })
  child.on('error', error => { console.error(error.message); finish() })
  child.stdin.on('error', () => finish())
  child.on('exit', () => finish())
  createInterface({ input: child.stdout }).on('line', line => {
    try {
      const data = JSON.parse(line)
      if (data.event === 'pilot_catalog' && data.requestId === pending?.id &&
          data.pid === child.pid && data.store === store) {
        finish(Array.isArray(data.categories) ? { store, pid: data.pid, categories: data.categories } : null)
      }
    } catch (error) {
      console.error('Respuesta inválida de caja:', error.message)
      finish()
    }
  })
  return {
    url: web.url,
    close() {
      finish()
      child?.kill()
      return web.close()
    },
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [binary, backendPort, store, port] = process.argv.slice(2)
  if (process.argv.length !== 6 || !binary || !backendPort || !store || !port ||
      (backendPort === '--local' && (!/^\d+$/.test(port) || Number(port) > 65535))) {
    console.error('Uso: node prototype/cajas-sync/scripts/pilot.mjs BINARIO_CAJA --local DIR_DATOS PUERTO_WEB\n  o: node prototype/cajas-sync/scripts/pilot.mjs BINARIO_CAJA PUERTO_BACKEND LOCAL PUERTO_WEB')
    process.exitCode = 2
  } else if (backendPort === '--local') {
    const local = await startLocal(binary, store, Number(port))
    console.log(`Caja local: ${local.url}/caja-local`)
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void local.close())
  } else {
    const pilot = await startPilot({ binary, backendPort: Number(backendPort), store, port: Number(port) })
    console.log(`Caja piloto: ${pilot.url}/piloto-caja | Dueño: ${pilot.url}/config`)
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void pilot.close())
  }
}
