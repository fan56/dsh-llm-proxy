### Found it useful? [Give it a Star on GitHub](https://github.com/fan56/dsh-llm-proxy/stargazers) · Follow the author on [Xiaohongshu](https://xhslink.cn/o/Qf1iWPJZiM)

![Example feature preview](preview.svg)

Route LLM traffic through per-host proxies while everything else follows the system proxy — one process-global undici dispatcher, no extra processes, nothing written to disk.

## Highlights

- **Traffic splitting by origin.** Exact host, `*.` wildcard, or full origin patterns; the first matching entry wins. Hit traffic goes through that entry's proxy; the rest follows `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` semantics from the startup environment, or connects directly when nothing is set.
- **Hot edits.** All three config keys are editable on the host settings page and apply immediately — no dsh restart.
- **Optional hot probe and backup proxy chain.** `probe: true` auto-probes on connect-class failures: a dead proxy falls back to system routing and switches back on recovery; `proxyCandidates` lists backups probed in order, first healthy one takes over. No config edits, no restarts.
- **Zero residue.** No files written, env vars read-only; the process-global dispatcher/fetch is restored symmetrically on unload (regression-tested), and proxy credentials are masked to `***@host` in every log line.
- **Bundled agent skill.** `dsh-llm-proxy-config` registers automatically — it loads when you ask the agent to set up or troubleshoot the proxy, or via the `/dsh-llm-proxy` gesture.

## Install

```bash
dsh plugin --profile <profile> add @aiwayds/dsh-llm-proxy
```

The plugin takes over the process-global dispatcher at service start. The bundled skill registers automatically.

## Turn it on

| Goal | What to do |
|---|---|
| Just follow the system proxy | Set `HTTPS_PROXY` etc. before starting dsh as usual — unmatched traffic follows env semantics |
| Send one LLM API through a dedicated proxy | Add an `llmProxy` entry on the settings page or in the profile patch |
| Proxy is flaky | Add `probe: true` (optionally with a `proxyCandidates` backup chain) |
| Turn it off entirely | Toggle `enabled` off — the global dispatcher stays untouched |

## Full reference

Every config key, match rules, probe tuning, environment variables, legacy migration and troubleshooting: [configuration reference (English)](https://github.com/fan56/dsh-llm-proxy/blob/main/docs/configuration.en.md) · [配置文档（中文）](https://github.com/fan56/dsh-llm-proxy/blob/main/docs/configuration.md)
