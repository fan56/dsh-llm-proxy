<div align="center">
  <img src="icon.svg" width="72" height="72" alt="dsh-llm-proxy icon">

  # dsh-llm-proxy

  **Process-level LLM traffic splitting: LLM requests go through per-entry proxies from a configured list, everything else follows the system proxy (startup environment variables), and with neither configured traffic connects directly.**

  [![npm](https://img.shields.io/npm/v/@aiwayds/dsh-llm-proxy.svg?label=npm)](https://www.npmjs.com/package/@aiwayds/dsh-llm-proxy)

  [English](README.en.md) | [简体中文](README.md)
</div>

<div align="center">
  <h3>Found it useful? <a href="https://github.com/fan56/dsh-llm-proxy/stargazers">Give it a Star on GitHub</a><br>Follow the author on <a href="https://xhslink.cn/o/Qf1iWPJZiM">Xiaohongshu</a></h3>
</div>

## Highlights

- **One config, whole process.** A single process-global undici routing dispatcher takes over outbound requests: traffic whose origin hits an `llmProxy` entry (exact host, `*.` wildcard, or full origin — first hit wins) goes through that entry's proxy; everything else follows standard env proxy semantics (`HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`); with nothing configured it connects directly.
- **Hot edits, no restart.** Every config key is editable on the host settings page and takes effect immediately — no dsh restart. Writes whose resolved values did not change are skipped, so the router is never rebuilt for nothing.
- **Dead proxy, no outage (opt-in hot probe).** With `probe: true` on an entry, a connect-class failure triggers one real health probe: a confirmed-dead proxy falls back to system routing automatically and switches back once it recovers. You can also list backup proxies that are probed in order, first healthy one takes over — no config edits, no restarts.
- **Zero residue.** No files written, environment variables only read, never written; the process-global dispatcher/fetch is restored symmetrically on unload (covered by dedicated regression tests) — nothing stays on disk.
- **Credentials redacted.** `user:pass@host` in a proxy URL always shows as `***@host` in logs and error messages.
- **Bundled agent guide.** The `dsh-llm-proxy-config` skill registers automatically with the plugin: it loads by itself when you ask the agent to set up or troubleshoot the proxy, or summon it with the `/dsh-llm-proxy` gesture.
- **A drop-in alternative to `NODE_USE_ENV_PROXY`.** No env var to set, no restart, effective for new requests immediately — plus LLM traffic splitting on top.

## Install

```bash
dsh plugin --profile <profile> add @aiwayds/dsh-llm-proxy
```

The plugin takes effect once dsh starts — it takes over the process-global dispatcher at service start. You can also mount the bundled `cordis.patch.yml` into your profile's bundles by hand (see the [configuration reference](docs/configuration.en.md)). The bundled skill registers automatically, zero setup.

## Turn it on

| Goal | What to do |
|---|---|
| Just follow the system proxy | Set `HTTPS_PROXY` etc. before starting dsh as usual — unmatched traffic follows env proxy semantics |
| Send one LLM API through a dedicated proxy | Add an `llmProxy` entry on the host settings page (or the `dsh-llm-proxy` entry `config:` block in the profile patch) |
| Proxy is flaky, fear an outage | Add `probe: true` to the entry, optionally with a `proxyCandidates` backup chain |
| Turn it off entirely | Toggle `enabled` off on the settings page — the global dispatcher is left untouched |

## More details

- **Config keys, match rules, probe tuning, environment variables, legacy migration, troubleshooting** — [English](docs/configuration.en.md) · [中文](docs/configuration.md)
- **Agent-facing setup / troubleshooting guide** — registers automatically with the plugin; standalone install: `npx skills add fan56/dsh-llm-proxy`

<div align="center">
  <h3>Found it useful? <a href="https://github.com/fan56/dsh-llm-proxy/stargazers">Give it a Star on GitHub</a><br>Follow the author on <a href="https://xhslink.cn/o/Qf1iWPJZiM">Xiaohongshu</a></h3>
</div>

---

Licensed under the [Apache 2.0-NC License](./LICENSE) (identifier: LicenseRef-Apache-2.0-NC; NC = No Claude, not Non-Commercial). Source-available, not OSI-approved open source. The license text comes from [try-works/apachenc](https://github.com/try-works/apachenc) with its optional automated-agent notice removed. Copyright 2026 fan56.
