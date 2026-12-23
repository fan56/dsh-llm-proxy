/**
 * dsh-llm-proxy — SYSTEM proxy + LLM traffic-splitting proxy for dsh.
 *
 * Installs a single process-global undici routing dispatcher:
 * - requests whose origin hits an `llmProxy` list entry go through that
 *   entry's proxy (undici ProxyAgent);
 * - everything else goes through a shared EnvHttpProxyAgent, which applies
 *   the startup environment's HTTPS_PROXY / HTTP_PROXY / ALL_PROXY / NO_PROXY
 *   semantics (upper- and lowercase);
 * - with no env proxy configured the fallback is a direct connection.
 *
 * Priority: llmProxy hit > SYSTEM (env) > direct.
 *
 * An entry may opt into hot probing (`probe: true`): a timeout/connect
 * failure through its proxy triggers one probe through the same proxy to
 * the provider base URL (`probeUrl`, default derived from `match`). While
 * the probe verdict is down, that entry's traffic falls back to the system
 * dispatcher until a recovery re-probe (`probeIntervalMs`) succeeds again.
 *
 * apply() also registers a bundled skill (skills/dsh-llm-proxy-config/SKILL.md) that
 * carries the plugin's configuration and troubleshooting guide.
 *
 * User configuration is declared as the plugin's static Config schema
 * (`apply.Config`, the dsh >= 0.1.7-rc.1 settings system): every field is
 * `.volatile()`, so the settings page can edit all of them and volatile-only
 * writes swap the live references in place without remounting the plugin. The
 * host's `settings/document-updated` event for this entry triggers a rejudge
 * that rebuilds the router in place — unless the resolved values are
 * unchanged, in which case the rebuild is skipped. Legacy `settings.yaml`
 * sections are imported once by the host at startup (the old namespace equals
 * the bundle entry id `dsh-llm-proxy`, so existing user values carry over);
 * the bundle entry config remains the base layer under profile patches.
 *
 * Environment variables are only read, never written: mutating
 * process.env.HTTP_PROXY in an already-started process has no effect on
 * undici/Node internals and is deliberately avoided.
 *
 * @module @aiwayds/dsh-llm-proxy
 */

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Context, Volatile } from '@deepseek-ai/cordis'
// Type-only side-effect import: loads dsh-settings' `declare module
// '@deepseek-ai/cordis'` augmentations, which put `ctx.settings` on the
// Context type and type the `settings/document-updated` event. There is no
// runtime import — the host provides the settings service; 0.1.7 replaced the
// old SettingsProvider/installSection seam with the plugin's static Config
// schema plus volatile fields (see apply.Config below).
import type {} from '@deepseek-ai/dsh-settings'
import {
  BUNDLED_SKILL_RANK,
  type SkillCandidate,
  type SkillDefinition,
  type SkillProvider,
} from '@deepseek-ai/dsh-skill'
import z from '@deepseek-ai/schemastery'
import * as undici from 'undici'
import { deepEqualJson } from './deep-equal.ts'
import { deriveProbeUrl, probeViaProxy, redactProxyUrl, type Prober } from './probe.ts'
import { createProxyRouterDispatcher, withUndiciErrorListener, type LlmProxyEntry } from './router.ts'
import {
  mountUiSurface,
  formatProxySummary,
  type MountedUiSurface,
  type ProxyUiSnapshot,
} from './ui-surface.ts'

export { matchOrigin } from './match.ts'
export { createProxyRouterDispatcher, resolveRoute, type LlmProxyEntry, type RouteDecision, type Prober } from './router.ts'
export { redactProxyUrl, isProbeTriggerError, deriveProbeUrl } from './probe.ts'
export {
  buildProxyPanelBlocks,
  buildProxyStatusSpec,
  formatProxySummary,
  mountUiSurface,
  resolveUiSurface,
} from './ui-surface.ts'
export type {
  MountedUiSurface,
  ProxyUiSnapshot,
  UiActionSpec,
  UiBlockSpec,
  UiDisposable,
  UiPanelRegistration,
  UiStatusSpec,
  UiSurfaceLike,
  UiTone,
} from './ui-surface.ts'

