/**
 * The routing dispatcher: forwards every request to the first llmProxy entry
 * whose match pattern hits the request origin, or to a shared fallback
 * (system) dispatcher otherwise. Priority is decided here; the fallback
 * itself — an EnvHttpProxyAgent for env semantics, or a direct Agent — is
 * supplied by the caller.
 *
 * Entries may opt into hot probing (`probe: true`): a timeout/connect-class
 * failure on a request through the entry's proxy triggers exactly one probe
 * (a HEAD through that same proxy to the entry's probe URL — its provider
 * base URL by default). Probe failure marks the entry down and its traffic
 * falls back to the system dispatcher until a slower recovery re-probe
 * succeeds; probe success leaves routing untouched and starts a cooldown
 * so a flapping origin cannot spawn a probe per request.
 */

import { EventEmitter } from 'node:events'
import * as undici from 'undici'
import { matchOrigin } from './match.ts'
import {
  DEFAULT_PROBE_COOLDOWN_MS,
  DEFAULT_PROBE_INTERVAL_MS,
  DEFAULT_PROBE_TIMEOUT_MS,
  deriveProbeUrl,
  isProbeTriggerError,
  probeViaProxy,
  redactProxyUrl,
  type Prober,
} from './probe.ts'

export { isProbeTriggerError, deriveProbeUrl, probeViaProxy, type Prober } from './probe.ts'
export { DEFAULT_PROBE_COOLDOWN_MS } from './probe.ts'

/** One configured routing entry: origin pattern plus its proxy URL. */
export interface LlmProxyEntry {
  readonly match: string
  readonly proxy: string
  /**
   * Opt-in hot probing (default off): capture timeout/connect failures on
   * requests through this entry's proxy and run a one-shot probe through
   * the same proxy; while the probe verdict is "down", this entry's
   * traffic uses the system fallback instead.
   */
  readonly probe?: boolean
  /**
   * URL probed through this entry's proxy to judge its health. Defaults to
   * the URL derived from `match` (full origin, or `https://host/`).
   * Required when no URL can be derived from `match`.
   */
  readonly probeUrl?: string
  /**
   * Per-candidate probe deadline in ms (default 5000): every candidate in
   * the chain gets its own full budget, so a hanging first candidate
   * cannot starve later candidates.
   */
  readonly probeTimeoutMs?: number
  /**
   * Recovery re-probe interval in ms while the entry is down (default
   * 30000). Only paces re-probes in the down state; unrelated to the
   * post-success cooldown ({@link probeCooldownMs}).
   */
  readonly probeIntervalMs?: number
  /**
   * Cooldown in ms after a successful probe (default 30000): timeout
   * triggers during the window are coalesced away instead of spawning a
   * fresh probe per request. Independent of {@link probeIntervalMs}.
   */
  readonly probeCooldownMs?: number
  /**
   * Additional proxy URLs tried in order after {@link proxy} fails its
   * probe. The first healthy candidate becomes the entry's live proxy for
   * subsequent requests (entry state only, config is never rewritten);
   * exhausting the whole chain marks the entry down.
   */
  readonly proxyCandidates?: readonly string[]
}

/**
 * Route decision for an origin: either the first matching llmProxy entry, or
 * the shared system fallback.
 */
export type RouteDecision =
  | { readonly kind: 'llm'; readonly index: number; readonly proxyUrl: string }
  | { readonly kind: 'system' }

const ignoreUndiciDispatcherError = (_error: unknown): void => {}

// Undici can emit an internal Client "error" while terminating a mid-stream
// fetch body. The body stream still rejects through reader.read(); this
// listener only prevents EventEmitter's unhandled "error" special case from
// crashing the host process. Applied to every dispatcher this plugin creates.
export function withUndiciErrorListener<T extends undici.Dispatcher>(dispatcher: T): T {
  if (dispatcher instanceof EventEmitter) {
    EventEmitter.prototype.on.call(dispatcher, 'error', ignoreUndiciDispatcherError)
  }
  return dispatcher
}

