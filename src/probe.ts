/**
 * Hot-probe primitives for llmProxy entries.
 *
 * A probe is NOT periodic: it fires once when a request routed through an
 * entry's proxy fails with a timeout/connect-class error (see
 * {@link isProbeTriggerError}). The probe then decides, with one real
 * request through that same proxy to the provider base URL, whether the
 * proxy path is actually dead — a single slow request must not reroute a
 * healthy entry, and a dead local proxy port (VPN app toggled off, system
 * proxy exited) must not keep failing every request until a human edits
 * config or restarts the host.
 *
 * Probe outcomes are owned by the router (see router.ts): failure marks the
 * entry down and requests fall back to the system dispatcher; a slower
 * re-probe loop runs only while down, purely to notice recovery.
 */

import { EventEmitter } from 'node:events'
import * as undici from 'undici'

/** Default per-probe deadline when an entry sets no `probeTimeoutMs`. */
export const DEFAULT_PROBE_TIMEOUT_MS = 5_000

/**
 * Default interval between recovery re-probes while an entry is down, when
 * the entry sets no `probeIntervalMs`. Only governs the down state.
 */
export const DEFAULT_PROBE_INTERVAL_MS = 30_000

/**
 * Default cooldown after a successful probe, during which further timeout
 * triggers are coalesced away, when the entry sets no `probeCooldownMs`.
 * Independent from {@link DEFAULT_PROBE_INTERVAL_MS}: cooldown applies
 * while up (suppress repeat probes), interval applies while down (pace
 * recovery re-probes).
 */
export const DEFAULT_PROBE_COOLDOWN_MS = 30_000

/**
 * Error codes that mean "the connection path failed or stalled", as opposed
 * to an HTTP-level answer from the origin. Undici surfaces connect/headers/
 * body timeouts under its own codes; refused/reset socket failures carry
 * the Node system codes. A trigger only starts a probe — the probe verdict,
 * not this classification, decides routing — so erring wide here costs at
 * most one probe request.
 */
const PROBE_TRIGGER_CODES: ReadonlySet<string> = new Set([
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_PRX_CONN',
  'UND_ERR_PRX_TIMEOUT',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
])

const PROBE_TRIGGER_MESSAGE = /timeout|timed\s?out/i

/** HTTP-status semantics carried in a message: the failure is an origin
 * answer (408/504…), not a transport failure, so `timeout` in the text must
 * NOT trigger a probe. */
const HTTP_STATUS_MESSAGE = /\b(?:http[/\s.]*[45]\d{2}|(?:status|response(?:\s+status)?|code)[\s:]+[45]\d{2}|(?:408|504)\s+(?:request\s+)?(?:timeout|gateway\s+timeout)\b|gateway\s+timeout\b)/i

/** ProxyAgent tunnel rejection: the proxy answered CONNECT with a non-200
 * status — the proxy path itself is broken, so this DOES probe. */
const PROXY_TUNNEL_RE = /Proxy response \((\d{3})\) !== 200 when HTTP Tunneling/

/**
 * Whether a dispatch error looks like a timeout/connect failure that should
 * trigger one hot probe. Walks the error graph breadth-first over `cause`
 * (fetch-layer errors wrap the undici error as their cause) and `errors`
 * (`AggregateError` from dual-stack `net.connect`, whose top-level code is
 * only the first address's and can hide an ECONNREFUSED behind it), with a
 * WeakSet cycle guard. Falls back to a message match for errors that carry
 * no machine-readable code — except messages that merely quote an HTTP
 * status (408/504…), which describe an origin answer, not a transport
 * failure.
 */
export function isProbeTriggerError(error: unknown): boolean {
  const queue: unknown[] = [error]
  const seen = new WeakSet<object>()
  while (queue.length > 0) {
    const current = queue.shift()
    if (current === null || typeof current !== 'object') continue
    if (seen.has(current)) continue
    seen.add(current)
    const record = current as { code?: unknown; message?: unknown; cause?: unknown; errors?: unknown }
    if (typeof record.code === 'string' && PROBE_TRIGGER_CODES.has(record.code)) return true
    if (typeof record.message === 'string' && PROXY_TUNNEL_RE.test(record.message)) return true
    if (
      typeof record.message === 'string'
      && PROBE_TRIGGER_MESSAGE.test(record.message)
      && !HTTP_STATUS_MESSAGE.test(record.message)
    ) return true
    if (record.cause !== undefined) queue.push(record.cause)
    if (Array.isArray(record.errors)) queue.push(...record.errors)
  }
  return false
}

/**
 * Derive the default probe URL for an entry from its `match` pattern: a
 * full-origin pattern probes its own origin; host/wildcard patterns probe
 * `https://host/` (the bare domain for `*.` patterns, any explicit port
 * preserved). Returns `undefined` when no usable http(s) URL can be
 * derived — such an entry must set `probeUrl` explicitly to enable probing.
 */
