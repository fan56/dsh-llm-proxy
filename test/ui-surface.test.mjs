import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply, Config } from '../lib/index.js'
import {
  buildProxyPanelBlocks,
  buildProxyStatusSpec,
  formatProxySummary,
  mountUiSurface,
  resolveUiSurface,
} from '../lib/ui-surface.js'

function makeStubSurface() {
  const statuses = new Map()
  const panels = new Map()
  const opened = []
  let disposed = 0
  const surface = {
    registerStatus(def) {
      statuses.set(def.id, def)
      return {
        dispose() {
          statuses.delete(def.id)
          disposed += 1
        },
      }
    },
    registerPanel(def) {
      panels.set(def.id, def)
      return {
        dispose() {
          panels.delete(def.id)
          disposed += 1
        },
      }
    },
    openPanel(panelId) {
      opened.push(panelId)
    },
    updatePanel(panelId, patch) {
      const prev = panels.get(panelId)
      if (!prev) return
      panels.set(panelId, { ...prev, ...patch })
    },
    toast() {},
  }
  return { surface, statuses, panels, opened, getDisposed: () => disposed }
}

function makeFakeCtx({ surface, initial = {} } = {}) {
  const factories = []
  const listeners = []
  const commands = []
  const values = { enabled: true, systemMode: 'env', llmProxy: [], ...initial }
  const config = {
    enabled: { get: () => values.enabled },
    systemMode: { get: () => values.systemMode },
    llmProxy: { get: () => values.llmProxy },
  }
  const commandService = {
    register(def) {
      commands.push(def)
      return () => {}
    },
  }
  const ctx = {
    factories,
    listeners,
    commands: commandService,
    registeredCommands: commands,
    values,
    config,
    get(name) {
      if (name === 'uiSurface') return surface
      if (name === 'commands') return commandService
      return undefined
    },
    effect(factory, label) {
      factories.push({ factory, label })
    },
    inject(names, callback) {
      if (names.length === 1 && names[0] === 'settings') {
        callback({
          effect: (factory, label) => ctx.effect(factory, label),
          on(event, cb) {
            if (event === 'settings/document-updated') listeners.push(cb)
          },
        })
        return
      }
      if (names.length === 1 && names[0] === 'commands') {
        callback({
          get: (name) => (name === 'commands' ? commandService : undefined),
          commands: commandService,
          // Mirror real Cordis: ctx.effect invokes the factory immediately and stores its disposer.
          effect: (factory, label) => {
            const dispose = factory()
            factories.push({ factory: () => dispose, label })
          },
        })
      }
    },
    skills: {
      registerProvider() {
        return () => {}
      },
    },
    publishSection(section, ns = 'dsh-llm-proxy') {
      Object.assign(values, section)
      for (const cb of [...listeners]) cb(ns, 1)
    },
  }
  return ctx
}

async function disposeAll(ctx) {
  for (const entry of [...ctx.factories].reverse()) {
    const fn = entry.factory()
    if (typeof fn === 'function') await fn()
  }
}

test('resolveUiSurface guards Cordis 4 direct property access and scopes via forPlugin', () => {
  const throwingCtx = {
    get() {
      return undefined
    },
    get uiSurface() {
      throw new Error('cannot get property "uiSurface" without inject')
    },
  }
  assert.equal(resolveUiSurface(throwingCtx), undefined)
  assert.equal(resolveUiSurface(null), undefined)
  assert.equal(resolveUiSurface({}), undefined)

  const seen = []
  const base = makeStubSurface().surface
  const scoped = makeStubSurface().surface
  base.forPlugin = (pluginId) => {
    seen.push(pluginId)
    return scoped
  }
  const resolved = resolveUiSurface({
    get(name) {
      return name === 'uiSurface' ? base : undefined
    },
  })
  assert.equal(resolved, scoped)
  assert.deepEqual(seen, ['@aiwayds/dsh-llm-proxy'])
})

test('mountUiSurface returns a safe no-op handle when ctx.uiSurface is absent', () => {
  const handle = mountUiSurface({
    ctx: {},
    getSnapshot: () => ({ enabled: true, systemMode: 'env', llmProxy: [] }),
  })
  assert.equal(handle.active, false)
  assert.doesNotThrow(() => handle.refresh())
  assert.doesNotThrow(() => handle.openPanel())
  assert.doesNotThrow(() => handle.dispose())
})

