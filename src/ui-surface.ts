/**
 * Optional Tier-A declarative UI integration for `ctx.uiSurface` (ADR-0015).
 *
 * Zero new runtime dependencies: uses structural typing only so headless, web,
 * Feishu, and `dsh-tui-pi` hosts remain completely unaffected. When
 * `ctx.uiSurface` is absent, `mountUiSurface()` returns a safe no-op handle.
 *
 * All proxy URLs and candidate/probe URLs are redacted via `redactProxyUrl`
 * before rendering so credentials never leak into UI blocks or summaries.
 *
 * @module @aiwayds/dsh-llm-proxy/ui-surface
 */

import { redactProxyUrl } from './probe.ts'
import type { LlmProxyEntry } from './router.ts'

export type UiTone = 'base' | 'muted' | 'accent' | 'success' | 'warning' | 'danger' | 'code'

export interface UiDisposable {
  dispose(): void
}

export interface UiActionSpec {
  readonly id: string
  readonly label: string
  readonly tone?: 'primary' | 'ghost' | 'danger'
}

export interface UiStatusSpec {
  readonly id: string
  readonly text: string
  readonly tone?: UiTone
  readonly priority?: number
  readonly align?: 'left' | 'right'
}

export type UiBlockSpec =
  | { readonly type: 'text'; readonly text: string; readonly tone?: UiTone; readonly bold?: boolean }
  | { readonly type: 'badges'; readonly items: readonly { readonly label: string; readonly tone?: UiTone }[] }
  | { readonly type: 'kv'; readonly rows: readonly { readonly key: string; readonly value: string; readonly tone?: UiTone }[] }
  | { readonly type: 'progress'; readonly label?: string; readonly done: number; readonly total: number; readonly detail?: string }
  | { readonly type: 'table'; readonly columns: readonly string[]; readonly rows: readonly (readonly string[])[] }
  | { readonly type: 'tabs'; readonly activeId?: string; readonly tabs: readonly { readonly id: string; readonly title: string; readonly body: readonly UiBlockSpec[] }[] }

export interface UiPanelRegistration {
  readonly id: string
  readonly title: string
  readonly size?: 'medium' | 'large' | 'xlarge' | 'full'
  readonly blocks?: readonly UiBlockSpec[]
  readonly actions?: readonly UiActionSpec[]
  onAction?(actionId: string, payload?: unknown, sessionId?: string): unknown | Promise<unknown>
}

export interface UiSurfaceLike {
  forPlugin?(pluginId: string): UiSurfaceLike
  registerStatus(def: UiStatusSpec): UiDisposable
  registerPanel(def: UiPanelRegistration): UiDisposable
  openPanel(panelId: string, params?: Record<string, unknown>): void
  updatePanel(panelId: string, patch: { title?: string; blocks?: readonly UiBlockSpec[]; actions?: readonly UiActionSpec[] }): void
  toast(message: string, tone?: UiTone): void
}

export interface ProxyUiSnapshot {
  readonly enabled: boolean
  readonly systemMode: 'env' | 'off'
  readonly llmProxy: readonly LlmProxyEntry[]
}

export interface MountedUiSurface {
  readonly active: boolean
  refresh(): void
  openPanel(): void
  dispose(): void
}

const PLUGIN_ID = '@aiwayds/dsh-llm-proxy'
const PANEL_ID = 'overview'
const STATUS_ID = 'proxy'

