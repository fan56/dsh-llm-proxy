# Configuration and reference (dsh-llm-proxy)

Technical reference for dsh-llm-proxy: every config key, the `llmProxy` entry fields, match rules, hot-probe tuning, environment variables, legacy migration, runtime mechanics, troubleshooting and development notes. Facts match the remote `main` branch (verified 2026-12-22).

## Configuration entry point

Since dsh 0.1.7, plugin configuration = the plugin's declared static Config schema (declaration is registration). This plugin declares `enabled` / `systemMode` / `llmProxy` for entry **`dsh-llm-proxy`**, and **all three fields are `.volatile()`**:

- The host projects the schema into the settings-page form; user values land in the entry's `config:` block of the profile patch.
- Settings-page edits are **hot-applied without restart** (volatile-only writes never remount the plugin; the router is rebuilt in place). Writes whose resolved values are unchanged are skipped.
- The bundle entry config (the `config:` block on the `cordis.patch.yml` insert) remains the base layer; profile-patch / settings-page values override same-name keys.
- On hosts that never mount a settings service, the event subscription stays dormant and entry config still applies.

```yaml
# The profile's cordis.patch.yml (settings-page writes land here too):
- id: dsh-llm-proxy
  config:
    enabled: true                    # master switch, default true; false leaves globals untouched
    systemMode: env                  # 'env' (default, read env vars) | 'off' (direct, only llmProxy applies)
    llmProxy:                        # match list, first hit wins
      - match: "api.deepseek.org"    # exact host match (any port)
        proxy: "http://127.0.0.1:7890"
      - match: "*.volces.com"        # wildcard: volces.com itself + any subdomain
        proxy: "http://127.0.0.1:7891"
      - match: "https://api.openai.com"  # full origin exact match (case-insensitive)
        proxy: "http://127.0.0.1:7892"
```

> The entry id must be `dsh-llm-proxy` (the bundle patch insert id). A legacy settings.yaml section named anything else (e.g. `llm-proxy:`) is not migrated and silently does nothing.

Priority semantics:

```
llmProxy hit > SYSTEM proxy (env semantics) > direct
```

## Config keys

| Key | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Master switch; `false` leaves the global dispatcher / fetch untouched |
| `systemMode` | `"env"` | Fallback for traffic no `llmProxy` entry matches: `env` applies startup `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` / `NO_PROXY` (upper- and lowercase); `off` connects directly |
| `llmProxy` | `[]` | Ordered match list, first hit wins; entry fields below |

All three keys are volatile. Unknown top-level keys error at startup (never silently dropped).

## `llmProxy` entry fields

| Key | Default | Description |
| --- | --- | --- |
| `match` | required | Match pattern, rules below; empty string errors |
| `proxy` | required | Upstream proxy URL; only `http://` and `https://` |
| `probe` | off | Opt-in hot probing for this entry |
| `probeUrl` | derived from `match` | Probe target URL; http/https only; credentials not allowed; required explicitly when no URL can be derived from `match`, otherwise startup errors |
| `probeTimeoutMs` | `5000` | Probe budget per candidate, range [100, 60000] |
| `probeIntervalMs` | `30000` | Recovery re-probe interval while down, range [1000, 300000]; only governs the down state |
| `probeCooldownMs` | `30000` | Cooldown after a successful probe, range [1000, 300000]; only suppresses repeat triggers while up |
| `proxyCandidates` | none | Backup proxy URLs, probed in order and deduplicated; the first healthy one takes over the entry (runtime state only, config is never rewritten) |

Validation (startup and hot edits, fail-fast):

- Unknown entry keys error — a misspelled `probeCooldownMs` (`probeCooldown`) is never silently ignored.
- Out-of-range numbers, non-boolean `probe`, or `socks5://` and other unsupported schemas in `proxy` / `proxyCandidates` all error at startup.
- URLs in `proxy` / `probeUrl` / `proxyCandidates` are trimmed before validation.

## Match rules

| Pattern | Meaning |
| --- | --- |
| `api.example.com` | Exact host match, **any port** counts as a hit |
| `api.example.com:8443` | Host + explicit port must be equal (https default 443 / http default 80 are filled in for comparison) |
| `*.example.com` | `example.com` itself plus subdomains at any depth |
| `https://api.example.com` | Full origin exact match (scheme must match too) |

- All comparisons are case-insensitive and **purely lexical** (no DNS, no I/O).
- IDN hostnames are normalized to punycode on both sides (`中文.com` and `xn--fiq228c.com` are equivalent; pattern and origin are handled symmetrically).
- Implemented as a pure function (`src/match.ts`) with full unit tests.

## Proxy protocol restriction

undici `ProxyAgent` supports only **http:// and https://** upstream proxies. `socks5://` and similar schemas error at startup validation: **SOCKS is not supported**.

