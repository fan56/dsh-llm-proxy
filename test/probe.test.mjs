import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as undici from 'undici'
import { createProxyRouterDispatcher } from '../lib/router.js'
import { deriveProbeUrl, isProbeTriggerError } from '../lib/probe.js'
import { resolveConfig } from '../lib/index.js'

// Recording dispatcher whose dispatch behavior is scripted per test via
// `onDispatch`. Never performs real I/O.
class Scripted extends undici.Dispatcher {
  constructor(name, onDispatch) {
    super()
    this.name = name
    this.calls = []
    this.onDispatch = onDispatch
    this.closed = false
    this.lastHandler = undefined
  }
  dispatch(options, handler) {
    this.calls.push(options.origin instanceof URL ? options.origin.origin : String(options.origin))
    this.lastHandler = handler
    this.onDispatch?.(options, handler)
    return true
  }
  async close() {
    this.closed = true
  }
  async destroy() {
    this.closed = true
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const PRIMARY = 'http://127.0.0.1:7888'
const FALLBACK = 'http://127.0.0.1:7899'

// Prober wrapper: counts calls (keyed by the proxy URL it was asked to probe)
// and tracks in-flight probes so tests can wait for a probe run to settle
// deterministically instead of guessing microtask depths.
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

function timeoutError(code = 'UND_ERR_CONNECT_TIMEOUT') {
  const error = new Error('connect timeout')
  error.code = code
  return error
}

const GET = (origin) => ({ origin, path: '/', method: 'GET' })

test('isProbeTriggerError classifies codes, causes, and messages', () => {
  assert.equal(isProbeTriggerError(timeoutError()), true)
  assert.equal(isProbeTriggerError(Object.assign(new Error('boom'), { code: 'ECONNREFUSED' })), true)
  assert.equal(isProbeTriggerError(new Error('fetch failed', { cause: timeoutError() })), true)
  assert.equal(isProbeTriggerError(new Error('The operation was aborted due to timeout')), true)
  assert.equal(isProbeTriggerError(new Error('request timed out')), true)
  // Non-trigger errors: HTTP-level answers and programming errors.
  assert.equal(isProbeTriggerError(new Error('HTTP 500 from origin')), false)
  assert.equal(isProbeTriggerError(Object.assign(new Error('unauthorized'), { code: 'ERR_HTTP_401' })), false)
  assert.equal(isProbeTriggerError(new TypeError('Cannot read properties of undefined')), false)
  assert.equal(isProbeTriggerError(null), false)
  assert.equal(isProbeTriggerError('UND_ERR_CONNECT_TIMEOUT'), false)
  assert.equal(isProbeTriggerError(undefined), false)
})

test('deriveProbeUrl handles origins, hosts, wildcards, and ports', () => {
  assert.equal(deriveProbeUrl('https://api.example.com'), 'https://api.example.com/')
  assert.equal(deriveProbeUrl('https://api.example.com:8443/v1'), 'https://api.example.com:8443/')
  assert.equal(deriveProbeUrl('api.example.com'), 'https://api.example.com/')
  assert.equal(deriveProbeUrl('api.example.com:8443'), 'https://api.example.com:8443/')
  assert.equal(deriveProbeUrl('*.example.com'), 'https://example.com/')
  assert.equal(deriveProbeUrl('*.example.com:8443'), 'https://example.com:8443/')
  assert.equal(deriveProbeUrl('  HTTPS://API.Example.COM  '), 'https://api.example.com/')
  // Underivable patterns return undefined (config layer then rejects).
  assert.equal(deriveProbeUrl(''), undefined)
  assert.equal(deriveProbeUrl('   '), undefined)
  assert.equal(deriveProbeUrl('ftp://api.example.com'), undefined)
  assert.equal(deriveProbeUrl('https://'), undefined)
})

test('non-probed entries never wrap handlers or probe', async () => {
  const llm = new Scripted('llm', () => {})
  let probeCalls = 0
  const router = createProxyRouterDispatcher(
    [{ match: 'api.example.com', proxy: PRIMARY }],
    {
      systemDispatcher: new Scripted('sys'),
      proxyFactory: () => llm,
      prober: async () => {
        probeCalls += 1
        return true
      },
    },
  )
  const handler = {
    onResponseError(_controller, error) {
      this.seen = error
    },
  }
  router.dispatch(GET('https://api.example.com'), handler)
  // Without probing the handler must be passed through untouched: the same
  // object the caller handed in is what the proxy dispatcher receives.
  assert.equal(llm.lastHandler, handler)
  const err = timeoutError()
  llm.onDispatch = (_options, h) => h.onResponseError?.({}, err)
  router.dispatch(GET('https://api.example.com'), handler)
  assert.equal(handler.seen, err)
  await tick()
  assert.equal(probeCalls, 0)
  await router.close()
})

test('probe trigger wraps handler: this preserved, original error passed through', async () => {
  const llm = new Scripted('llm')
  const counter = { inFlight: 0, calls: [] }
  const router = createProxyRouterDispatcher(
    [{ match: 'api.example.com', proxy: PRIMARY, probe: true, probeIntervalMs: 1000, probeCooldownMs: 1000 }],
    {
      systemDispatcher: new Scripted('sys'),
      proxyFactory: () => llm,
      prober: counting(counter, async () => true),
    },
  )
  const handler = {
    onResponseStart(controller) {
      this.started = (this.started ?? 0) + 1
      assert.equal(this, handler)
    },
    onResponseError(controller, error) {
      this.lastError = error
    },
  }
  const err = timeoutError()
  llm.onDispatch = (_options, h) => {
    h.onResponseStart?.({ id: 1 }, 200, {}, 'OK')
    h.onResponseError?.({ id: 1 }, err)
  }
  router.dispatch(GET('https://api.example.com'), handler)
  await settle(counter)
  assert.equal(handler.started, 1)
  assert.equal(handler.lastError, err)
  assert.equal(counter.calls.length, 1)
  await router.close()
})

test('successful probe enters cooldown (probeCooldownMs) independent of probeIntervalMs', async () => {
  const llm = new Scripted('llm')
  const counter = { inFlight: 0, calls: [] }
  const router = createProxyRouterDispatcher(
    [{
      match: 'api.example.com',
      proxy: PRIMARY,
      probe: true,
      // If cooldown were (wrongly) driven by probeIntervalMs=1000 the second
      // trigger 50ms later would probe again; the independent 60s cooldown
      // must suppress it.
      probeIntervalMs: 1000,
      probeCooldownMs: 60_000,
    }],
    {
      systemDispatcher: new Scripted('sys'),
      proxyFactory: () => llm,
      prober: counting(counter, async () => true),
    },
  )
  llm.onDispatch = (_options, h) => h.onResponseError?.({}, timeoutError())
  const handler = { onResponseError() {} }
  router.dispatch(GET('https://api.example.com'), handler)
  await settle(counter)
  assert.equal(counter.calls.length, 1)
  await sleep(50)
  // Second timeout inside the 60s cooldown: must NOT probe again.
  router.dispatch(GET('https://api.example.com'), handler)
  await settle(counter)
  assert.equal(counter.calls.length, 1)
  await router.close()
})

test('cooldown expiry allows a fresh probe (probeCooldownMs governs, not probeIntervalMs)', async () => {
  const llm = new Scripted('llm')
  const counter = { inFlight: 0, calls: [] }
  const router = createProxyRouterDispatcher(
    // Reverse of the test above: cooldown 20ms (expired by the 50ms wait),
    // interval 60s (irrelevant while up). A second probe MUST fire.
    [{ match: 'api.example.com', proxy: PRIMARY, probe: true, probeIntervalMs: 60_000, probeCooldownMs: 20 }],
    {
      systemDispatcher: new Scripted('sys'),
      proxyFactory: () => llm,
      prober: counting(counter, async () => true),
    },
  )
  llm.onDispatch = (_options, h) => h.onResponseError?.({}, timeoutError())
  const handler = { onResponseError() {} }
  router.dispatch(GET('https://api.example.com'), handler)
  await settle(counter)
  assert.equal(counter.calls.length, 1)
  await sleep(50)
  router.dispatch(GET('https://api.example.com'), handler)
  await settle(counter)
  assert.equal(counter.calls.length, 2)
  await router.close()
})

test('single-flight: concurrent triggers spawn exactly one probe', async () => {
  const llm = new Scripted('llm')
  const counter = { inFlight: 0, calls: [] }
  let release
  const router = createProxyRouterDispatcher(
    [{ match: 'api.example.com', proxy: PRIMARY, probe: true, probeIntervalMs: 1000, probeCooldownMs: 1000 }],
    {
      systemDispatcher: new Scripted('sys'),
      proxyFactory: () => llm,
      prober: counting(counter, async () => {
        await new Promise((resolve) => {
          release = resolve
        })
        return true
      }),
    },
  )
  llm.onDispatch = (_options, h) => h.onResponseError?.({}, timeoutError())
  const handler = { onResponseError() {} }
  router.dispatch(GET('https://api.example.com'), handler)
  router.dispatch(GET('https://api.example.com'), handler)
  router.dispatch(GET('https://api.example.com'), handler)
  await tick()
  await tick()
  assert.equal(counter.calls.length, 1)
  release()
  await settle(counter)
  assert.equal(counter.calls.length, 1)
  await router.close()
})

test('failed probe marks entry down: traffic falls back to system dispatcher', async () => {
  const llm = new Scripted('llm')
  const sys = new Scripted('sys')
  const logs = []
  const counter = { inFlight: 0, calls: [] }
  const router = createProxyRouterDispatcher(
    [{ match: 'api.example.com', proxy: 'http://user:secret@127.0.0.1:7888', probe: true, probeIntervalMs: 60_000 }],
    {
      systemDispatcher: sys,
      proxyFactory: () => llm,
      prober: counting(counter, async () => false),
      logger: (level, message) => logs.push([level, message]),
    },
  )
  llm.onDispatch = (_options, h) => h.onResponseError?.({}, timeoutError())
  const handler = { onResponseError() {} }
  router.dispatch(GET('https://api.example.com'), handler)
  await settle(counter)
  // Down now: next request must go to the system dispatcher, not the proxy.
  const before = llm.calls.length
  router.dispatch(GET('https://api.example.com'), handler)
  assert.equal(llm.calls.length, before)
  assert.deepEqual(sys.calls, ['https://api.example.com'])
  // Warn logged once, credentials redacted.
  const warns = logs.filter(([level]) => level === 'warn')
  assert.equal(warns.length, 1)
  assert.ok(!warns[0][1].includes('secret'), 'log must redact proxy credentials')
  assert.ok(warns[0][1].includes('***'), 'log must show redacted proxy')
  await router.close()
})

test('down entry recovers via timed re-probe and resumes proxy routing', async () => {
  const llm = new Scripted('llm')
  const sys = new Scripted('sys')
  let healthy = false
  const counter = { inFlight: 0, calls: [] }
  const router = createProxyRouterDispatcher(
    [{ match: 'api.example.com', proxy: PRIMARY, probe: true, probeIntervalMs: 20 }],
    {
      systemDispatcher: sys,
      proxyFactory: () => llm,
      prober: counting(counter, async () => healthy),
    },
  )
  llm.onDispatch = (_options, h) => h.onResponseError?.({}, timeoutError())
  const handler = { onResponseError() {} }
  router.dispatch(GET('https://api.example.com'), handler)
  await settle(counter)
  // Confirm down: routed to system.
  router.dispatch(GET('https://api.example.com'), handler)
  assert.deepEqual(sys.calls, ['https://api.example.com'])
  // Proxy comes back; the 20ms recovery timer must re-probe (forced,
  // bypassing any cooldown) and restore proxy routing.
  healthy = true
  await sleep(80)
  await settle(counter)
  const beforeSys = sys.calls.length
  const beforeLlm = llm.calls.length
  router.dispatch(GET('https://api.example.com'), handler)
  assert.equal(sys.calls.length, beforeSys)
  assert.equal(llm.calls.length, beforeLlm + 1)
  await router.close()
})

test('candidate chain: first healthy candidate takes over live routing', async () => {
  const primary = new Scripted('primary')
  const fallbackProxy = new Scripted('fallback')
  const byUrl = new Map([
    [PRIMARY, primary],
    [FALLBACK, fallbackProxy],
  ])
  const counter = { inFlight: 0, calls: [] }
  const router = createProxyRouterDispatcher(
    [{
      match: 'api.example.com',
      proxy: PRIMARY,
      proxyCandidates: [FALLBACK],
      probe: true,
      probeIntervalMs: 1000,
      probeCooldownMs: 1000,
    }],
    {
      systemDispatcher: new Scripted('sys'),
      proxyFactory: (url) => byUrl.get(url),
      // Verdict keyed by the proxy URL the prober was asked to probe:
      // primary dead, fallback alive.
      prober: counting(counter, async (_url, proxyUrl) => proxyUrl === FALLBACK),
    },
  )
  primary.onDispatch = (_options, h) => h.onResponseError?.({}, timeoutError())
  const handler = { onResponseError() {} }
  router.dispatch(GET('https://api.example.com'), handler)
  await settle(counter)
  assert.deepEqual(counter.calls, [PRIMARY, FALLBACK])
  // Live routing now goes through the fallback proxy dispatcher.
  router.dispatch(GET('https://api.example.com'), handler)
  assert.equal(fallbackProxy.calls.length, 1)
  assert.equal(primary.calls.length, 1)
  await router.close()
})

test('candidate chain: recovered primary wins back on next probe', async () => {
  const primary = new Scripted('primary')
  const fallbackProxy = new Scripted('fallback')
  const byUrl = new Map([
    [PRIMARY, primary],
    [FALLBACK, fallbackProxy],
  ])
  const counter = { inFlight: 0, calls: [] }
  let primaryHealthy = false
  let fallbackHealthy = true
  const router = createProxyRouterDispatcher(
    [{
      match: 'api.example.com',
      proxy: PRIMARY,
      proxyCandidates: [FALLBACK],
      probe: true,
      probeIntervalMs: 60_000,
      probeCooldownMs: 20,
    }],
    {
      systemDispatcher: new Scripted('sys'),
      proxyFactory: (url) => byUrl.get(url),
      prober: counting(counter, async (_url, proxyUrl) =>
        proxyUrl === PRIMARY ? primaryHealthy : fallbackHealthy),
    },
  )
  primary.onDispatch = (_options, h) => h.onResponseError?.({}, timeoutError())
  const handler = { onResponseError() {} }
  // Primary dead, fallback healthy: fallback takes over.
  router.dispatch(GET('https://api.example.com'), handler)
  await settle(counter)
  assert.deepEqual(counter.calls, [PRIMARY, FALLBACK])
  router.dispatch(GET('https://api.example.com'), handler)
  assert.equal(fallbackProxy.calls.length, 1)
  // Primary recovers, fallback dies; after cooldown expires the next probe
  // walk starts at the chain head again, so the primary wins back.
  primaryHealthy = true
  fallbackHealthy = false
  fallbackProxy.onDispatch = (_options, h) => h.onResponseError?.({}, timeoutError())
  await sleep(50)
  router.dispatch(GET('https://api.example.com'), handler)
  await settle(counter)
  assert.deepEqual(counter.calls, [PRIMARY, FALLBACK, PRIMARY])
  router.dispatch(GET('https://api.example.com'), handler)
  assert.equal(primary.calls.length, 2)
  assert.equal(fallbackProxy.calls.length, 2)
  await router.close()
})

test('whole candidate chain dead marks entry down', async () => {
  const primary = new Scripted('primary')
  const fallbackProxy = new Scripted('fallback')
  const sys = new Scripted('sys')
  const byUrl = new Map([
    [PRIMARY, primary],
    [FALLBACK, fallbackProxy],
  ])
  const counter = { inFlight: 0, calls: [] }
  const router = createProxyRouterDispatcher(
    [{
      match: 'api.example.com',
      proxy: PRIMARY,
      proxyCandidates: [FALLBACK],
      probe: true,
      probeIntervalMs: 60_000,
    }],
    {
      systemDispatcher: sys,
      proxyFactory: (url) => byUrl.get(url),
      prober: counting(counter, async () => false),
    },
  )
  primary.onDispatch = (_options, h) => h.onResponseError?.({}, timeoutError())
  const handler = { onResponseError() {} }
  router.dispatch(GET('https://api.example.com'), handler)
  await settle(counter)
  router.dispatch(GET('https://api.example.com'), handler)
  assert.deepEqual(sys.calls, ['https://api.example.com'])
  await router.close()
})

test('per-candidate deadline: hanging first candidate does not starve the chain', async () => {
  const primary = new Scripted('primary')
  const fallbackProxy = new Scripted('fallback')
  const byUrl = new Map([
    [PRIMARY, primary],
    [FALLBACK, fallbackProxy],
  ])
  const counter = { inFlight: 0, calls: [] }
  const router = createProxyRouterDispatcher(
    [{
      match: 'api.example.com',
      proxy: PRIMARY,
      proxyCandidates: [FALLBACK],
      probe: true,
      // Tiny per-candidate budget: the primary probe hangs until its own
      // deadline aborts it; with a shared run-level budget the fallback
      // would never be reached (its signal already aborted).
      probeTimeoutMs: 30,
      probeIntervalMs: 60_000,
    }],
    {
      systemDispatcher: new Scripted('sys'),
      proxyFactory: (url) => byUrl.get(url),
      prober: counting(counter, (_url, proxyUrl, signal) => {
        if (proxyUrl === PRIMARY) {
          return new Promise((resolve) => {
            signal.addEventListener('abort', () => resolve(false), { once: true })
          })
        }
        return Promise.resolve(true)
      }),
    },
  )
  primary.onDispatch = (_options, h) => h.onResponseError?.({}, timeoutError())
  const handler = { onResponseError() {} }
  router.dispatch(GET('https://api.example.com'), handler)
  await sleep(120)
  await settle(counter)
  assert.deepEqual(counter.calls, [PRIMARY, FALLBACK])
  // The fallback candidate won and now carries live routing.
  router.dispatch(GET('https://api.example.com'), handler)
  assert.equal(fallbackProxy.calls.length, 1)
  await router.close()
})

test('close() stops recovery timers and aborts in-flight probes', async () => {
  const llm = new Scripted('llm')
  let aborted = false
  const router = createProxyRouterDispatcher(
    [{ match: 'api.example.com', proxy: PRIMARY, probe: true, probeIntervalMs: 20 }],
    {
      systemDispatcher: new Scripted('sys'),
      proxyFactory: () => llm,
      // A genuinely in-flight probe: it never settles unless its signal is
      // aborted, so close() MUST abort it for this test to finish.
      prober: (_url, _proxyUrl, signal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            aborted = true
            resolve(false)
          }, { once: true })
        }),
    },
  )
  llm.onDispatch = (_options, h) => h.onResponseError?.({}, timeoutError())
  const handler = { onResponseError() {} }
  router.dispatch(GET('https://api.example.com'), handler)
  await tick()
  // Probe is in flight right now; closing must abort it.
  await router.close()
  assert.equal(aborted, true)
})

