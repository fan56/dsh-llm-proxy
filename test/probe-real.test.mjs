import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as net from 'node:net'
import * as http from 'node:http'
import * as undici from 'undici'
import { Context } from '@deepseek-ai/cordis'
import { apply } from '../lib/index.js'
import { probeViaProxy } from '../lib/probe.js'

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const closeServer = (server) => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()) })
const timed = async (fn) => { const t0 = performance.now(); const v = await fn(); return [v, performance.now() - t0] }

// ① A port that answers nothing because nothing listens there.
async function deadPort() {
  const srv = net.createServer()
  await listen(srv)
  const { port } = srv.address()
  await new Promise((r) => srv.close(r))
  return port
}

// ② Accepts TCP, then never answers the CONNECT (tunnel black hole).
function connectHang() {
  const sockets = new Set()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('data', () => {})
    socket.on('close', () => sockets.delete(socket))
  })
  return { server, start: () => listen(server), port: () => server.address().port, stop: () => { for (const s of sockets) s.destroy(); return closeServer(server) } }
}

// ③ Answers CONNECT with 200, then swallows the TLS ClientHello.
function tlsHang() {
  const sockets = new Set()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    let responded = false
    socket.on('data', (chunk) => {
      if (!responded && chunk.toString().startsWith('CONNECT')) {
        responded = true
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      }
      // TLS bytes arrive and are dropped.
    })
    socket.on('close', () => sockets.delete(socket))
  })
  return { server, start: () => listen(server), port: () => server.address().port, stop: () => { for (const s of sockets) s.destroy(); return closeServer(server) } }
}

// ④ A real forward proxy for plain http:// targets, pointed at an origin
// that answers 503 (any HTTP answer proves the path reaches the provider).
async function fullProxy503() {
  const origin = http.createServer((_req, res) => { res.writeHead(503); res.end('busy') })
  await listen(origin)
  const originPort = origin.address().port
  const proxy = http.createServer((req, res) => {
    const upstream = http.request({ host: '127.0.0.1', port: originPort, path: req.url, method: req.method, headers: req.headers }, (up) => {
      res.writeHead(up.statusCode, up.headers)
      up.pipe(res)
    })
    upstream.on('error', () => { res.writeHead(502); res.end() })
    req.pipe(upstream)
  })
  await listen(proxy)
  return {
    port: proxy.address().port,
    stop: async () => { await closeServer(proxy); await closeServer(origin) },
  }
}

const TIMEOUT_MS = 200

test('probeViaProxy: dead port is false and fast', async () => {
  const port = await deadPort()
  const [healthy, ms] = await timed(() => probeViaProxy('https://api.example.com/', `http://127.0.0.1:${port}`, new AbortController().signal, TIMEOUT_MS))
  assert.equal(healthy, false)
  assert.ok(ms < 300, `dead port took ${ms.toFixed(0)}ms`)
})

test('probeViaProxy: CONNECT hang is bounded by probeTimeoutMs (not the 5-minute headers timeout)', async () => {
  const stub = connectHang()
  await stub.start()
  try {
    const [healthy, ms] = await timed(() => probeViaProxy('https://api.example.com/', `http://127.0.0.1:${stub.port()}`, new AbortController().signal, TIMEOUT_MS))
    assert.equal(healthy, false)
    assert.ok(ms < TIMEOUT_MS + 250, `CONNECT hang took ${ms.toFixed(0)}ms, expected < ${TIMEOUT_MS + 250}`)
  } finally {
    await stub.stop()
  }
})

test('probeViaProxy: TLS hang after CONNECT 200 is bounded by probeTimeoutMs', async () => {
  const stub = tlsHang()
  await stub.start()
  try {
    const [healthy, ms] = await timed(() => probeViaProxy('https://api.example.com/', `http://127.0.0.1:${stub.port()}`, new AbortController().signal, TIMEOUT_MS))
    assert.equal(healthy, false)
    assert.ok(ms < TIMEOUT_MS + 250, `TLS hang took ${ms.toFixed(0)}ms`)
  } finally {
    await stub.stop()
  }
})