export const name = 'dsh-llm-proxy'

/** Service required by the bundled skill provider. */
export const inject = ['skills']

/**
 * The bundle entry id this plugin mounts under (the `cordis.patch.yml`
 * insert). In the 0.1.7 settings system the entry id doubles as the settings
 * document namespace: `settings/document-updated` events for this id concern
 * this plugin's form. It equals the pre-0.1.7 settings.yaml namespace, so
 * legacy user sections are imported by the host into this entry unchanged.
 */
const ENTRY_ID = 'dsh-llm-proxy'

/**
 * Runtime plugin configuration as injected into {@link apply}: every field is
 * a live volatile reference declared in the static {@link Config} schema. The
 * host swaps the references in place on settings-page edits (no plugin
 * remount); `.get()` returns a deep-frozen snapshot of the current values.
 */
export interface Config {
  /** Master switch; `false` leaves globals untouched (default `true`). */
  enabled: Volatile<boolean>
  /**
   * Fallback mode for requests no llmProxy entry matches (default `env`):
   * `env` applies HTTPS_PROXY / HTTP_PROXY / ALL_PROXY / NO_PROXY from the
   * startup environment; `off` connects directly.
   */
  systemMode: Volatile<'env' | 'off'>
  /** Ordered LLM proxy list; the first entry whose match hits wins. */
  llmProxy: Volatile<Array<LlmProxyEntry>>
}

/** Plain (unwrapped) plugin configuration values, e.g. from an entry patch. */
export interface ConfigInput {
  /** Master switch; `false` leaves globals untouched (default `true`). */
  enabled?: boolean
  /**
   * Fallback mode for requests no llmProxy entry matches (default `env`):
   * `env` applies HTTPS_PROXY / HTTP_PROXY / ALL_PROXY / NO_PROXY from the
   * startup environment; `off` connects directly.
   */
  systemMode?: 'env' | 'off'
  /** Ordered LLM proxy list; the first entry whose match hits wins. */
  llmProxy?: ReadonlyArray<LlmProxyEntry>
}

/**
 * Static config schema for the plugin: declaration is registration in the
 * 0.1.7 settings system — the host projects this schema into the entry's
 * settings form (keyed by the entry id {@link ENTRY_ID}) and resolves entry
 * configs through it. All three fields are user-adjustable proxy policy and
 * are marked `.volatile()` so the settings page offers them with hot reload:
 * volatile-only edits never remount the plugin, and {@link apply} rebuilds
 * the router in place when the values actually change. Every field carries a
 * `.default()` so an unconfigured entry still resolves fully populated.
 */
export const Config = z.object({
  enabled: z.boolean().default(true).volatile(),
  systemMode: z.union([z.const('env'), z.const('off')]).default('env').volatile(),
  // Note: schemastery 3.19 has no `.optional()`; object fields are
  // inherently optional (ObjectS marks every key `?`), and resolveConfig
  // validates the undefined branches. Declaring the base schema is enough.
  llmProxy: z.array(z.object({
    match: z.string(),
    proxy: z.string(),
    probe: z.boolean(),
    probeUrl: z.string(),
    probeTimeoutMs: z.number(),
    probeIntervalMs: z.number(),
    probeCooldownMs: z.number(),
    proxyCandidates: z.array(z.string()),
  })).default([]).volatile(),
})

const CONFIG_KEYS: ReadonlySet<string> = new Set(['enabled', 'systemMode', 'llmProxy'])

/** Keys a single llmProxy entry may carry; anything else is a typo (or a
 * field from another version) and fails loudly instead of being silently
 * dropped — a misspelled `probeCooldown` must not quietly fall back to
 * defaults while the user believes their tuning is live. */