/**
 * Which route an origin takes under the given entry list.
 * @param entries - ordered llmProxy list; first hit wins.
 * @param origin - request origin string.
 */
export function resolveRoute(
  entries: readonly LlmProxyEntry[],
  origin: string,
): RouteDecision {
  const index = entries.findIndex((entry) => matchOrigin(entry.match, origin))
  if (index === -1) return { kind: 'system' }
  return { kind: 'llm', index, proxyUrl: entries[index].proxy }
}

function originToString(origin: unknown): string {
  if (origin instanceof URL) return origin.origin
  if (typeof origin === 'string') return origin
  return ''
}

/**
 * Wrap a dispatch handler so `onResponseError` first reports the error to
 * `onError` (the probe trigger) and then delegates untouched. Every other
 * callback delegates with the ORIGINAL handler as `this`, preserving any
 * state the handler keeps on itself.
 */
function wrapHandlerForProbe(
  handler: undici.Dispatcher.DispatchHandler,
  onError: (error: unknown) => void,
): undici.Dispatcher.DispatchHandler {
  return {
    onRequestStart: (controller, context) => handler.onRequestStart?.call(handler, controller, context),
    onRequestUpgrade: (controller, statusCode, headers, socket) =>
      handler.onRequestUpgrade?.call(handler, controller, statusCode, headers, socket),
    onResponseStart: (controller, statusCode, headers, statusMessage) =>
      handler.onResponseStart?.call(handler, controller, statusCode, headers, statusMessage),
    onResponseData: (controller, chunk) => handler.onResponseData?.call(handler, controller, chunk),
    onResponseEnd: (controller, trailers) => handler.onResponseEnd?.call(handler, controller, trailers),
    onResponseError: (controller, error) => {
      onError(error)
      handler.onResponseError?.call(handler, controller, error)
    },
    onResponseStarted: () => handler.onResponseStarted?.call(handler),
    onBodySent: (chunk) => handler.onBodySent?.call(handler, chunk),
    onRequestSent: () => handler.onRequestSent?.call(handler),
  }
}

/** Injectable seams for tests and custom construction. */
export interface RouterDeps {
  /** Fallback for requests no llmProxy entry matches. Defaults to a direct Agent. */
  systemDispatcher?: undici.Dispatcher
  /** Creates the per-proxy dispatcher; defaults to ProxyAgent. Overridable in tests. */
  proxyFactory?: (proxyUrl: string) => undici.Dispatcher
  /** Probe implementation; defaults to a HEAD through the entry proxy. */
  prober?: Prober
  /** Receives probe verdict log lines (proxy URLs already redacted). */
  logger?: (level: 'info' | 'warn', message: string) => void
}

/** Mutable per-entry probe state; created lazily on first probed request. */
interface EntryHealth {
  down: boolean
  probing: boolean
  cooldownUntil: number
  timer: ReturnType<typeof setTimeout> | undefined
  abort: AbortController | undefined
  /**
   * Proxy URL this entry currently routes through. Starts at the configured
   * `proxy`; a probe that finds a later candidate healthy switches it
   * (candidates are tried in chain order on every probe run, so a recovered
   * primary wins back on the next probe).
   */
  liveProxyUrl: string
}

class ProxyRouterDispatcher extends undici.Dispatcher {
  readonly #entries: readonly LlmProxyEntry[]
  readonly #systemDispatcher: undici.Dispatcher
  readonly #proxyFactory: (proxyUrl: string) => undici.Dispatcher
  readonly #prober: Prober
  readonly #logger: RouterDeps['logger']
  readonly #proxies = new Map<string, undici.Dispatcher>()
  readonly #probeUrls: ReadonlyArray<string | undefined>
  readonly #health = new Map<number, EntryHealth>()
  #closed = false

