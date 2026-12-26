# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Switch license from Apache-2.0 to Apache 2.0-NC (source-available, No Claude exclusion; see LICENSE).

## [0.10.8] - 2026-12-23

### Added
- **Optional Tier-A `ctx.uiSurface` integration (ADR-0015)** (`src/ui-surface.ts`):
  - Zero new runtime dependencies; structural typing only with `forPlugin('@aiwayds/dsh-llm-proxy')` scoping and guarded Cordis 4 direct property access.
  - Right-aligned status pill (`proxy`) showing enabled/rule count state.
  - Overview panel (`overview`, title `LLM Proxy`) displaying system proxy env settings (`HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`/`NO_PROXY`) and `llmProxy` routing rules (kv + table) with a `refresh` action.
  - All proxy URLs, candidate URLs, and probe URLs are redacted before rendering.
  - Optional `/llm-proxy [ui]` command registered via `ctx.inject(['commands'], ...)` opens the panel when active, or returns a redacted plain-text summary otherwise.
  - Safe no-op handle when `ctx.uiSurface` is absent; clean dispose on unload.
  - Unit tests in `test/ui-surface.test.mjs` wired into `npm test`.

## 0.10.4 (2026-12-15)

### Changed
- **0.3.0-rc.2 wave**: devDependencies exact pins `0.3.0-rc.1` -> `0.3.0-rc.2`; peer ranges unchanged; CI/release host pins and canary PIN moved to `0.3.0-rc.2`; lockfile regenerated from origin/main for the rc.2 closure. Zero runtime/code changes.


## [0.10.2] - 2026-12-10

### Changed

- 0.10.1 内容不变，改为经 GitHub Actions（tag 触发）发布以带 npm provenance；0.9.0–0.10.1 为本地直发，无 provenance。

## [0.10.1] - 2026-12-10

### Fixed

- **Two hot-probe regression tests in 0.10.0 did not actually bind the fixes they claimed to guard.** Review of the pre-change baseline found that (a) the down-state re-probe-storm test passed on the unfixed `router.ts` because it dispatched its "late" requests only after the entry was already down, so they took the system-dispatcher branch and never reached the probe-wrapped handler; and (b) the real-Cordis-logger test patched `logger.warn`/`logger.info` and asserted `typeof this === 'function'`, which also holds for a detached call in sloppy mode. The first test now dispatches all in-flight requests while the entry is up, holds their handlers, and fails them after `down=true` — a mutation removing the `!force && health.down` guard makes it fail (2 probes instead of 1). The second now collects from a real `ctx.logger.exporter()` sink — a mutation restoring the detached call makes it fail because no warn/info message is ever delivered. 0.10.0's production fixes are unchanged; only the tests (and this release note) differ.

## [0.10.0] - 2026-12-10

### Fixed

- **Hot-probe logger detached from its Cordis receiver (blocking).** `ctx.logger.warn/info` are Cordis `LoggerService` prototype methods that call `this()`; detaching them threw `TypeError: this is not a function` on a real host on the first probe failure/recovery, and the unhandled rejection from `#runProbe` could crash the process. Logs now invoke the methods with the logger as receiver, use `%s` so URLs with `%` cannot be eaten by printf formatting, and `router.#log()` swallows a throwing sink. Verified with a real `Context` + real `ctx.logger` (`test/probe-real.test.mjs`).
- **Probe timeout did not bound HTTPS CONNECT/TLS hangs (blocking).** Undici 8.9.0 ignores the request `AbortSignal` while a CONNECT/TLS handshake is pending and its connect timers have ~500ms resolution; a proxy that accepts TCP then black-holes the tunnel could pin `probeTimeoutMs` for 10s–300s and block candidate failover/recovery. `probeViaProxy` now uses a fresh single-use `ProxyAgent` per probe and owns an independent deadline that calls `agent.destroy()` (the reliable kill-switch), racing it against the request so every phase — TCP, CONNECT, TLS, heads — is bounded. Verified with real local TCP stubs for dead port, CONNECT hang, TLS hang, and an HTTP 503 through a working forward proxy (`test/probe-real.test.mjs`).
- **Down-state in-flight failures caused re-probe storms.** Late transport errors from requests issued before the entry went down bypassed `probeIntervalMs` and repeatedly retriggered the probe. `#triggerProbe` now ignores non-forced triggers while down; recovery is paced solely by the interval timer.
- **Dual-stack `AggregateError` hid connection failures.** `isProbeTriggerError` now walks `cause` and `AggregateError.errors` breadth-first with a cycle guard, recognizes proxy tunnel 5xx rejections and the missing `ECONNABORTED` / `UND_ERR_PRX_CONN` codes, and excludes messages that merely quote an HTTP 4xx/5xx status (408/504/…) from the timeout-text fallback.
- **False-green tests and missing real-chain coverage.** Rewrote the tautological in-flight/close assertion, made the cooldown-vs-interval test distinguish the two, added real undici ProxyAgent + real Cordis logger integration tests, and added `test/probe-regress.test.mjs` with 8 targeted regressions.
- **Candidate-chain / numeric / closed-router edge cases.** Candidate URLs are deduplicated; `validDuration` guards non-finite, non-positive, and overflowing durations in the programmatic router API; `dispatch()` after `close()` fails via `onResponseError` without minting a new `ProxyAgent`.
- **Unknown `llmProxy` entry keys silently ignored.** `resolveConfig` now rejects unknown keys at startup (e.g. a misspelled `probeCooldown`) instead of quietly falling back to defaults.
- **Misleading recovery/failover log wording (nit).** Switching back to the configured primary proxy now logs "back to primary proxy" instead of "to fallback proxy".