const ENTRY_KEYS: ReadonlySet<string> = new Set([
  'match',
  'proxy',
  'probe',
  'probeUrl',
  'probeTimeoutMs',
  'probeIntervalMs',
  'probeCooldownMs',
  'proxyCandidates',
])

function validateProxyUrl(proxy: string, index: number, label = 'proxy'): void {
  let parsed: URL
  try {
    parsed = new URL(proxy)
  } catch {
    throw new Error(`dsh-llm-proxy: config.llmProxy[${index}].${label} is not a valid URL: "${redactProxyUrl(proxy)}"`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `dsh-llm-proxy: config.llmProxy[${index}].${label} must use http:// or https:// `
      + `(undici ProxyAgent does not support ${parsed.protocol}//; SOCKS is not supported)`,
    )
  }
}

/** Fully resolved plugin policy captured at apply time. */
export interface ResolvedConfig {
  readonly enabled: boolean
  readonly systemMode: 'env' | 'off'
  readonly llmProxy: readonly LlmProxyEntry[]
}

/**
 * Validate, default, and freeze the plugin configuration.
 * @param config - optional plain configuration values; omission selects defaults.
 */
export function resolveConfig(config: ConfigInput | undefined): ResolvedConfig {
  if (config !== undefined) {
    for (const key of Object.keys(config)) {
      if (!CONFIG_KEYS.has(key)) throw new Error(`dsh-llm-proxy: config: unknown key "${key}"`)
    }
  }
  const enabled = config?.enabled ?? true
  const systemMode = config?.systemMode ?? 'env'
  if (systemMode !== 'env' && systemMode !== 'off') {
    throw new Error('dsh-llm-proxy: config.systemMode must be "env" or "off"')
  }
  const entries = (config?.llmProxy ?? []).map((entry, index): LlmProxyEntry => {
    for (const key of Object.keys(entry ?? {})) {
      if (!ENTRY_KEYS.has(key)) throw new Error(`dsh-llm-proxy: config.llmProxy[${index}]: unknown key "${key}"`)
    }
    if (typeof entry?.match !== 'string' || !entry.match.trim()) {
      throw new Error(`dsh-llm-proxy: config.llmProxy[${index}].match must be a non-empty string`)
    }
    if (typeof entry?.proxy !== 'string' || !entry.proxy.trim()) {
      throw new Error(`dsh-llm-proxy: config.llmProxy[${index}].proxy must be a non-empty string`)
    }
    validateProxyUrl(entry.proxy, index)
    const built: { -readonly [K in keyof LlmProxyEntry]: LlmProxyEntry[K] } = {
      match: entry.match.trim(),
      proxy: entry.proxy.trim(),
    }
    if (entry.probe !== undefined) {
      if (typeof entry.probe !== 'boolean') {
        throw new Error(`dsh-llm-proxy: config.llmProxy[${index}].probe must be a boolean`)
      }
      built.probe = entry.probe
    }
    if (entry.probeUrl !== undefined) {
      if (typeof entry.probeUrl !== 'string' || !entry.probeUrl.trim()) {
        throw new Error(`dsh-llm-proxy: config.llmProxy[${index}].probeUrl must be a non-empty string`)
      }
      const probeUrl = entry.probeUrl.trim()
      let parsed: URL
      try {
        parsed = new URL(probeUrl)
      } catch {
        throw new Error(`dsh-llm-proxy: config.llmProxy[${index}].probeUrl is not a valid URL: "${redactProxyUrl(probeUrl)}"`)
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`dsh-llm-proxy: config.llmProxy[${index}].probeUrl must use http:// or https://`)
      }
      if (parsed.username || parsed.password) {
        throw new Error(`dsh-llm-proxy: config.llmProxy[${index}].probeUrl must not contain credentials`)
      }
      built.probeUrl = probeUrl
    }
    if (entry.probeTimeoutMs !== undefined) {
      if (
        typeof entry.probeTimeoutMs !== 'number'
        || !Number.isFinite(entry.probeTimeoutMs)
        || entry.probeTimeoutMs < 100
        || entry.probeTimeoutMs > 60_000
      ) {
        throw new Error(`dsh-llm-proxy: config.llmProxy[${index}].probeTimeoutMs must be a number between 100 and 60000`)
      }
      built.probeTimeoutMs = entry.probeTimeoutMs
    }
    if (entry.probeIntervalMs !== undefined) {
      if (
        typeof entry.probeIntervalMs !== 'number'
        || !Number.isFinite(entry.probeIntervalMs)
        || entry.probeIntervalMs < 1_000
        || entry.probeIntervalMs > 300_000
      ) {
        throw new Error(`dsh-llm-proxy: config.llmProxy[${index}].probeIntervalMs must be a number between 1000 and 300000`)
      }
      built.probeIntervalMs = entry.probeIntervalMs
    }
    if (entry.probeCooldownMs !== undefined) {
      if (
        typeof entry.probeCooldownMs !== 'number'
        || !Number.isFinite(entry.probeCooldownMs)
        || entry.probeCooldownMs < 1_000
        || entry.probeCooldownMs > 300_000
      ) {
        throw new Error(`dsh-llm-proxy: config.llmProxy[${index}].probeCooldownMs must be a number between 1000 and 300000`)
      }
      built.probeCooldownMs = entry.probeCooldownMs
    }
    if (entry.proxyCandidates !== undefined) {
      if (!Array.isArray(entry.proxyCandidates)) {
        throw new Error(`dsh-llm-proxy: config.llmProxy[${index}].proxyCandidates must be an array of proxy URLs`)
      }
      const candidates: string[] = []
      for (let c = 0; c < entry.proxyCandidates.length; c += 1) {
        const raw = entry.proxyCandidates[c]
        if (typeof raw !== 'string' || !raw.trim()) {
          throw new Error(`dsh-llm-proxy: config.llmProxy[${index}].proxyCandidates[${c}] must be a non-empty string`)
        }
        // Same http(s)-only rule as `proxy` (validated against the trimmed
        // URL so whitespace-padded candidates fail exactly like `proxy`),
        // but errors must point at the offending candidate, not `.proxy`.
        validateProxyUrl(raw.trim(), index, `proxyCandidates[${c}]`)
        candidates.push(raw.trim())
      }
      // An empty chain is semantically identical to no chain; normalize it
      // away so resolved entries keep their pre-candidates shape (the
      // settings schema materializes absent arrays as []).
      if (candidates.length > 0) built.proxyCandidates = candidates
    }
    if (built.probe === true && built.probeUrl === undefined && deriveProbeUrl(built.match) === undefined) {
      throw new Error(
        `dsh-llm-proxy: config.llmProxy[${index}] enables probe but no probe URL can be `
        + `derived from match "${built.match}"; set probeUrl explicitly`,
      )
    }
    return built
  })
  return Object.freeze({ enabled, systemMode, llmProxy: Object.freeze(entries) })
}

