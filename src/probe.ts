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
  'ETIMEDOUT',
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
])

const PROBE_TRIGGER_MESSAGE = /timeout|timed\s?out/i

/**
 * Whether a dispatch error looks like a timeout/connect failure that should
 * trigger one hot probe. Walks the `cause` chain (fetch-layer errors wrap
 * the undici error as their cause) and falls back to a message match for
 * errors that carry no machine-readable code.
 */
export function isProbeTriggerError(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth += 1) {
    const record = current as { code?: unknown; message?: unknown; cause?: unknown }
    if (typeof record.code === 'string' && PROBE_TRIGGER_CODES.has(record.code)) return true
    if (typeof record.message === 'string' && PROBE_TRIGGER_MESSAGE.test(record.message)) return true
    current = record.cause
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
 * One probe attempt: issue a request to `probeUrl` through `dispatcher`
 * (the entry's own ProxyAgent) and report whether the proxy→target path
 * answered at all. Injectable in tests; production uses {@link probeViaProxy}.
 */
export type Prober = (
  probeUrl: string,
  dispatcher: undici.Dispatcher,
  signal: AbortSignal,
) => Promise<boolean>

/**
 * Default prober: a HEAD request through the entry proxy. Any HTTP response
 * — whatever its status, including 401/403/404/5xx — proves the proxy path
 * reaches the provider; only a transport failure (connect refused/timeout,
 * TLS/socket error, abort at the probe deadline) counts as unhealthy.
 */
export async function probeViaProxy(
  probeUrl: string,
  dispatcher: undici.Dispatcher,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    const response = await undici.request(probeUrl, {
      dispatcher,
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
  } catch {
    return false
  }
}
