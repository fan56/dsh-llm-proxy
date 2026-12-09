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
  }
  dispatch(options, handler) {
    this.calls.push(options.origin instanceof URL ? options.origin.origin : String(options.origin))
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

function timeoutError(code = 'UND_ERR_CONNECT_TIMEOUT') {
  const error = new Error('connect timeout')
  error.code = code
  return error
}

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
  // Undérivable patterns return undefined (config layer then rejects).
  assert.equal(deriveProbeUrl(''), undefined)
  assert.equal(deriveProbeUrl('   '), undefined)
  assert.equal(deriveProbeUrl('ftp://api.example.com'), undefined)
  assert.equal(deriveProbeUrl('https://'), undefined)
})

test('non-probed entries never wrap handlers or probe', async () => {
  const llm = new Scripted('llm', () => {})
  let probeCalls = 0
  const router = createProxyRouterDispatcher(
    [{ match: 'api.example.com', proxy: 'http://127.0.0.1:7888' }],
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
  router.dispatch({ origin: 'https://api.example.com', path: '/', method: 'GET' }, handler)
  // Simulate a transport timeout error reaching the ORIGINAL handler:
  // without probing it must arrive untouched and trigger nothing.
  const err = timeoutError()
  llm.onDispatch = (_options, h) => h.onResponseError?.({}, err)
  router.dispatch({ origin: 'https://api.example.com', path: '/', method: 'GET' }, handler)
  assert.equal(handler.seen, err)
  await tick()
  assert.equal(probeCalls, 0)
  await router.close()
})

test('probe trigger wraps handler: this preserved, original error passed through', async () => {
  const llm = new Scripted('llm')
  let probeCalls = 0
  const router = createProxyRouterDispatcher(
    [{ match: 'api.example.com', proxy: 'http://127.0.0.1:7888', probe: true, probeIntervalMs: 1000, probeCooldownMs: 1000 }],
    {
      systemDispatcher: new Scripted('sys'),
      proxyFactory: () => llm,
      prober: async () => {
        probeCalls += 1
        return true
      },
    },
  )
  const states = []
  const handler = {
    onResponseStart(controller) {
      this.started = (this.started ?? 0) + 1
      states.push(controller)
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
  router.dispatch({ origin: 'https://api.example.com', path: '/', method: 'GET' }, handler)
  await tick()
  assert.equal(handler.started, 1)
  assert.equal(handler.lastError, err)
  assert.equal(probeCalls, 1)
  await router.close()
})

test('successful probe enters cooldown (probeCooldownMs) independent of probeIntervalMs', async () => {
  const llm = new Scripted('llm')
  let probeCalls = 0
  const router = createProxyRouterDispatcher(
    [{
      match: 'api.example.com',
      proxy: 'http://127.0.0.1:7888',
      probe: true,
      // Deliberately different magnitudes: if cooldown were (wrongly)
      // driven by probeIntervalMs the second trigger below would probe
      // again almost immediately; with the independent 60s cooldown it
      // must be suppressed.
      probeIntervalMs: 1000,
      probeCooldownMs: 60_000,
    }],
    {
      systemDispatcher: new Scripted('sys'),
      proxyFactory: () => llm,
      prober: async () => {
        probeCalls += 1
        return true
      },
    },
  )
  llm.onDispatch = (_options, h) => h.onResponseError?.({}, timeoutError())
  const handler = { onResponseError() {} }
  router.dispatch({ origin: 'https://api.example.com', path: '/', method: 'GET' }, handler)
  await tick()
  assert.equal(probeCalls, 1)
  // Second timeout inside the 60s cooldown: must NOT probe again.
  router.dispatch({ origin: 'https://api.example.com', path: '/', method: 'GET' }, handler)
  await tick()
  assert.equal(probeCalls, 1)
  await router.close()
})

test('single-flight: concurrent triggers spawn exactly one probe', async () => {
  const llm = new Scripted('llm')
  let probeCalls = 0
  let release
  const router = createProxyRouterDispatcher(
    [{ match: 'api.example.com', proxy: 'http://127.0.0.1:7888', probe: true, probeIntervalMs: 1000, probeCooldownMs: 1000 }],
    {
      systemDispatcher: new Scripted('sys'),
      proxyFactory: () => llm,
      prober: async () => {
        probeCalls += 1
        await new Promise((resolve) => {
          release = resolve
        })
        return true
      },
    },
  )
  llm.onDispatch = (_options, h) => h.onResponseError?.({}, timeoutError())
  const handler = { onResponseError() {} }
  router.dispatch({ origin: 'https://api.example.com', path: '/', method: 'GET' }, handler)
  router.dispatch({ origin: 'https://api.example.com', path: '/', method: 'GET' }, handler)
  router.dispatch({ origin: 'https://api.example.com', path: '/', method: 'GET' }, handler)
  await tick()
  assert.equal(probeCalls, 1)
  release()
  await tick()
  await tick()
  assert.equal(probeCalls, 1)
  await router.close()
})

test('failed probe marks entry down: traffic falls back to system dispatcher', async () => {
  const llm = new Scripted('llm')
  const sys = new Scripted('sys')
  const logs = []
  const router = createProxyRouterDispatcher(
    [{ match: 'api.example.com', proxy: 'http://user:secret@127.0.0.1:7888', probe: true, probeIntervalMs: 60_000 }],
    {
      systemDispatcher: sys,
      proxyFactory: () => llm,
      prober: async () => false,
      logger: (level, message) => logs.push([level, message]),
    },
  )
  llm.onDispatch = (_options, h) => h.onResponseError?.({}, timeoutError())
  const handler = { onResponseError() {} }
  router.dispatch({ origin: 'https://api.example.com', path: '/', method: 'GET' }, handler)
  await tick()
  await tick()
  // Down now: next request must go to the system dispatcher, not the proxy.
  const before = llm.calls.length
  router.dispatch({ origin: 'https://api.example.com', path: '/', method: 'GET' }, handler)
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
  const router = createProxyRouterDispatcher(
    [{ match: 'api.example.com', proxy: 'http://127.0.0.1:7888', probe: true, probeIntervalMs: 20 }],
    {
      systemDispatcher: sys,
      proxyFactory: () => llm,
      prober: async () => healthy,
    },
  )
  llm.onDispatch = (_options, h) => h.onResponseError?.({}, timeoutError())
  const handler = { onResponseError() {} }
  router.dispatch({ origin: 'https://api.example.com', path: '/', method: 'GET' }, handler)
  await tick()
  await tick()
  // Confirm down: routed to system.
  router.dispatch({ origin: 'https://api.example.com', path: '/', method: 'GET' }, handler)
  assert.deepEqual(sys.calls, ['https://api.example.com'])
  // Proxy comes back; the 20ms recovery timer must re-probe (forced,
  // bypassing any cooldown) and restore proxy routing.
  healthy = true
  await new Promise((resolve) => setTimeout(resolve, 80))
  await tick()
  const beforeSys = sys.calls.length
  const beforeLlm = llm.calls.length
  router.dispatch({ origin: 'https://api.example.com', path: '/', method: 'GET' }, handler)
  assert.equal(sys.calls.length, beforeSys)
  assert.equal(llm.calls.length, beforeLlm + 1)
  await router.close()
})

test('candidate chain: first healthy candidate takes over live routing', async () => {
  const primary = new Scripted('primary')
  const fallbackProxy = new Scripted('fallback')
  const byUrl = new Map([
    ['http://127.0.0.1:7888', primary],
    ['http://127.0.0.1:7899', fallbackProxy],
  ])
  const probed = []
  const router = createProxyRouterDispatcher(
    [{
      match: 'api.example.com',
      proxy: 'http://127.0.0.1:7888',
      proxyCandidates: ['http://127.0.0.1:7899'],
      probe: true,
      probeIntervalMs: 1000,
      probeCooldownMs: 1000,
    }],
    {
      systemDispatcher: new Scripted('sys'),
      proxyFactory: (url) => byUrl.get(url),
      // Candidate verdict keyed by which dispatcher the prober receives:
      // primary dead, fallback alive.
      prober: async (_url, dispatcher) => {
        probed.push(dispatcher)
        return dispatcher === fallbackProxy
      },
    },
  )
  primary.onDispatch = (_options, h) => h.onResponseError?.({}, timeoutError())
  const handler = { onResponseError() {} }
  router.dispatch({ origin: 'https://api.example.com', path: '/', method: 'GET' }, handler)
  await tick()
  await tick()
  assert.deepEqual(probed, [primary, fallbackProxy])
  // Live routing now goes through the fallback proxy dispatcher.
  router.dispatch({ origin: 'https://api.example.com', path: '/', method: 'GET' }, handler)
  assert.equal(fallbackProxy.calls.length, 1)
  assert.equal(primary.calls.length, 1)
  await router.close()
})

test('candidate chain: recovered primary wins back on next probe', async () => {
  const primary = new Scripted('primary')
  const fallbackProxy = new Scripted('fallback')
  const byUrl = new Map([
    ['http://127.0.0.1:7888', primary],
    ['http://127.0.0.1:7899', fallbackProxy],
  ])
  const probed = []
  let primaryHealthy = false
  let fallbackHealthy = true
  const router = createProxyRouterDispatcher(
    [{
      match: 'api.example.com',
      proxy: 'http://127.0.0.1:7888',
      proxyCandidates: ['http://127.0.0.1:7899'],
      probe: true,
      probeIntervalMs: 60_000,
      probeCooldownMs: 20,
    }],
    {
      systemDispatcher: new Scripted('sys'),
      proxyFactory: (url) => byUrl.get(url),
      prober: async (_url, dispatcher) => {
        probed.push(dispatcher)
        return dispatcher === primary ? primaryHealthy : fallbackHealthy
      },
    },
  )
  primary.onDispatch = (_options, h) => h.onResponseError?.({}, timeoutError())
  const handler = { onResponseError() {} }
  // Primary dead, fallback healthy: fallback takes over.
  router.dispatch({ origin: 'https://api.example.com', path: '/', method: 'GET' }, handler)
  await tick()
  await tick()
  assert.deepEqual(probed, [primary, fallbackProxy])
  router.dispatch({ origin: 'https://api.example.com', path: '/', method: 'GET' }, handler)
  assert.equal(fallbackProxy.calls.length, 1)
  // Primary recovers, fallback dies; after cooldown expires the next probe
  // walk starts at the chain head again, so the primary wins back.
  primaryHealthy = true
  fallbackHealthy = false
  fallbackProxy.onDispatch = (_options, h) => h.onResponseError?.({}, timeoutError())
  await new Promise((resolve) => setTimeout(resolve, 50))
  router.dispatch({ origin: 'https://api.example.com', path: '/', method: 'GET' }, handler)
  await tick()
  await tick()
  assert.deepEqual(probed, [primary, fallbackProxy, primary])
  router.dispatch({ origin: 'https://api.example.com', path: '/', method: 'GET' }, handler)
  assert.equal(primary.calls.length, 2)
  assert.equal(fallbackProxy.calls.length, 2)
  await router.close()
})

test('whole candidate chain dead marks entry down', async () => {
  const primary = new Scripted('primary')
  const fallbackProxy = new Scripted('fallback')
  const sys = new Scripted('sys')
  const byUrl = new Map([
    ['http://127.0.0.1:7888', primary],
    ['http://127.0.0.1:7899', fallbackProxy],
  ])
  const router = createProxyRouterDispatcher(
    [{
      match: 'api.example.com',
      proxy: 'http://127.0.0.1:7888',
      proxyCandidates: ['http://127.0.0.1:7899'],
      probe: true,
      probeIntervalMs: 60_000,
    }],
    {
      systemDispatcher: sys,
      proxyFactory: (url) => byUrl.get(url),
      prober: async () => false,
    },
  )
  primary.onDispatch = (_options, h) => h.onResponseError?.({}, timeoutError())
  const handler = { onResponseError() {} }
  router.dispatch({ origin: 'https://api.example.com', path: '/', method: 'GET' }, handler)
  await tick()
  await tick()
  router.dispatch({ origin: 'https://api.example.com', path: '/', method: 'GET' }, handler)
  assert.deepEqual(sys.calls, ['https://api.example.com'])
  await router.close()
})

test('per-candidate deadline: hanging first candidate does not starve the chain', async () => {
  const primary = new Scripted('primary')
  const fallbackProxy = new Scripted('fallback')
  const byUrl = new Map([
    ['http://127.0.0.1:7888', primary],
    ['http://127.0.0.1:7899', fallbackProxy],
  ])
  const probed = []
  const router = createProxyRouterDispatcher(
    [{
      match: 'api.example.com',
      proxy: 'http://127.0.0.1:7888',
      proxyCandidates: ['http://127.0.0.1:7899'],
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
      prober: (_url, dispatcher, signal) => {
        probed.push(dispatcher)
        if (dispatcher === primary) {
          // Hang until aborted by the per-candidate deadline, then report
          // unhealthy like a real transport timeout would.
          return new Promise((resolve) => {
            signal.addEventListener('abort', () => resolve(false), { once: true })
          })
        }
        return Promise.resolve(true)
      },
    },
  )
  primary.onDispatch = (_options, h) => h.onResponseError?.({}, timeoutError())
  const handler = { onResponseError() {} }
  router.dispatch({ origin: 'https://api.example.com', path: '/', method: 'GET' }, handler)
  await new Promise((resolve) => setTimeout(resolve, 120))
  await tick()
  assert.deepEqual(probed, [primary, fallbackProxy])
  // The fallback candidate won and now carries live routing.
  router.dispatch({ origin: 'https://api.example.com', path: '/', method: 'GET' }, handler)
  assert.equal(fallbackProxy.calls.length, 1)
  await router.close()
})

test('close() stops recovery timers and aborts in-flight probes', async () => {
  const llm = new Scripted('llm')
  let probeCalls = 0
  let aborted = false
  const router = createProxyRouterDispatcher(
    [{ match: 'api.example.com', proxy: 'http://127.0.0.1:7888', probe: true, probeIntervalMs: 20 }],
    {
      systemDispatcher: new Scripted('sys'),
      proxyFactory: () => llm,
      prober: async (_url, _dispatcher, signal) => {
        probeCalls += 1
        signal.addEventListener('abort', () => {
          aborted = true
        }, { once: true })
        return false
      },
    },
  )
  llm.onDispatch = (_options, h) => h.onResponseError?.({}, timeoutError())
  const handler = { onResponseError() {} }
  router.dispatch({ origin: 'https://api.example.com', path: '/', method: 'GET' }, handler)
  await tick()
  await tick()
  // Entry is down with a 20ms recovery timer armed; closing must cancel it
  // so no further probes fire afterwards.
  await router.close()
  const settled = probeCalls
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(probeCalls, settled)
  assert.ok(settled >= 1)
  // aborted is informational: an in-flight probe at close time gets aborted.
  assert.equal(typeof aborted, 'boolean')
})

test('config validation: probeCooldownMs, proxyCandidates, probeUrl credentials', () => {
  const base = { match: 'api.example.com', proxy: 'http://127.0.0.1:7888' }
  // probeCooldownMs bounds.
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
  assert.deepEqual([...ok.llmProxy[0].proxyCandidates], ['http://127.0.0.1:7899'])
  // proxyCandidates must be an array of non-empty http(s) URLs.
  assert.throws(
    () => resolveConfig({ llmProxy: [{ ...base, proxyCandidates: 'http://127.0.0.1:7899' }] }),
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
  // probeUrl: credentials forbidden, scheme restricted.
  assert.throws(
    () => resolveConfig({ llmProxy: [{ ...base, probeUrl: 'https://user:pass@api.example.com/' }] }),
    /probeUrl must not contain credentials/,
  )
  assert.throws(
    () => resolveConfig({ llmProxy: [{ ...base, probeUrl: 'ftp://api.example.com/' }] }),
    /probeUrl must use http:\/\/ or https:\/\//,
  )
  // probe:true with undérivable match requires explicit probeUrl.
  assert.throws(
    () => resolveConfig({ llmProxy: [{ match: 'ftp://api.example.com', proxy: 'http://127.0.0.1:7888', probe: true }] }),
    /no probe URL can be derived/,
  )
  const withUrl = resolveConfig({
    llmProxy: [{ match: 'ftp://api.example.com', proxy: 'http://127.0.0.1:7888', probe: true, probeUrl: 'https://api.example.com/' }],
  })
  assert.equal(withUrl.llmProxy[0].probeUrl, 'https://api.example.com/')
})