// Node 26's bundled fetch can consume compressed responses through npm
// undici's dispatcher without decompressing them when the two implementations
// skew. Takeover keeps fetch on the same undici copy as the dispatcher; a
// deliberate override by someone else must survive.
//
// Reload windows are the hazard. Cordis Group.update creates the new plugin
// instance BEFORE removing the old one, and vendor HMR re-imports the module
// before disposing it — so "new apply" can interleave with "old dispose", and
// fresh module copies lose module-level bookkeeping. All ownership state
// therefore lives in a Symbol.for-keyed slot shared across every module copy:
// each live install records one layer; dispose pops its own layer and hands
// the globals back to the nearest remaining layer (or the pristine values).
interface GlobalsState {
  /** Pristine dispatcher/fetch, captured once before the first-ever install. */
  originalDispatcher: undici.Dispatcher | undefined
  originalFetch: (typeof globalThis.fetch) | undefined
  /** Live layers, bottom-first; each records what it put on the globals. */
  layers: Array<{ router: undici.Dispatcher; fetch?: typeof globalThis.fetch }>
}

const GLOBALS_KEY = Symbol.for('dsh-llm-proxy.global-state')

function globalsState(): GlobalsState {
  const host = globalThis as Record<symbol, unknown>
  return (host[GLOBALS_KEY] ??= {
    originalDispatcher: undefined,
    originalFetch: undefined,
    layers: [],
  }) as GlobalsState
}