  constructor(entries: readonly LlmProxyEntry[], deps: RouterDeps) {
    super()
    this.#entries = entries
    this.#systemDispatcher = deps.systemDispatcher ?? withUndiciErrorListener(new undici.Agent())
    this.#proxyFactory = deps.proxyFactory ?? ((proxyUrl) =>
      withUndiciErrorListener(new undici.ProxyAgent(proxyUrl)))
    this.#prober = deps.prober ?? probeViaProxy
    this.#logger = deps.logger
    this.#probeUrls = entries.map((entry, index) => {
      if (!entry.probe) return undefined
      const probeUrl = entry.probeUrl ?? deriveProbeUrl(entry.match)
      if (probeUrl === undefined) {
        throw new Error(
          `dsh-llm-proxy: llmProxy[${index}] enables probing but no probe URL can be `
          + `derived from match "${entry.match}"; set probeUrl explicitly`,
        )
      }
      return probeUrl
    })
  }

  dispatch(options: undici.Dispatcher.DispatchOptions, handler: undici.Dispatcher.DispatchHandler): boolean {
    const decision = resolveRoute(this.#entries, originToString(options.origin))
    if (decision.kind === 'system') return this.#systemDispatcher.dispatch(options, handler)
    const entry = this.#entries[decision.index]
    if (!entry.probe) return this.#proxyFor(decision.proxyUrl).dispatch(options, handler)
    const health = this.#healthFor(decision.index)
    // Down entries fall back to the system dispatcher (env proxy semantics,
    // or direct when systemMode is 'off') until a recovery re-probe passes.
    if (health.down) return this.#systemDispatcher.dispatch(options, handler)
    const wrapped = wrapHandlerForProbe(handler, (error) => {
      // The failing request itself is left to fail normally (the caller's
      // retry layer owns it); the probe only steers SUBSEQUENT requests.
      if (isProbeTriggerError(error)) this.#triggerProbe(decision.index, false)
    })
    return this.#proxyFor(health.liveProxyUrl).dispatch(options, wrapped)
  }

  #proxyFor(proxyUrl: string): undici.Dispatcher {
    let proxy = this.#proxies.get(proxyUrl)
    if (!proxy) {
      proxy = this.#proxyFactory(proxyUrl)
      this.#proxies.set(proxyUrl, proxy)
    }
    return proxy
  }

  #healthFor(index: number): EntryHealth {
    let health = this.#health.get(index)
    if (!health) {
      health = {
        down: false,
        probing: false,
        cooldownUntil: 0,
        timer: undefined,
        abort: undefined,
        liveProxyUrl: this.#entries[index].proxy,
      }
      this.#health.set(index, health)
    }
    return health
  }

  /**
   * Start the single in-flight probe for an entry. No-ops while a probe is
   * already running, while closed, and (unless forced as a recovery
   * re-probe) during the cooldown after a successful probe.
   */
  #triggerProbe(index: number, force: boolean): void {
    if (this.#closed) return
    const entry = this.#entries[index]
    const probeUrl = this.#probeUrls[index]
    if (!entry.probe || probeUrl === undefined) return
    const health = this.#healthFor(index)
    if (health.probing) return
    if (!force && Date.now() < health.cooldownUntil) return
    const timeoutMs = entry.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
    // The run-level controller is only the close() kill-switch: it aborts
    // the whole probe run on router teardown. Each candidate gets its OWN
    // deadline derived from it (per-candidate budget), so one hanging
    // candidate cannot starve the rest of the chain.
    const controller = new AbortController()
    health.probing = true
    health.abort = controller
    void this.#runProbe(index, probeUrl, controller, timeoutMs)
  }

  async #runProbe(
    index: number,
    probeUrl: string,
    runController: AbortController,
    timeoutMs: number,
  ): Promise<void> {
    const entry = this.#entries[index]
    const health = this.#healthFor(index)
    const intervalMs = entry.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS
    const cooldownMs = entry.probeCooldownMs ?? DEFAULT_PROBE_COOLDOWN_MS
    // Candidate chain: configured proxy first (always), then any
    // proxyCandidates in order. The first healthy candidate wins and
    // becomes the entry's live proxy; a prober that throws counts as
    // unhealthy for that candidate (same verdict as a false return).
    const chain = [entry.proxy, ...(entry.proxyCandidates ?? [])]
    let winner: string | undefined
    for (const candidate of chain) {
      if (runController.signal.aborted) break
      // Per-candidate deadline: fresh AbortController per candidate,
      // aborted either by its own timer or when the run is torn down.
      const candidateController = new AbortController()
      const onRunAbort = () => candidateController.abort()
      runController.signal.addEventListener('abort', onRunAbort, { once: true })
      const deadline = setTimeout(() => candidateController.abort(), timeoutMs)
      deadline.unref?.()
      let healthy = false
      try {
        healthy = await this.#prober(probeUrl, this.#proxyFor(candidate), candidateController.signal)
      } catch {
        healthy = false
      } finally {
        clearTimeout(deadline)
        runController.signal.removeEventListener('abort', onRunAbort)
      }
      if (healthy) {
        winner = candidate
        break
      }
    }
    if (this.#closed) return
    health.probing = false
    health.abort = undefined
    if (winner !== undefined) {
      const wasDown = health.down
      const switched = winner !== health.liveProxyUrl
      health.down = false
      health.liveProxyUrl = winner
      if (health.timer !== undefined) {
        clearTimeout(health.timer)
        health.timer = undefined
      }
      // Coalesce repeat triggers: a flapping origin that still answers the
      // probe must not spawn one probe per timed-out request. Cooldown is
      // governed by probeCooldownMs only — probeIntervalMs paces just the
      // down-state recovery re-probes below.
      health.cooldownUntil = Date.now() + cooldownMs
      const via = `${probeUrl} via ${redactProxyUrl(winner)}`
      if (wasDown) {
        this.#logger?.('info', `dsh-llm-proxy: hot probe recovered entry[${index}] (${via}); proxy routing resumed`)
      } else if (switched) {
        this.#logger?.('info', `dsh-llm-proxy: hot probe switched entry[${index}] to fallback proxy (${via})`)
      }
      return
    }
    const wasDown = health.down
    health.down = true
    health.cooldownUntil = 0
    if (!wasDown) {
      const chainText = chain.map((candidate) => redactProxyUrl(candidate)).join(', ')
      this.#logger?.(
        'warn',
        `dsh-llm-proxy: hot probe failed entry[${index}] (${probeUrl} via [${chainText}]); falling back to system routing until a re-probe succeeds`,
      )
    }
    // Recovery is the only periodic part: while down, re-probe on the entry
    // interval so a proxy that comes back (VPN app reopened, port freed and
    // rebound) is picked up without a restart or config edit.
    if (health.timer !== undefined) clearTimeout(health.timer)
    health.timer = setTimeout(() => {
      health.timer = undefined
      this.#triggerProbe(index, true)
    }, intervalMs)
    health.timer.unref?.()
  }

  /** Stop all probe timers and abort in-flight probes (router closing). */
  #stopProbing(): void {
    this.#closed = true
    for (const health of this.#health.values()) {
      if (health.timer !== undefined) clearTimeout(health.timer)
      health.timer = undefined
      health.abort?.abort()
      health.abort = undefined
    }
  }

  /** All dispatchers owned by this router, including the system fallback. */
  #owned(): undici.Dispatcher[] {
    return [this.#systemDispatcher, ...this.#proxies.values()]
  }

  async close(): Promise<void> {
    this.#stopProbing()
    await Promise.all(this.#owned().map((dispatcher) => dispatcher.close()))
  }

  async destroy(): Promise<void> {
    this.#stopProbing()
    await Promise.all(this.#owned().map((dispatcher) => dispatcher.destroy()))
  }
}

/**
 * Create the process-global routing dispatcher.
 * @param entries - ordered llmProxy list; first hit wins.
 * @param deps - optional injectable system dispatcher / proxy factory.
 */
export function createProxyRouterDispatcher(
  entries: readonly LlmProxyEntry[],
  deps: RouterDeps = {},
): undici.Dispatcher {
  // The router itself performs no I/O and currently emits no 'error', but it
  // is an EventEmitter; attach the guard here so the factory exit always
  // hands out a protected dispatcher even if that ever changes.
  return withUndiciErrorListener(new ProxyRouterDispatcher(entries, deps))
}
