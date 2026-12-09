import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as undici from 'undici'
import { createProxyRouterDispatcher } from '../lib/router.js'
import { isProbeTriggerError } from '../lib/probe.js'
import { resolveConfig } from '../lib/index.js'

class Scripted extends undici.Dispatcher {
  constructor(name, onDispatch) {
    super()
    this.name = name
    this.calls = []
    this.onDispatch = onDispatch
  }
  dispatch(options, handler) {
    this.calls.push(options.origin instanceof URL ? options.origin.origin : String(options.origin))
    this.onDispatch?.(options, handler)
    return true
  }
  async close() {}
  async destroy() {}
}

const tick = () => new Promise((resolve) => setImmediate(resolve))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const PRIMARY = 'http://127.0.0.1:7888'
const FALLBACK = 'http://127.0.0.1:7899'
const GET = (origin) => ({ origin, path: '/', method: 'GET' })

function counting(counter, fn) {
  return async (...args) => {
    counter.inFlight += 1
    counter.calls.push(args[1])
    try {
      return await fn(...args)
    } finally {
      counter.inFlight -= 1
    }
  }
}
async function settle(counter) {
  while (counter.inFlight > 0) await tick()
  await tick()
  await tick()
}
function coded(code, message = code) {
  return Object.assign(new Error(message), { code })
}
const TIMEOUT = () => coded('UND_ERR_CONNECT_TIMEOUT', 'connect timeout')

// #3 — once an entry is down, late failures of requests that were already in
// flight must not re-probe; recovery is paced only by probeIntervalMs.
test('#3 down state ignores late in-flight failures (no re-probe storm)', async () => {
  const llm = new Scripted('llm')
  const counter = { inFlight: 0, calls: [] }
  const router = createProxyRouterDispatcher(
    [{ match: 'api.example.com', proxy: PRIMARY, probe: true, probeIntervalMs: 60 }],
    { systemDispatcher: new Scripted('sys'), proxyFactory: () => llm, prober: counting(counter, async () => false) },
  )
  llm.onDispatch = (_o, h) => h.onResponseError?.({}, TIMEOUT())
  const handler = { onResponseError() {} }
  router.dispatch(GET('https://api.example.com'), handler)
  await settle(counter)
  const n = counter.calls.length
  assert.equal(n, 1)
  // Requests issued before "down" now report ECONNREFUSED one by one.
  llm.onDispatch = (_o, h) => h.onResponseError?.({}, coded('ECONNREFUSED', 'refused'))
  for (let i = 0; i < 3; i += 1) router.dispatch(GET('https://api.example.com'), handler)
  await settle(counter)
  assert.equal(counter.calls.length, n, 'late failures must not trigger a probe while down')
  // Recovery is paced solely by probeIntervalMs (60ms here): after ~130ms
  // exactly TWO forced re-probes have fired (at ~60ms and ~120ms), not one
  // per each of the 3 late failures. The important assertion above is that
  // the 3 late failures added zero probes; here we only assert pacing.
  await sleep(130)
  await settle(counter)
  assert.equal(counter.calls.length, n + 2, 'recovery re-probes are interval-paced, not failure-paced')
  await router.close()
})

// #4 — AggregateError.errors must be walked; tunnel 5xx must trigger; HTTP
// status messages must not; cyclic cause graphs must terminate.
test('#4 isProbeTriggerError walks AggregateError, tunnel 5xx, and cycles', () => {
  const aggregate = new AggregateError(
    [coded('EADDRNOTAVAIL', 'a'), coded('ECONNREFUSED', 'b')],
    '',
  )
  assert.equal(isProbeTriggerError(aggregate), true)
  assert.equal(isProbeTriggerError(coded('UND_ERR_PRX_CONN')), true)
  assert.equal(isProbeTriggerError(new Error('Proxy response (502) !== 200 when HTTP Tunneling')), true)
  assert.equal(isProbeTriggerError(new Error('Proxy response (504) !== 200 when HTTP Tunneling')), true)
  assert.equal(isProbeTriggerError(new Error('HTTP 504 Gateway Timeout')), false)
  assert.equal(isProbeTriggerError(new Error('408 Request Timeout')), false)
  assert.equal(isProbeTriggerError(new Error('HTTP 500 from origin')), false)
  const cyclic = new Error('no code')
  cyclic.cause = cyclic
  assert.equal(isProbeTriggerError(cyclic), false)
  const nested = new Error('fetch failed', { cause: aggregate })
  assert.equal(isProbeTriggerError(nested), true)
})

test('#6a candidate chain dedupes repeated URLs', async () => {
  const llm = new Scripted('llm')
  const counter = { inFlight: 0, calls: [] }
  const router = createProxyRouterDispatcher(
    [{
      match: 'api.example.com', proxy: PRIMARY, proxyCandidates: [FALLBACK, PRIMARY],
      probe: true, probeIntervalMs: 60_000,
    }],
    { systemDispatcher: new Scripted('sys'), proxyFactory: () => llm, prober: counting(counter, async () => false) },
  )
  llm.onDispatch = (_o, h) => h.onResponseError?.({}, TIMEOUT())
  const handler = { onResponseError() {} }
  router.dispatch(GET('https://api.example.com'), handler)
  await settle(counter)
  assert.deepEqual(counter.calls, [PRIMARY, FALLBACK])
  await router.close()
})