test('status spec and panel blocks redact credentials and handle empty/disabled states', () => {
  const disabledStatus = buildProxyStatusSpec({ enabled: false, systemMode: 'env', llmProxy: [] })
  assert.equal(disabledStatus.id, 'proxy')
  assert.equal(disabledStatus.text, 'proxy off')
  assert.equal(disabledStatus.tone, 'muted')

  const emptyStatus = buildProxyStatusSpec({ enabled: true, systemMode: 'env', llmProxy: [] })
  assert.equal(emptyStatus.text, 'proxy · sys')
  assert.equal(emptyStatus.tone, 'accent')

  const singleStatus = buildProxyStatusSpec({
    enabled: true,
    systemMode: 'env',
    llmProxy: [{ match: 'api.openai.com', proxy: 'http://127.0.0.1:7890' }],
  })
  assert.equal(singleStatus.text, 'proxy · 1 rule')
  assert.equal(singleStatus.tone, 'success')

  const emptyBlocks = buildProxyPanelBlocks(
    { enabled: true, systemMode: 'off', llmProxy: [] },
    { HTTPS_PROXY: 'http://user:s3cr3t@proxy.corp:8080' },
  )
  const emptyKv = emptyBlocks.find((b) => b.type === 'kv')
  assert.ok(emptyKv)
  const httpsRow = emptyKv.rows.find((r) => r.key === 'HTTPS_PROXY')
  assert.equal(httpsRow.value, 'http://***:***@proxy.corp:8080 (ignored)')
  assert.equal(emptyBlocks.some((b) => b.type === 'table'), false)
  assert.ok(emptyBlocks.some((b) => b.type === 'text' && /No LLM proxy routing rules/.test(b.text)))

  const snapshot = {
    enabled: true,
    systemMode: 'env',
    llmProxy: [
      {
        match: 'api.openai.com',
        proxy: 'http://alice:hunter2@127.0.0.1:7890',
        proxyCandidates: ['http://bob:pw@127.0.0.1:7891', 'http://127.0.0.1:7892'],
        probe: true,
        probeUrl: 'https://user:pass@api.openai.com/v1/models',
      },
    ],
  }
  const env = {
    HTTPS_PROXY: 'http://envuser:envpass@corp-proxy:3128',
    HTTP_PROXY: 'http://tok@corp-proxy:3128',
    NO_PROXY: 'localhost,127.0.0.1',
  }
  const blocks = buildProxyPanelBlocks(snapshot, env)
  const serialized = JSON.stringify(blocks)
  for (const secret of ['alice', 'hunter2', 'bob', 'pw', 'envuser', 'envpass', 'tok', 'user:pass']) {
    assert.equal(serialized.includes(secret), false, `secret "${secret}" leaked in panel blocks`)
  }
  const table = blocks.find((b) => b.type === 'table')
  assert.ok(table)
  assert.equal(table.rows.length, 1)
  assert.equal(table.rows[0][0], 'api.openai.com')
  assert.equal(table.rows[0][1], 'http://***:***@127.0.0.1:7890')
  assert.equal(table.rows[0][2], 'http://***:***@127.0.0.1:7891, http://127.0.0.1:7892')
  assert.equal(table.rows[0][3], 'on (https://***:***@api.openai.com/v1/models)')

  const summary = formatProxySummary(snapshot, env)
  for (const secret of ['alice', 'hunter2', 'bob', 'pw', 'envuser', 'envpass', 'tok']) {
    assert.equal(summary.includes(secret), false, `secret "${secret}" leaked in summary`)
  }
  assert.match(summary, /api\.openai\.com/)
})