function readEnvProxy(env: NodeJS.ProcessEnv, upper: string, lower: string): string | undefined {
  const value = env[upper] ?? env[lower]
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function formatEnvProxyValue(
  env: NodeJS.ProcessEnv,
  upper: string,
  lower: string,
  systemMode: 'env' | 'off',
  redact: boolean,
): { value: string; tone: UiTone } {
  const raw = readEnvProxy(env, upper, lower)
  if (!raw) return { value: '(unset)', tone: 'muted' }
  const safe = redact ? redactProxyUrl(raw) : raw
  if (systemMode === 'off') return { value: `${safe} (ignored)`, tone: 'muted' }
  return { value: safe, tone: 'code' }
}

/** Probe for an optional `ctx.uiSurface` service without declaring a hard inject. */
export function resolveUiSurface(ctx: unknown): UiSurfaceLike | undefined {
  if (ctx === null || typeof ctx !== 'object') return undefined
  const host = ctx as { get?(name: string): unknown; uiSurface?: unknown }
  let candidate: unknown
  try {
    candidate = host.get?.('uiSurface')
  } catch {
    candidate = undefined
  }
  if (candidate === undefined) {
    try {
      candidate = host.uiSurface
    } catch {
      candidate = undefined
    }
  }
  if (candidate === null || typeof candidate !== 'object') return undefined
  const svc = candidate as Partial<UiSurfaceLike>
  if (
    typeof svc.registerStatus !== 'function' ||
    typeof svc.registerPanel !== 'function' ||
    typeof svc.openPanel !== 'function' ||
    typeof svc.updatePanel !== 'function'
  ) {
    return undefined
  }
  if (typeof svc.forPlugin === 'function') {
    const scoped = svc.forPlugin(PLUGIN_ID)
    if (scoped && typeof scoped === 'object') return scoped
  }
  return svc as UiSurfaceLike
}

/** Build the compact right-aligned status pill for active proxy state. */
export function buildProxyStatusSpec(snapshot: ProxyUiSnapshot): UiStatusSpec {
  const ruleCount = snapshot.llmProxy.length
  if (!snapshot.enabled) {
    return {
      id: STATUS_ID,
      text: 'proxy off',
      tone: 'muted',
      priority: 5,
      align: 'right',
    }
  }
  const text = ruleCount === 0
    ? `proxy · ${snapshot.systemMode === 'env' ? 'sys' : 'direct'}`
    : `proxy · ${ruleCount} ${ruleCount === 1 ? 'rule' : 'rules'}`
  const tone: UiTone = ruleCount > 0 ? 'success' : (snapshot.systemMode === 'env' ? 'accent' : 'muted')
  return {
    id: STATUS_ID,
    text,
    tone,
    priority: 5,
    align: 'right',
  }
}

/** Build declarative `UiBlock` content for the LLM Proxy overview panel. */
export function buildProxyPanelBlocks(
  snapshot: ProxyUiSnapshot,
  env: NodeJS.ProcessEnv = process.env,
): UiBlockSpec[] {
  const ruleCount = snapshot.llmProxy.length
  const httpsProxy = formatEnvProxyValue(env, 'HTTPS_PROXY', 'https_proxy', snapshot.systemMode, true)
  const httpProxy = formatEnvProxyValue(env, 'HTTP_PROXY', 'http_proxy', snapshot.systemMode, true)
  const allProxy = formatEnvProxyValue(env, 'ALL_PROXY', 'all_proxy', snapshot.systemMode, true)
  const noProxy = formatEnvProxyValue(env, 'NO_PROXY', 'no_proxy', snapshot.systemMode, false)

  const blocks: UiBlockSpec[] = [
    {
      type: 'badges',
      items: [
        { label: snapshot.enabled ? 'Enabled' : 'Disabled', tone: snapshot.enabled ? 'success' : 'muted' },
        { label: `System: ${snapshot.systemMode}`, tone: snapshot.systemMode === 'env' ? 'accent' : 'muted' },
        { label: `${ruleCount} ${ruleCount === 1 ? 'rule' : 'rules'}`, tone: ruleCount > 0 ? 'accent' : 'muted' },
      ],
    },
    {
      type: 'kv',
      rows: [
        { key: 'Status', value: snapshot.enabled ? 'active' : 'disabled', tone: snapshot.enabled ? 'success' : 'muted' },
        { key: 'System Mode', value: snapshot.systemMode },
        { key: 'HTTPS_PROXY', value: httpsProxy.value, tone: httpsProxy.tone },
        { key: 'HTTP_PROXY', value: httpProxy.value, tone: httpProxy.tone },
        { key: 'ALL_PROXY', value: allProxy.value, tone: allProxy.tone },
        { key: 'NO_PROXY', value: noProxy.value, tone: noProxy.tone },
        { key: 'Routing Rules', value: String(ruleCount) },
      ],
    },
  ]

  if (ruleCount > 0) {
    blocks.push({
      type: 'table',
      columns: ['Match', 'Proxy', 'Candidates', 'Probe'],
      rows: snapshot.llmProxy.map((entry) => {
        const candidates = entry.proxyCandidates && entry.proxyCandidates.length > 0
          ? entry.proxyCandidates.map(redactProxyUrl).join(', ')
          : '-'
        const probe = entry.probe
          ? (entry.probeUrl ? `on (${redactProxyUrl(entry.probeUrl)})` : 'on')
          : 'off'
        return [
          entry.match,
          redactProxyUrl(entry.proxy),
          candidates,
          probe,
        ]
      }),
    })
  } else {
    blocks.push({
      type: 'text',
      text: 'No LLM proxy routing rules configured.',
      tone: 'muted',
    })
  }

  return blocks
}

/** Build a redacted plain-text fallback summary when `ctx.uiSurface` is absent. */
export function formatProxySummary(
  snapshot: ProxyUiSnapshot,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const lines = [
    `LLM Proxy: ${snapshot.enabled ? 'enabled' : 'disabled'} (systemMode=${snapshot.systemMode}, rules=${snapshot.llmProxy.length})`,
  ]
  const httpsProxy = readEnvProxy(env, 'HTTPS_PROXY', 'https_proxy')
  const httpProxy = readEnvProxy(env, 'HTTP_PROXY', 'http_proxy')
  const allProxy = readEnvProxy(env, 'ALL_PROXY', 'all_proxy')
  const noProxy = readEnvProxy(env, 'NO_PROXY', 'no_proxy')
  if (httpsProxy) lines.push(`- HTTPS_PROXY: ${redactProxyUrl(httpsProxy)}`)
  if (httpProxy) lines.push(`- HTTP_PROXY: ${redactProxyUrl(httpProxy)}`)
  if (allProxy) lines.push(`- ALL_PROXY: ${redactProxyUrl(allProxy)}`)
  if (noProxy) lines.push(`- NO_PROXY: ${noProxy}`)
  for (const entry of snapshot.llmProxy) {
    const extra = entry.proxyCandidates && entry.proxyCandidates.length > 0
      ? ` (candidates: ${entry.proxyCandidates.map(redactProxyUrl).join(', ')})`
      : ''
    const probe = entry.probe ? ' [probe]' : ''
    lines.push(`- ${entry.match} -> ${redactProxyUrl(entry.proxy)}${extra}${probe}`)
  }
  return lines.join('\n')
}

const NOOP_SURFACE: MountedUiSurface = Object.freeze({
  active: false,
  refresh() {},
  openPanel() {},
  dispose() {},
})

/**
 * Mount the status pill and overview panel when `ctx.uiSurface` exists.
 * Always fails open: any host UI error is swallowed so proxy routing never breaks.
 */
export function mountUiSurface(options: {
  ctx: unknown
  getSnapshot: () => ProxyUiSnapshot
  env?: NodeJS.ProcessEnv
}): MountedUiSurface {
  const surface = resolveUiSurface(options.ctx)
  if (!surface) return NOOP_SURFACE

  const env = options.env ?? process.env
  let statusHandle: UiDisposable | undefined
  let panelHandle: UiDisposable | undefined
  let disposed = false

  const readSnapshot = (): ProxyUiSnapshot => {
    try {
      return options.getSnapshot()
    } catch {
      return { enabled: false, systemMode: 'env', llmProxy: [] }
    }
  }

  const refresh = (): void => {
    if (disposed) return
    try {
      const snapshot = readSnapshot()
      statusHandle?.dispose()
      statusHandle = surface.registerStatus(buildProxyStatusSpec(snapshot))
      surface.updatePanel(PANEL_ID, {
        blocks: buildProxyPanelBlocks(snapshot, env),
      })
    } catch {
      // UI refresh must never interfere with proxy routing.
    }
  }

  try {
    const snapshot = readSnapshot()
    statusHandle = surface.registerStatus(buildProxyStatusSpec(snapshot))
    panelHandle = surface.registerPanel({
      id: PANEL_ID,
      title: 'LLM Proxy',
      size: 'large',
      blocks: buildProxyPanelBlocks(snapshot, env),
      actions: [{ id: 'refresh', label: 'Refresh', tone: 'primary' }],
      onAction(actionId) {
        if (actionId === 'refresh') {
          refresh()
          return { refreshed: true }
        }
        return { ignored: actionId }
      },
    })
  } catch {
    statusHandle?.dispose()
    panelHandle?.dispose()
    return NOOP_SURFACE
  }

  return {
    active: true,
    refresh,
    openPanel() {
      if (disposed) return
      refresh()
      try {
        surface.openPanel(PANEL_ID)
      } catch {
        // Ignore host open errors.
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      statusHandle?.dispose()
      panelHandle?.dispose()
    },
  }
}