### Added

- `test/probe-regress.test.mjs` and `test/probe-real.test.mjs`, wired into `npm test` (58 → 71 tests), plus a standalone `hot-probe.html` explaining the repaired mechanism.

## [0.8.1] - 2026-11-13

### Fixed

- **The published package no longer ships an install lifecycle hook — `postinstall` was merged into the root `prepare` chain — so pnpm 11 updates stop failing with `ERR_PNPM_IGNORED_BUILDS` (see dsh-subagent-registry#10).** pnpm 11 defaults to `strictDepBuilds`: installing a dependency that declares an unapproved `preinstall`/`install`/`postinstall` exits non-zero, and the dsh host plugin manager rolls the update back — with the previous `postinstall` every update of this plugin failed that way. npm and pnpm never run `prepare` for registry dependencies, and pnpm's gate set is exactly those three install hooks, so the published manifest is now hook-free while dev closure linking still runs from the root `prepare` hook (`node scripts/link-dsh-closure.mjs && npm run build`). The linker's stand-down guard also exits when `INIT_CWD` is set and is not the repo root, covering npm's throwaway-clone `prepare` runs for git dependencies and subdirectory root installs.

### Changed

- **0.2.2-rc.2 wave**: devDeps `@deepseek-ai/dsh-scope`/`dsh-settings`/`dsh-skill` exact pins moved `0.2.2-rc.1` → `0.2.2-rc.2`; peer floors (`^4.0.4` / `^3.18.4` / `>=0.2.0-rc.2`) untouched — pre-flight `includePrerelease` already matches the new rc. `package-lock.json` regenerated against registry.npmjs.org (the repo `.npmrc` keeps `legacy-peer-deps=true` / `auto-install-peers=false`, so no shadow peer tower forms around the wave pins). CI's dsh install already resolves newest-of(latest/next) with a prerelease-aware compare (it adopts `dsh@0.2.2-rc.2` from `next` on its next run); publish.yml carries no host-closure step. Zero source changes (tsc check clean, 43 tests pass / 0 fail + packaged-install pass, real-host smoke boot PASS).
- **0.2.2-rc.1 wave**: devDeps `@deepseek-ai/dsh-scope`/`dsh-settings`/`dsh-skill` exact pins moved `0.2.1-rc.5` → `0.2.2-rc.1`; the dev-only `@deepseek-ai/cordis`/`@deepseek-ai/schemastery` pins moved `4.0.5`/`3.18.5` → `4.1.0`/`3.19.0` (the versions the 0.2.2-rc.1 host closure ships and peer-demands `~4.1.0`/`~3.19.0`); peer floors (`^4.0.4` / `^3.18.4` / `>=0.2.0-rc.2`) untouched — pre-flight `includePrerelease` already matches. `package-lock.json` regenerated against registry.npmjs.org. CI's dsh install already resolves newest-of(latest/next) with a prerelease-aware compare (it adopts 0.2.2-rc.1 on its next run). Zero source changes — the settings/skill/schemastery surface is unchanged in 0.2.2-rc.1 (tsc check clean, 43 tests pass / 0 fail + packaged-install pass against the 0.2.2-rc.1 closure, real-host smoke boot PASS).
- Add Apache-2.0 LICENSE file (package.json previously declared MIT without license text)

## [0.7.3] - 2026-10-20

### Fixed

- **npm-class profile installs no longer drag the old 0.2.0 companion tower on 0.2.1 hosts** — the `@deepseek-ai/dsh-settings` peer was the only `@deepseek-ai/*` peer without `optional: true` in `peerDependenciesMeta`, so npm 7+ auto-installed it (resolving to `0.2.0-rc.2`, the current stable dist-tag), whose exact `0.2.0-rc.2` dependencies (`dsh-brand`/`dsh-session`/`dsh-invariants`) then shadowed the host closure and got the bundled rows disabled by the 0.2.1 compat preflight ("1 required plugin did not activate" — caught by the dsh-subagent-registry weekly install suite, 2026-10-19 run). `dsh-settings` joins `cordis`/`dsh-skill`/`schemastery` as an optional peer: the host provides it, the declaration stays as the compat surface. No source changes.

## [0.7.2] - 2026-10-18

### Fixed

- **Fresh `npm install` of the published tarball resolves again** — the upstream 0.2.1-rc.1 companion wave (2026-10-16/17: `cordis-plugin-loader@1.0.6`, `schemastery@3.18.5`, both non-prerelease) floats into rc.2-based consumer trees via cordis's `^1.0.3` loader range and clashes with the exact `3.18.4`/`4.0.4` peers — npm ERESOLVE, the published package was uninstallable since 10-17. Peer ranges widen to `^4.0.4` / `^3.18.4` (devDeps stay pinned exact).
- **The publish gate's bare install is self-contained again** — `dsh-skill` loads its peer `@deepseek-ai/dsh-scope` at runtime, and under the family `.npmrc` (`legacy-peer-deps=true`) a plain `npm install` (what the publish gate runs) no longer auto-installs peers, so the gate died with `ERR_MODULE_NOT_FOUND` before publishing (main CI stayed green — its closure install provides the peer). `dsh-scope` is now declared in devDependencies, same shape as dsh-subagent-registry 0.14.0.

### Changed

- **0.2.1 wave verification**: devDeps `@deepseek-ai/dsh-settings`/`@deepseek-ai/dsh-skill` exact pins moved `0.2.0-rc.2` → `0.2.1-rc.2`; the dev-only `@deepseek-ai/cordis`/`@deepseek-ai/schemastery` pins moved `4.0.4`/`3.18.4` → `4.0.5`/`3.18.5` (the versions the rc.2 host closure ships, and what the rc.2 packages peer-demand); peer floors (`^4.0.4` / `^3.18.4` / `>=0.2.0-rc.2`) untouched. Added the family-standard `.npmrc` (`legacy-peer-deps=true`, same as dsh-topics-memory/dsh-vault). CI dsh install restored to newest-of(latest/next) runtime resolution (reverting the 2026-10-17 pin); publish.yml has no dsh-closure gate step. Zero source changes — tsc check clean, 43 tests pass / 0 fail against an isolated 0.2.1-rc.2 closure (`DSH_CLOSURE_DIR`), real-host smoke boot PASS.

## [0.7.1] - 2026-10-12

### Fixed

- **The published tarball is npm-installable** — `postinstall` runs `node scripts/link-dsh-closure.mjs`, but the `files` allow-list never shipped `scripts/`, so every non-link install (plugin manager, plain `npm install`) died in the lifecycle step with `MODULE_NOT_FOUND` — the same defect class as fan56/dsh-subagent-registry#2. `scripts/` now ships, and the linker's stand-down guard swapped the fragile marker check for `tsconfig.json` + `.git`. `test/packaged-install.test.mjs` packs, installs the tarball under npm with lifecycle scripts on, and asserts the linker stood down; the boot smoke installs via npm for the same reason and asserts the stand-down against the real host.

## [0.7.0] - 2026-09-29

### Changed

- **Raise dsh host floor to 0.2.0-rc.2**（peer 地板：`dsh-settings`/`dsh-skill` `>=0.2.0-rc.2`；dev 钉 exact `0.2.0-rc.2`；lockfile 对 registry.npmjs.org 全量重生成）。`@deepseek-ai/cordis` 4.0.4 / `@deepseek-ai/schemastery` 3.18.4 钉版保持不动；零源码改动。

- **tsconfig `paths` 钉住 cosmokit 类型身份**（dev-only）：0.2.0 闭包把 `@deepseek-ai/*` 嵌在 dsh 包自身 node_modules 内，Config/apply 导出类型里泄漏的 cosmokit 类型只能经该嵌套路径命名，declaration emit 报 TS2742；将 `@deepseek-ai/cosmokit` 映射到仓内闭包链接后产物 d.ts 可移植（与 0.1.7 闭包产出逐字节一致）。仅影响 tsc，运行时解析不变。

## [0.6.0] - 2026-09-24

### Changed

- **迁移 dsh 0.1.7 settings 体系**（peer 地板：`dsh-settings`/`dsh-skill` `>=0.1.7-rc.1`）。插件配置从 `SettingsProvider.installSection`（settings.yaml 命名空间段 + scope 分层）迁到插件 **static Config schema**（声明即注册）：`enabled`/`systemMode`/`llmProxy` 三字段全部 `.volatile()`——设置页可编辑且**免重启热生效**（volatile-only 写入不重挂插件，router 原地重建；解析值未变的写入自动跳过重建）。热更触发由旧 settings watcher 改为订阅 `settings/document-updated`（按 entry id `dsh-llm-proxy` 过滤）。

- **旧用户值自动迁移**：旧 settings.yaml `dsh-llm-proxy:` 段名与 bundle entry id 同名、三个键均为 volatile 字段，0.1.7 宿主启动时一次性导入 profile patch，存量用户值零手工迁移。

- **依赖钉点**：peer `@deepseek-ai/dsh-settings`/`@deepseek-ai/dsh-skill` 地板抬到 `>=0.1.7-rc.1`（宿主兼容预检据此拦截旧宿主装载）；dev 钉 exact `0.1.7-rc.1`；`@deepseek-ai/cordis` 4.0.2→4.0.4、`@deepseek-ai/schemastery` 3.18.2→3.18.4（volatile 支持随此线）。

- **dsh-skill 面零改动**：`BUNDLED_SKILL_RANK`/`SkillCandidate`/`SkillDefinition`/`SkillProvider` 导出与 0.1.5 一致；出站 HTTP 代理/LLM 分流机制不受 0.1.7 Messages 变更影响（不解析报文，已核实）。内置 skill 描述同步新配置入口表述（frontmatter 与代码常量成对更新）。

- Plugin Manager 展示元数据：新增 icon.svg 与 locale/{en,zh}.json（`meta.title`/`meta.description`，官方 readPluginMeta 约定），package.json 声明 `icon` 并将两者入包。

## [0.5.0] - 2026-09-11

### Changed

- **dsh 支持下限抬到 `>= 0.1.5-rc.2`**（peer floors：`dsh-settings` / `dsh-skill`；README 同步）。dev 闭包随 0.1.5-rc.2 线（0.1.5 是 rc.1 的纯版本重钉、代码零差异）。

## [0.4.2] - 2026-09-09

### Changed

- 内置 skill 改名：`dsh-llm-proxy` → `dsh-llm-proxy-config`（生态统一：配置/使用指南类 skill 一律以 `-config` 结尾）。skill 为进程内注册、无落盘状态——更新包并重启 dsh 即自动切换，旧斜杠名不再解析；手动安装副本的路径同步为 `~/.dsh/skills/dsh-llm-proxy-config`（README 已更新）。
## [0.4.1] - 2026-09-05

### Changed

- README 新增「卸载」一节：`dsh plugin remove` 命令与宿主自动清理范围（bundles 条目 + patch 层）；说明插件自身不在磁盘上留状态（无 fs 写入，环境变量只读不写，undici/fetch 接管的 dispose 对称且经 `test/dispose.test.mjs` 测试），唯一残留是手动安装的 skill（`~/.dsh/skills/dsh-llm-proxy` 与 `~/.agents/skills/` 条目），需手工删除。
- boot 冒烟（`scripts/smoke-boot.mjs`）新增卸载环节：boot 证明之后执行 `dsh plugin --profile smoke remove`，并断言组合树已回到 stock 形态（再次 `--dump-config` 中插件 id 消失）；同时补上缺失的 `smoke` npm script（`package.json`）。