test('refresh action updates status and panel blocks, and unknown actions are ignored', () => {
  const stub = makeStubSurface()
  let snapshot = {
    enabled: true,
    systemMode: 'env',
    llmProxy: [],
  }
  const handle = mountUiSurface({
    ctx: { get: (name) => (name === 'uiSurface' ? stub.surface : undefined) },
    getSnapshot: () => snapshot,
    env: {},
  })
  assert.equal(handle.active, true)
  assert.equal(stub.statuses.get('proxy').text, 'proxy · sys')
  assert.equal(stub.panels.get('overview').title, 'LLM Proxy')

  snapshot = {
    enabled: true,
    systemMode: 'env',
    llmProxy: [
      { match: 'api.anthropic.com', proxy: 'http://u:p@127.0.0.1:7890' },
      { match: 'api.openai.com', proxy: 'http://127.0.0.1:7891' },
    ],
  }
  const panel = stub.panels.get('overview')
  assert.deepEqual(panel.onAction('refresh'), { refreshed: true })
  assert.equal(stub.statuses.get('proxy').text, 'proxy · 2 rules')
  const table = stub.panels.get('overview').blocks.find((b) => b.type === 'table')
  assert.ok(table)
  assert.equal(table.rows.length, 2)
  assert.equal(table.rows[0][1], 'http://***:***@127.0.0.1:7890')
  assert.deepEqual(panel.onAction('other'), { ignored: 'other' })

  handle.openPanel()
  assert.deepEqual(stub.opened, ['overview'])

  handle.dispose()
  assert.equal(stub.statuses.size, 0)
  assert.equal(stub.panels.size, 0)
  assert.ok(stub.getDisposed() >= 2)
})

test('mountUiSurface fails open when host throws on registerPanel', () => {
  let statusDisposed = false
  const handle = mountUiSurface({
    ctx: {
      uiSurface: {
        registerStatus() {
          return {
            dispose() {
              statusDisposed = true
            },
          }
        },
        registerPanel() {
          throw new Error('ui boom')
        },
        openPanel() {},
        updatePanel() {},
        toast() {},
      },
    },
    getSnapshot: () => ({ enabled: true, systemMode: 'env', llmProxy: [] }),
  })
  assert.equal(handle.active, false)
  assert.equal(statusDisposed, true)
})

test('apply() mounts uiSurface, refreshes on settings update, handles /llm-proxy ui, and disposes cleanly', async () => {
  const stub = makeStubSurface()
  const ctx = makeFakeCtx({
    surface: stub.surface,
    initial: {
      enabled: true,
      systemMode: 'env',
      llmProxy: [{ match: 'api.example.com', proxy: 'http://user:pass@127.0.0.1:7890' }],
    },
  })
  try {
    apply(ctx, ctx.config)
    assert.equal(stub.statuses.get('proxy').text, 'proxy · 1 rule')
    assert.equal(stub.panels.get('overview').title, 'LLM Proxy')

    ctx.publishSection({
      llmProxy: [
        { match: 'api.example.com', proxy: 'http://user:pass@127.0.0.1:7890' },
        { match: 'api.other.com', proxy: 'http://127.0.0.1:7891' },
      ],
    })
    assert.equal(stub.statuses.get('proxy').text, 'proxy · 2 rules')

    const cmd = ctx.registeredCommands.find((c) => c.name === 'llm-proxy')
    assert.ok(cmd)
    const openRes = await cmd.handler({ rawInput: 'ui' })
    assert.equal(openRes.kind, 'success')
    assert.deepEqual(stub.opened, ['overview'])

    const badRes = await cmd.handler({ rawInput: 'bogus' })
    assert.equal(badRes.kind, 'error')
  } finally {
    await disposeAll(ctx)
  }
  assert.equal(stub.statuses.size, 0)
  assert.equal(stub.panels.size, 0)
})

test('without ctx.uiSurface, /llm-proxy ui degrades to redacted text summary', async () => {
  const ctx = makeFakeCtx({
    surface: undefined,
    initial: {
      enabled: true,
      systemMode: 'env',
      llmProxy: [{ match: 'api.example.com', proxy: 'http://alice:secret@127.0.0.1:7890' }],
    },
  })
  try {
    apply(ctx, ctx.config)
    const cmd = ctx.registeredCommands.find((c) => c.name === 'llm-proxy')
    assert.ok(cmd)
    const res = await cmd.handler({ rawInput: 'ui' })
    assert.equal(res.kind, 'success')
    assert.match(res.text, /LLM Proxy: enabled/)
    assert.match(res.text, /api\.example\.com/)
    assert.equal(res.text.includes('secret'), false)
    assert.equal(res.text.includes('alice'), false)
  } finally {
    await disposeAll(ctx)
  }
})