## Hot probing (optional, per entry)

When a proxy process exits, a port is taken or freed, or a CONNECT tunnel hangs, ordinary requests keep hitting the dead proxy until a human edits config or restarts. With `probe: true` on an entry, the plugin hot-probes on connect-class failures and reroutes temporarily — **no restart needed**:

**Triggers**: timeout / connect-class errors (`UND_ERR_CONNECT_TIMEOUT`, `UND_ERR_HEADERS_TIMEOUT`, `UND_ERR_BODY_TIMEOUT`, `UND_ERR_SOCKET`, `UND_ERR_PRX_CONN`, `UND_ERR_PRX_TIMEOUT`, `ETIMEDOUT`, `ECONNREFUSED`, `ECONNRESET`, `ECONNABORTED`, `EPIPE`, `EHOSTUNREACH`, `ENETUNREACH`, `ENOTFOUND`, `EAI_AGAIN`, walked through `cause` and `AggregateError.errors`), and a non-200 answer from the proxy to an HTTPS CONNECT. **Not triggers**: HTTP 4xx/5xx answered by the origin (including 408/504), even when the message text contains "timeout".

**How it works**:

1. A request through the entry's proxy fails with a trigger-class error → exactly **one** probe is started (a HEAD through the same proxy to `probeUrl`). Any HTTP response — even 401/403/5xx — proves the proxy path is healthy.
2. Probe success → routing unchanged, a `probeCooldownMs` cooldown starts so a flapping origin cannot spawn one probe per request; if the winner was a candidate, the entry switches to it and logs (a recovered primary wins back on the next probe run).
3. Probe failure → the entry is marked **down**: its traffic falls back to the system dispatcher (env semantics, or direct with `systemMode: off`) and re-probes every `probeIntervalMs`; a successful recovery switches back and logs. While down, late failures of requests issued before the entry went down do **not** retrigger probes.
4. Probes use a **single-use ProxyAgent** with its own independent deadline (`agent.destroy()` as the kill-switch), so even a black-holed HTTPS CONNECT/TLS fails within `probeTimeoutMs`; the candidate chain is deduplicated and probed in order with a per-candidate budget so candidates cannot starve each other.

A failing request only decides whether to probe; the probe verdict — not the failure — decides routing, so a single slow request never reroutes a healthy entry.

## Environment variables and the system proxy

- The plugin has **no dedicated environment variables**; system-proxy semantics come from a shared undici `EnvHttpProxyAgent` reading the **startup environment's** `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` / `NO_PROXY` (upper- and lowercase).
- Environment variables are **read-only**: the plugin never mutates `process.env.HTTP_PROXY` etc. — meaningless for an already-started process.
- Relation to the official `NODE_USE_ENV_PROXY` approach: an equivalent alternative — no variable to set, no restart, effective for new requests immediately, plus LLM traffic splitting.

## Legacy config migration

- On startup, a 0.1.7+ host imports legacy `settings.yaml` sections into the profile patch once, keyed by "section name = entry id". This plugin's old section name equals its entry id `dsh-llm-proxy`, and all three keys are volatile Config fields, so existing user values carry over with zero manual work; the old file is renamed to `settings.yaml.imported` by the host.
- A section named anything else (e.g. `llm-proxy:`) is not imported and silently does nothing.

## Runtime mechanics (implementation notes)

- At service start the plugin builds a custom undici routing dispatcher and `setGlobalDispatcher(router)`; the router's `dispatch()` splits by origin: hit → that entry's `ProxyAgent` (cached per URL); miss → the shared `EnvHttpProxyAgent` (or a direct `Agent` with `systemMode: off`).
- **`undici.install?.()` against version skew**: when Node's built-in fetch and npm undici skew, the bundled fetch consumes compressed responses through the npm undici dispatcher without decompressing, breaking `response.json()`; pristine/owned guards install only when not already replaced.
- **Error listener guard**: an undici Client tearing down a mid-stream body can emit a bare `error` event and crash the process unhandled — every dispatcher this plugin creates gets an EventEmitter-level error listener.
- **HMR reload window closed**: takeover state (original dispatcher/fetch + live layer list) lives in a `Symbol.for` slot shared across module copies; cordis `Group.update` creates before removing and vendor HMR re-imports before disposing, so a new apply can interleave with an old dispose; dispose pops only its own layer and hands the globals to the nearest surviving layer — never clobbering someone else's router or a deliberate fetch override.
- **Non-blocking dispose**: the globals are handed back first (new requests immediately stop entering the old router), then `close()` drains in-flight requests in the background — long LLM streams never stall hot reloads.
- **Credential redaction**: userinfo in a proxy URL (`user:pass@host`) is always masked to `***@host` in logs and error messages.
- Logging goes through the host logger with the correct receiver; a broken log sink never breaks routing.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Nothing takes effect | Check the entry id / legacy section name first: it must be `dsh-llm-proxy`; any other key (e.g. `llm-proxy:`) is silently ignored |
| Startup errors | `proxy` uses an unsupported schema like `socks5://`; switch to an http(s) proxy |
| Proxy used but the target answers 407 | The proxy's own authentication; check its credentials (proxy userinfo is redacted to `***@host` in logs) |
| Suspected proxy problem | First re-verify the proxy itself with `curl -x <proxy> <target URL>`, then check the dsh side; then use the manual e2e walkthrough below to confirm splitting against the proxy access logs |