test('config validation: probeCooldownMs, proxyCandidates, probeUrl credentials', () => {
  const base = { match: 'api.example.com', proxy: PRIMARY }
  assert.throws(
    () => resolveConfig({ llmProxy: [{ ...base, probeCooldownMs: 999 }] }),
    /probeCooldownMs must be a number between 1000 and 300000/,
  )
  assert.throws(
    () => resolveConfig({ llmProxy: [{ ...base, probeCooldownMs: 300_001 }] }),
    /probeCooldownMs/,
  )
  assert.throws(
    () => resolveConfig({ llmProxy: [{ ...base, probeCooldownMs: Number.NaN }] }),
    /probeCooldownMs/,
  )
  const ok = resolveConfig({ llmProxy: [{ ...base, probeCooldownMs: 1000, proxyCandidates: [' http://127.0.0.1:7899 '] }] })
  assert.equal(ok.llmProxy[0].probeCooldownMs, 1000)
  assert.deepEqual([...ok.llmProxy[0].proxyCandidates], [FALLBACK])
  assert.throws(
    () => resolveConfig({ llmProxy: [{ ...base, proxyCandidates: FALLBACK }] }),
    /proxyCandidates must be an array/,
  )
  assert.throws(
    () => resolveConfig({ llmProxy: [{ ...base, proxyCandidates: [''] }] }),
    /proxyCandidates\[0\] must be a non-empty string/,
  )
  assert.throws(
    () => resolveConfig({ llmProxy: [{ ...base, proxyCandidates: ['socks5://127.0.0.1:1080'] }] }),
    /proxyCandidates\[0\].*SOCKS is not supported/,
  )
  assert.throws(
    () => resolveConfig({ llmProxy: [{ ...base, proxyCandidates: ['not-a-url'] }] }),
    /proxyCandidates\[0\] is not a valid URL/,
  )
  assert.throws(
    () => resolveConfig({ llmProxy: [{ ...base, probeUrl: 'https://user:pass@api.example.com/' }] }),
    /probeUrl must not contain credentials/,
  )
  assert.throws(
    () => resolveConfig({ llmProxy: [{ ...base, probeUrl: 'ftp://api.example.com/' }] }),
    /probeUrl must use http:\/\/ or https:\/\//,
  )
  // probe:true with underivable match requires explicit probeUrl.
  assert.throws(
    () => resolveConfig({ llmProxy: [{ match: 'ftp://api.example.com', proxy: PRIMARY, probe: true }] }),
    /no probe URL can be derived/,
  )
  const withUrl = resolveConfig({
    llmProxy: [{ match: 'ftp://api.example.com', proxy: PRIMARY, probe: true, probeUrl: 'https://api.example.com/' }],
  })
  assert.equal(withUrl.llmProxy[0].probeUrl, 'https://api.example.com/')
})