/** Undo handle for one {@link takeoverGlobals} call. */
interface GlobalLayer {
  restore(): void
}

/**
 * Put `router` — and, when fetch is still pristine or still ours, npm
 * undici's fetch — on top of the process globals, recording the layer so
 * dispose can unwind exactly one level even under interleaved reloads.
 */
function takeoverGlobals(router: undici.Dispatcher): GlobalLayer {
  const state = globalsState()
  state.originalDispatcher ??= undici.getGlobalDispatcher()
  state.originalFetch ??= globalThis.fetch

  // Take over fetch only when it is still pristine or still owned by the top
  // layer; a deliberate override by someone else must survive untouched.
  const under = state.layers[state.layers.length - 1]
  let fetch: (typeof globalThis.fetch) | undefined
  if (globalThis.fetch === (under?.fetch ?? state.originalFetch)) {
    undici.install?.()
    fetch = globalThis.fetch
  }

  const layer = { router, fetch }
  state.layers.push(layer)
  undici.setGlobalDispatcher(router)

  return {
    restore(): void {
      const index = state.layers.lastIndexOf(layer)
      if (index !== -1) state.layers.splice(index, 1)
      // Restore only what this instance still owns: after an interleaved
      // reload a newer router may sit on top, and clobbering it would break
      // that one. Unwind hands control to the nearest live layer below, or
      // back to the pristine values once no layer remains.
      if (undici.getGlobalDispatcher() === router) {
        const above = state.layers[state.layers.length - 1]
        undici.setGlobalDispatcher(above?.router ?? state.originalDispatcher!)
      }
      if (fetch !== undefined && globalThis.fetch === fetch) {
        const above = [...state.layers].reverse().find((candidate) => candidate.fetch !== undefined)
        globalThis.fetch = above?.fetch ?? state.originalFetch!
      }
    },
  }
}

/** Injectable seams for tests; production defaults build real undici agents. */
export interface ApplyInternals {
  /**
   * Creates the shared system fallback; the default builds an
   * EnvHttpProxyAgent for `env`, a direct Agent for `off`.
   */
  createSystemDispatcher?: (systemMode: 'env' | 'off') => undici.Dispatcher
  /** Creates the per-proxy dispatcher; defaults to ProxyAgent. Overridable in tests. */
  createProxyDispatcher?: (proxyUrl: string) => undici.Dispatcher
  /** Hot-probe implementation; defaults to a HEAD through the entry proxy. */
  prober?: Prober
}

/** One live router installation owned by the plugin context. */
interface ActiveLayer {
  readonly router: undici.Dispatcher
  readonly globals: GlobalLayer
}

// --- Bundled skill -----------------------------------------------------------

/** Provider name under `ctx.skills`; doubles as the skill name. */
const SKILL_PROVIDER_NAME = 'dsh-llm-proxy-config'

/** Packaged skill body; `../skills/` resolves to the package root from both lib/ and src/. */
const SKILL_BODY_URL = new URL('../skills/dsh-llm-proxy-config/SKILL.md', import.meta.url)

/** Resource base served with the skill so its relative links resolve. */
const SKILL_RESOURCE_BASE = {
  kind: 'directory',
  path: fileURLToPath(new URL('../skills/dsh-llm-proxy-config/', import.meta.url)),
} as const

const SKILL_INVOCATION = { modelInvocable: true, userInvocable: true } as const