## Manual e2e verification (CI has no network; real requests are tested by hand)

```bash
# 1. Configure a local echo proxy (e.g. clash/mihomo mixed-port 7890)
export HTTPS_PROXY=http://127.0.0.1:7890
# 2. Configure an llmProxy entry for the dsh-llm-proxy entry (settings page / profile patch),
#    pointing some API domain at another port
# 3. Start dsh, start a conversation, watch the proxy access logs:
#    - requests to llmProxy-matched domains appear in that entry's proxy log
#    - other outbound requests appear in the 7890 log
# 4. unset HTTPS_PROXY and restart → only llmProxy-matched traffic is proxied, the rest connects directly
```

## Uninstall

```bash
dsh plugin --profile <profile> remove @aiwayds/dsh-llm-proxy
```

Host cleanup: the `dsh.profile.bundles` entry is spliced out of the profile manifest and the patch layer comes off with it.

The plugin itself leaves **no state on disk** — no file writes, environment variables read-only; the process-global undici/fetch takeover is torn down symmetrically (`test/dispose.test.mjs` covers globals restoration and the HMR window after dispose).

The only thing that can remain is a **manually installed skill** (see the section above); delete it by hand:

```bash
rm ~/.dsh/skills/dsh-llm-proxy-config    # manual copy / symlink
rm -r ~/.agents/skills/dsh-llm-proxy-config   # installed via npx skills add
```

## Bundled skill (dsh-llm-proxy-config)

The package ships a dsh skill (`skills/dsh-llm-proxy-config/SKILL.md`): an agent-facing configuration + troubleshooting guide whose frontmatter `description` embeds trigger words (dsh proxy, HTTP proxy, LLM splitting, llmProxy, 407, CONNECT hang, SOCKS, NODE_USE_ENV_PROXY, hot probe, ...); it enters the per-session skill directory for model routing. Three ways to get it:

1. **Auto-registered with the plugin (zero setup)**: once the plugin is mounted, the skill registers with `apply()` (user-invocable + model-invocable); the `/dsh-llm-proxy` gesture summons the guide directly.
2. **GitHub install (skill only, no plugin)**: `npx skills add fan56/dsh-llm-proxy` (installs into `~/.agents/skills/`).
3. **Manual**: `git clone` this repo and copy or symlink `skills/dsh-llm-proxy-config/` into `~/.dsh/skills/`.

## Compatibility and boundaries

- **skills service dependency**: the plugin declares `inject: ['skills']` and requires the host dsh to provide the skills service; on hosts without it, the plugin (including proxy routing) does not load.
- **Node version** (`package.json` engines): `^24.22.3 || >=26.13.1`.
- **Host companions** (peerDependencies, all optional, provided by the host): `@deepseek-ai/cordis` `~4.2.0`, `@deepseek-ai/schemastery` `^3.20.0`, `@deepseek-ai/dsh-settings` / `@deepseek-ai/dsh-skill` `>=0.3.0-rc.1 <0.4.0`.
- **SOCKS not supported** (see above).
- CI has no network: the real-request path is covered by the manual e2e walkthrough above.

## Development

```bash
npm run build   # tsc -> lib/
npm run check   # tsc --noEmit
npm test        # node --test (match / router probe splitting / probe regression + real-chain /
                # config boundaries / skill registration / dispose symmetry /
                # e2e: apply → global fetch splitting → dispose restore + HMR window)
npm run smoke   # real-host boot smoke
```

Warning: this package declares `@deepseek-ai/*` only in **peerDependencies** (devDependencies are kept for local builds). Never move them into dependencies — that installs a second cordis closure and crashes with dual instances (see the dsh ecosystem link-dsh-closure mechanism).

---

Licensed under the [Apache 2.0-NC License](../LICENSE) (identifier: LicenseRef-Apache-2.0-NC; NC = No Claude, not Non-Commercial). Source-available, not OSI-approved open source. The license text comes from [try-works/apachenc](https://github.com/try-works/apachenc) with its optional automated-agent notice removed. Copyright 2026 fan56.