test('probeViaProxy: a 503 from the origin through a working proxy counts as healthy', async () => {
  const stub = await fullProxy503()
  try {
    const [healthy] = await timed(() => probeViaProxy('http://api.example.com/', `http://127.0.0.1:${stub.port}`, new AbortController().signal, TIMEOUT_MS))
    assert.equal(healthy, true)
  } finally {
    await stub.stop()
  }
})

// Real Cordis Context + real ctx.logger: the #1 blocker was that detaching
// the logger receiver threw `TypeError: this is not a function` on a real
// host (verified against cordis 4.1.0: `const w = ctx.logger.warn; w()`).
// The skills/settings seams are provided on the real Context so the plugin's
// apply() runs unchanged; cleanup is via the fiber dispose returned by
// apply's ctx.effect machinery (ctx.dispose()) rather than any stop() API.
class Probe extends undici.Dispatcher {
  constructor(name) { super(); this.name = name; this.onDispatch = undefined }
  dispatch(options, handler) { this.onDispatch?.(options, handler); return true }
  async close() {}
  async destroy() {}
}

test('real Cordis logger: probe failure and recovery log through the real receiver without throwing', async () => {
  const ctx = new Context()
  const llm = new Probe('llm')
  const sys = new Probe('sys')
  let healthy = false
  let probeCalls = 0
  // Provide the two services apply() touches besides the logger.
  ctx.provide('skills', { registerProvider: () => () => {} })
  ctx.provide('settings', { on: () => () => {} })
  const logger = ctx.logger
  assert.ok(logger, 'real Context must expose a logger')
  const seen = []
  for (const level of ['warn', 'info']) {
    const orig = logger[level]
    // Cordis LoggerService is a callable instance: prototype methods invoke
    // `this()`, so a detached call throws TypeError. Recording `typeof this`
    // proves the receiver survived (it may be the callable wrapper rather
    // than the same object identity as the ctx.logger accessor).
    logger[level] = function (...args) {
      seen.push({ level, thisIsFunction: typeof this === 'function', args })
      return orig.apply(this, args)
    }
  }
  const config = {
    enabled: { get: () => true },
    systemMode: { get: () => 'env' },
    llmProxy: { get: () => [{ match: 'api.example.com', proxy: 'http://127.0.0.1:7888', probe: true, probeIntervalMs: 1000 }] },
  }
  apply(ctx, config, {
    prober: async () => { probeCalls += 1; return healthy },
    createSystemDispatcher: () => sys,
    createProxyDispatcher: () => llm,
  })
  const handler = { onResponseError() {} }
  const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r)) }
  try {
    llm.onDispatch = (_o, h) => h.onResponseError?.({}, Object.assign(new Error('t'), { code: 'UND_ERR_CONNECT_TIMEOUT' }))
    undici.getGlobalDispatcher().dispatch({ origin: 'https://api.example.com', path: '/', method: 'GET' }, handler)
    await settle()
    assert.equal(probeCalls, 1)
    healthy = true
    // The config validation floor is 1000ms; wait just past one full down-state
    // recovery interval so the forced re-probe fires and logs "recovered".
    await new Promise((r) => setTimeout(r, 1150))
    await settle()
    const warns = seen.filter((s) => s.level === 'warn')
    const infos = seen.filter((s) => s.level === 'info')
    assert.ok(warns.length >= 1, 'warn must reach the real logger')
    assert.ok(warns.every((s) => s.thisIsFunction), 'logger methods must keep their callable receiver')
    assert.ok(String(warns[0].args[1]).includes('hot probe failed'))
    assert.ok(infos.length >= 1 && infos.every((s) => s.thisIsFunction), 'recovery info must keep callable receiver')
    assert.ok(String(infos.at(-1).args[1]).includes('recovered'))
  } finally {
    // Cordis effects live on the context fiber; ctx.fiber.dispose() runs the
    // plugin's registered cleanup (restore globals + close routers).
    await ctx.fiber.dispose()
    for (const level of ['warn', 'info']) delete logger[level]
  }
})