export function deriveProbeUrl(match: string): string | undefined {
  const pattern = match.trim()
  if (!pattern) return undefined
  if (pattern.includes('://')) {
    try {
      const url = new URL(pattern)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
      return `${url.origin}/`
    } catch {
      return undefined
    }
  }
  const authority = pattern.split('/')[0]
  const bare = authority.startsWith('*.') ? authority.slice(2) : authority
  if (!bare) return undefined
  try {
    return `${new URL(`https://${bare}`).origin}/`
  } catch {
    return undefined
  }
}

/**
 * Mask the userinfo part of a proxy URL ("user:pass@host") so log lines and
 * error messages never carry credentials.
 */
export function redactProxyUrl(proxyUrl: string): string {
  let parsed: URL
  try {
    parsed = new URL(proxyUrl)
  } catch {
    // Unparsable input: best-effort masking of a credential-shaped token.
    return proxyUrl.replace(/(^|\/\/|\s)[^\s@/]+@/, '$1***@')
  }
  if (!parsed.username && !parsed.password) return proxyUrl
  const auth = parsed.password ? '***:***@' : '***@'
  const path = parsed.pathname === '/' ? '' : parsed.pathname
  return `${parsed.protocol}//${auth}${parsed.host}${path}${parsed.search}${parsed.hash}`
}

/**
 * One probe attempt: issue a request to `probeUrl` headed for `proxyUrl` and
 * report whether the proxy→target path answered at all. Injectable in tests;
 * production uses {@link probeViaProxy}. The router decides the verdict per
 * candidate and enforces `timeoutMs` (both via the signal and by racing).
 */
export type Prober = (
  probeUrl: string,
  proxyUrl: string,
  signal: AbortSignal,
  timeoutMs: number,
) => Promise<boolean>

/**
 * Default prober: a HEAD request to `probeUrl` through a FRESH, per-probe
 * ProxyAgent. Any HTTP response — whatever its status, including
 * 401/403/404/5xx — proves the proxy path reaches the provider; only a
 * transport failure (connect refused/timeout, TLS/socket error, abort at
 * the probe deadline) counts as unhealthy.
 *
 * A throwaway agent is deliberate: the shared long-lived ProxyAgent used for
 * live traffic ignores the request `AbortSignal` while a CONNECT/TLS
 * handshake is still in flight (undici only wires the abort callback after
 * `onRequestStart`), so a proxy that accepts TCP and then hangs would pin a
 * probe for the agent's 5-minute headers timeout. Configuring the timeouts
 * on this agent helps, but undici's connect timers use a coarse (~500ms)
 * resolution and its abort callback still cannot interrupt a hung CONNECT —
 * the reliable kill-switch is `agent.destroy()` on an INDEPENDENT deadline
 * owned here as well as on the incoming signal. Destroying a single-use agent
 * tears down hung sockets immediately, so every phase — TCP connect, CONNECT
 * tunnel, TLS, response heads — is bounded by `timeoutMs`.
 */
export async function probeViaProxy(
  probeUrl: string,
  proxyUrl: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<boolean> {
  const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_PROBE_TIMEOUT_MS
  const agent = new undici.ProxyAgent({
    uri: proxyUrl,
    connectTimeout: budget,
    headersTimeout: budget,
    bodyTimeout: budget,
  })
  EventEmitter.prototype.on.call(agent, 'error', () => {})
  let deadline: ReturnType<typeof setTimeout> | undefined
  let resolveStopped: (() => void) | undefined
  const stopped = new Promise<false>((resolve) => { resolveStopped = (): void => resolve(false) })
  const stop = (): void => {
    // Destroying the single-use agent rejects the in-flight request even
    // while undici is stuck in the CONNECT/TLS phase, where AbortSignal is
    // ignored. `stopped` also releases the race without waiting for undici.
    void agent.destroy().catch(() => {})
    resolveStopped?.()
  }
  if (signal.aborted) stop()
  else signal.addEventListener('abort', stop, { once: true })
  const work = (async (): Promise<boolean> => {
    const response = await undici.request(probeUrl, {
      dispatcher: agent,
      method: 'HEAD',
      signal,
      headers: { 'user-agent': 'dsh-llm-proxy-probe', accept: '*/*' },
    })
    // HEAD answers carry no body, but release the stream explicitly so the
    // pooled connection is not held by an abandoned response. Undici 8
    // BodyReadable has no `cancel()`; `dump()` drains/discards it.
    try {
      await response.body?.dump()
    } catch {
      // Best effort only; the verdict is already decided.
    }
    return true
  })()
  try {
    deadline = setTimeout(stop, budget)
    deadline.unref?.()
    return await Promise.race([work, stopped])
  } catch {
    return false
  } finally {
    if (deadline !== undefined) clearTimeout(deadline)
    signal.removeEventListener('abort', stop)
    // Destroy (not close): a probe agent is single-use, and destroy tears
    // down hung sockets immediately instead of draining them gracefully.
    void agent.destroy().catch(() => {})
    // The loser of the race keeps running in the background; swallow its
    // verdict so it can never surface as an unhandled rejection.
    work.catch(() => {})
  }
}