/** Routing description; must stay identical to the SKILL.md frontmatter (asserted in tests). */
const SKILL_DESCRIPTION = 'dsh 出站代理 / LLM 分流插件（@aiwayds/dsh-llm-proxy）使用指南。凡给 dsh 插件配置 HTTP 代理、LLM 出站分流、热探测，或排查代理网络问题时先读本指南：`dsh-llm-proxy` 插件配置（enabled/systemMode/llmProxy，设置页可改、免重启热更；旧 settings.yaml `dsh-llm-proxy:` 段启动时自动导入）、llmProxy match 规则、代理 407、CONNECT 挂起、socks5 报错（SOCKS 不支持）、NODE_USE_ENV_PROXY 等价替代。触发词：dsh 代理、HTTP 代理、LLM 分流、llmProxy、llm-proxy、407、CONNECT 挂起、SOCKS、HTTPS_PROXY、NO_PROXY、出站代理、NODE_USE_ENV_PROXY、热探测、probe、probeTimeoutMs、候选代理。'

const SKILL_CANDIDATE: SkillCandidate = {
  name: SKILL_PROVIDER_NAME,
  description: SKILL_DESCRIPTION,
  invocation: SKILL_INVOCATION,
  provider: SKILL_PROVIDER_NAME,
  source: 'bundled',
  resourceBase: SKILL_RESOURCE_BASE,
  rank: BUNDLED_SKILL_RANK,
  locator: SKILL_BODY_URL,
}

const skillProvider: SkillProvider = {
  name: SKILL_PROVIDER_NAME,
  list: () => Promise.resolve([SKILL_CANDIDATE]),
  async get(_candidate): Promise<SkillDefinition> {
    return {
      name: SKILL_CANDIDATE.name,
      description: SKILL_CANDIDATE.description,
      invocation: SKILL_CANDIDATE.invocation,
      provider: SKILL_CANDIDATE.provider,
      source: SKILL_CANDIDATE.source,
      resourceBase: SKILL_RESOURCE_BASE,
      content: stripFrontmatter(await readFile(SKILL_BODY_URL, 'utf8')),
    }
  },
}

/**
 * Strip a leading YAML frontmatter block (`---` / body / `---`) from a skill
 * markdown file. `SkillDefinition.content` must be the instruction body after
 * metadata removal — the same shape the filesystem provider serves — so the
 * bundled SKILL.md, which keeps its frontmatter for the GitHub/manual install
 * paths, has the block removed when served through {@link skillProvider.get}.
 * Tolerant by design: input that does not open with a `---` line, or whose
 * frontmatter block is never closed, is returned unchanged. Mirrors the
 * delimiter semantics of the upstream skill-filesystem provider.
 */
export function stripFrontmatter(raw: string): string {
  const firstLineEnd = raw.indexOf('\n')
  if (firstLineEnd < 0 || raw.slice(0, firstLineEnd).replace(/\r$/, '') !== '---') return raw
  let lineStart = firstLineEnd + 1
  while (lineStart <= raw.length) {
    const nextNewline = raw.indexOf('\n', lineStart)
    const lineEnd = nextNewline < 0 ? raw.length : nextNewline
    if (raw.slice(lineStart, lineEnd).replace(/\r$/, '') === '---') {
      return raw.slice(nextNewline < 0 ? raw.length : nextNewline + 1).trim()
    }
    if (nextNewline < 0) return raw
    lineStart = nextNewline + 1
  }
  return raw
}

/**
 * Install the global routing dispatcher, subscribe to this entry's settings
 * updates, register the bundled skill provider, and register teardown.
 * @param ctx - plugin context owning the dispose effect.
 * @param config - live volatile references resolved from the entry config
 *   through the static {@link Config} schema (the base layer under the
 *   user's profile patch / imported settings section); omission selects the
 *   schema defaults.
 * @param internals - injectable dispatcher factories for tests.
 */
/**
 * Log through the host logger keeping the receiver (Cordis LoggerService
 * methods resolve `this`), never throwing: rejudge error paths run while
 * keeping current routing, and a broken log sink must not mask that.
 */