test('#6b router-level duration guard: invalid intervals fall back, no busy loop', async () => {
  for (const interval of [0, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
    const llm = new Scripted('llm')
    const counter = { inFlight: 0, calls: [] }
    const router = createProxyRouterDispatcher(
      [{ match: 'api.example.com', proxy: PRIMARY, probe: true, probeIntervalMs: interval }],
      { systemDispatcher: new Scripted('sys'), proxyFactory: () => llm, prober: counting(counter, async () => false) },
    )
    // Scripted.dispatch does not invoke the handler; trigger a transport
    // failure explicitly so the wrapped handler starts the probe.
    llm.onDispatch = (_o, h) => h.onResponseError?.({}, TIMEOUT())
    assert.doesNotThrow(() => router.dispatch(GET('https://api.example.com'), { onResponseError() {} }))
    // The probe starts in a microtask (Promise.resolve().then(...)); let it
    // enter the counting prober before settling, otherwise inFlight is 0
    // while the probe has not even begun.
    await tick()
    await settle(counter)
    await sleep(20)
    await settle(counter)
    assert.equal(counter.calls.length, 1, `probeIntervalMs=${interval} must not busy-loop`)
    await router.close()
  }
})

test('#6c dispatch after close fails without minting a proxy', async () => {
  let minted = 0
  const sys = new Scripted('sys')
  const router = createProxyRouterDispatcher(
    [{ match: 'api.example.com', proxy: PRIMARY }],
    { systemDispatcher: sys, proxyFactory: () => { minted += 1; return new Scripted('minted') } },
  )
  router.dispatch(GET('https://unmatched.example'), { onResponseError() {} })
  assert.equal(minted, 0)
  await router.close()
  let seen
  const returned = router.dispatch(GET('https://api.example.com'), {
    onResponseError(_c, error) { seen = error },
  })
  assert.equal(returned, false)
  await tick()
  assert.equal(minted, 0, 'closed router must never create a ProxyAgent')
  assert.match(seen.message, /router is closed/)
})

test('#7 unknown llmProxy entry key is rejected at startup', () => {
  assert.throws(
    () => resolveConfig({ llmProxy: [{ match: 'api.example.com', proxy: PRIMARY, probeCooldown: 1 }] }),
    /unknown key "probeCooldown"/,
  )
})

test('#8 log wording distinguishes fallback vs primary', async () => {
  const primary = new Scripted('primary')
  const fallback = new Scripted('fallback')
  const byUrl = new Map([[PRIMARY, primary], [FALLBACK, fallback]])
  const logs = []
  const counter = { inFlight: 0, calls: [] }
  let primaryHealthy = false
  let fallbackHealthy = true
  const router = createProxyRouterDispatcher(
    [{
      match: 'api.example.com', proxy: PRIMARY, proxyCandidates: [FALLBACK],
      probe: true, probeIntervalMs: 60_000, probeCooldownMs: 20,
    }],
    {
      systemDispatcher: new Scripted('sys'),
      proxyFactory: (url) => byUrl.get(url),
      prober: counting(counter, async (_u, proxyUrl) => (proxyUrl === PRIMARY ? primaryHealthy : fallbackHealthy)),
      logger: (level, message) => logs.push([level, message]),
    },
  )
  const handler = { onResponseError() {} }
  primary.onDispatch = (_o, h) => h.onResponseError?.({}, TIMEOUT())
  router.dispatch(GET('https://api.example.com'), handler)
  await settle(counter)
  assert.ok(logs.some(([, m]) => m.includes('to fallback proxy')), 'fallback wording')
  primaryHealthy = true
  fallbackHealthy = false
  fallback.onDispatch = (_o, h) => h.onResponseError?.({}, TIMEOUT())
  await sleep(50)
  router.dispatch(GET('https://api.example.com'), handler)
  await settle(counter)
  assert.ok(logs.some(([, m]) => m.includes('back to primary proxy')), 'primary wording')
  assert.equal(logs.filter(([, m]) => m.includes('to fallback proxy')).length, 1)
  assert.equal(logs.filter(([, m]) => m.includes('back to primary proxy')).length, 1)
  await router.close()
})

test('config bounds: cooldown/timeout/interval edges and non-boolean probe', () => {
  const base = { match: 'api.example.com', proxy: PRIMARY }
  for (const v of [0, -1, Number.POSITIVE_INFINITY]) {
    assert.throws(() => resolveConfig({ llmProxy: [{ ...base, probeCooldownMs: v }] }), /probeCooldownMs must be a number/)
  }
  assert.throws(() => resolveConfig({ llmProxy: [{ ...base, probeTimeoutMs: 99 }] }), /probeTimeoutMs must be a number/)
  assert.throws(() => resolveConfig({ llmProxy: [{ ...base, probeTimeoutMs: 60_001 }] }), /probeTimeoutMs must be a number/)
  assert.equal(resolveConfig({ llmProxy: [{ ...base, probeTimeoutMs: 100 }] }).llmProxy[0].probeTimeoutMs, 100)
  assert.equal(resolveConfig({ llmProxy: [{ ...base, probeTimeoutMs: 60_000 }] }).llmProxy[0].probeTimeoutMs, 60_000)
  assert.throws(() => resolveConfig({ llmProxy: [{ ...base, probeIntervalMs: 999 }] }), /probeIntervalMs must be a number/)
  assert.throws(() => resolveConfig({ llmProxy: [{ ...base, probeIntervalMs: 300_001 }] }), /probeIntervalMs must be a number/)
  assert.throws(() => resolveConfig({ llmProxy: [{ ...base, probe: 'yes' }] }), /probe must be a boolean/)
})