function hostLogError(ctx: Context, message: string, arg: unknown): void {
  const logger = (ctx as unknown as { logger?: { error?: unknown } }).logger
  if (!logger || typeof logger.error !== 'function') return
  try {
    ;(logger.error as (format: string, value: unknown) => void).call(logger, message, arg)
  } catch {
    // Best effort only.
  }
}

export const apply = Object.assign(
  function apply(ctx: Context, config: Config = Config({}), internals: ApplyInternals = {}): void {
    // `inject = ['skills']` guarantees the service exists on every real host;
    // register unconditionally so a missing service fails loud instead of
    // silently dropping the bundled skill.
    ctx.skills.registerProvider(() => skillProvider)
    // The volatile references above ARE the authoritative config source: the
    // host swaps them in place on volatile-only settings edits, so every
    // rejudge reads the current layered value directly through `.get()`.
    let active: ActiveLayer | undefined
    let activePolicy: ResolvedConfig | undefined
    let effectRegistered = false
    let ui: MountedUiSurface | undefined

    const getUiSnapshot = (): ProxyUiSnapshot => {
      if (activePolicy !== undefined) return activePolicy
      try {
        return resolveConfig({
          enabled: config.enabled.get(),
          systemMode: config.systemMode.get(),
          llmProxy: config.llmProxy.get(),
        })
      } catch {
        return { enabled: false, systemMode: 'env', llmProxy: [] }
      }
    }

  function installLayer(policy: ResolvedConfig): ActiveLayer {
    const systemDispatcher =
      internals.createSystemDispatcher?.(policy.systemMode)
      ?? withUndiciErrorListener(
        policy.systemMode === 'env' ? new undici.EnvHttpProxyAgent() : new undici.Agent(),
      )
    const router = createProxyRouterDispatcher(policy.llmProxy, {
      systemDispatcher,
      proxyFactory: internals.createProxyDispatcher
        ?? ((proxyUrl) => withUndiciErrorListener(new undici.ProxyAgent(proxyUrl))),
      prober: internals.prober ?? probeViaProxy,
      logger: (level, message) => {
        // Cordis' LoggerService methods go through `this` (they resolve the
        // named logger via `(this as any)()`), so they MUST be invoked with
        // the logger as receiver — detaching them as `(logger.warn ?? …)?.()`
        // throws `TypeError: this is not a function` on a real host. Use
        // `%s` so a `%` in a URL can never be eaten by printf-style
        // formatting, and never let a logging failure break routing.
        try {
          const logger = ctx.logger as unknown as
            | { info?: unknown; warn?: unknown; error?: unknown }
            | undefined
          if (!logger) return
          const call = (fn: unknown): boolean => {
            if (typeof fn !== 'function') return false
            ;(fn as (format: string, text: string) => void).call(logger, '%s', message)
            return true
          }
          if (level === 'warn') {
            if (!call(logger.warn)) call(logger.error)
          } else if (!call(logger.info)) {
            call(logger.error)
          }
        } catch {
          // Best effort only.
        }
      },
    })
    return { router, globals: takeoverGlobals(router) }
  }

  function teardownLayer(layer: ActiveLayer): void {
    layer.globals.restore()
    // Non-blocking teardown: close() waits for in-flight requests to drain,
    // which would stall hot reloads behind long LLM streams. The globals are
    // already handed back above, so no new request reaches this router; let
    // it finish draining and closing in the background instead of awaiting.
    void layer.router.close().catch(() => {})
  }

  const ensureDisposeEffect = (): void => {
    if (effectRegistered) return
    effectRegistered = true
    ctx.effect(() => async () => {
      const current = active
      active = undefined
      if (current) teardownLayer(current)
    }, 'dsh-llm-proxy: restore global dispatcher/fetch and close proxies')
  }

  const rejudge = (failFast: boolean): void => {
    let policy: ResolvedConfig
    try {
      policy = resolveConfig({
        enabled: config.enabled.get(),
        systemMode: config.systemMode.get(),
        llmProxy: config.llmProxy.get(),
      })
    } catch (error) {
      if (failFast) throw error
      hostLogError(
        ctx,
        'dsh-llm-proxy: ignoring invalid settings update, keeping current routing: %s',
        error instanceof Error ? error.message : String(error),
      )
      return
    }
    // Settings events can announce writes whose resolved policy is identical
    // to the live one; rebuilding then would tear down and reinstall an
    // identical router for nothing. Skip when no resolved value changed.
    if (activePolicy !== undefined && deepEqualJson(policy, activePolicy)) return
    if (!policy.enabled) {
      const current = active
      active = undefined
      activePolicy = policy
      if (current) teardownLayer(current)
      ui?.refresh()
      return
    }
    let next: ActiveLayer
    try {
      next = installLayer(policy)
    } catch (error) {
      if (failFast) throw error
      hostLogError(ctx, 'dsh-llm-proxy: failed to rebuild routing, keeping current routing: %o', error)
      return
    }
    const previous = active
    active = next
    activePolicy = policy
    ensureDisposeEffect()
    if (previous) teardownLayer(previous)
    ui?.refresh()
  }

  // Start immediately with the resolved entry config so the plugin works even
  // on hosts that never mount a settings service; when the service is
  // present, settings edits arrive as in-place reference swaps announced by
  // the document-updated event, and subsequent edits hot-publish here.
  rejudge(true)
  ui = mountUiSurface({ ctx, getSnapshot: getUiSnapshot })
  if (ui.active) {
    const mountedUi = ui
    ctx.effect(() => () => {
      mountedUi.dispose()
    }, 'dsh-llm-proxy: dispose ui surface')
  }
  // Optional-settings consumer wiring. dsh-settings 0.1.7 deleted
  // SettingsProvider/installSection: the plugin's static Config schema
  // (attached to this function below) is the declaration, volatile-only
  // edits land in the references without a remount, and the settings service
  // announces them per entry id. The ctx.inject keeps the listener dormant on
  // hosts that never mount a settings service; mixed (volatile+ordinary)
  // edits remount the plugin instead, rerunning apply() from the top.
  ctx.inject(['settings'], (sctx) => {
    sctx.on('settings/document-updated', (ns) => {
      if (ns !== ENTRY_ID) return
      rejudge(false)
    })
  })
  // Optional `/llm-proxy [ui]` command: opens the Tier-A panel when
  // `ctx.uiSurface` is active, or returns a redacted text summary otherwise.
  ctx.inject(['commands'], (cctx) => {
    const host = cctx as unknown as {
      get?(name: string): unknown
      commands?: { register?: (def: unknown) => unknown }
      effect?: (factory: () => unknown, label?: string) => unknown
    }
    let commands: { register?: (def: unknown) => unknown } | undefined
    try {
      commands = (host.get?.('commands') ?? host.commands) as { register?: (def: unknown) => unknown } | undefined
    } catch {
      return
    }
    if (!commands || typeof commands.register !== 'function') return
    const register = () => commands!.register!({
      name: 'llm-proxy',
      description: 'Show LLM Proxy status and routing rules panel',
      input: { hint: '[ui]' },
      handler: async (invocation: { rawInput?: string }) => {
        const raw = (invocation.rawInput ?? '').trim().toLowerCase()
        if (raw === '' || raw === 'ui' || raw === 'panel') {
          if (ui?.active) {
            ui.openPanel()
            return { kind: 'success', text: 'Opened LLM Proxy panel.' }
          }
          return { kind: 'success', text: formatProxySummary(getUiSnapshot()) }
        }
        return { kind: 'error', text: `Unknown subcommand "${raw}". Usage: /llm-proxy [ui]` }
      },
    })
    try {
      if (typeof host.effect === 'function') {
        host.effect(register, 'dsh-llm-proxy: /llm-proxy command')
      } else {
        register()
      }
    } catch {
      // Optional command registration must never disrupt proxy routing.
    }
  })
}, { Config })
