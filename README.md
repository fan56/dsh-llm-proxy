<div align="center">
  <img src="icon.svg" width="72" height="72" alt="dsh-llm-proxy 图标">

  # dsh-llm-proxy

  **进程级 LLM 分流代理：LLM 流量按列表走指定代理，其余流量走系统代理（启动环境变量），都没配则直连。**

  [![npm](https://img.shields.io/npm/v/@aiwayds/dsh-llm-proxy.svg?label=npm)](https://www.npmjs.com/package/@aiwayds/dsh-llm-proxy)

  [简体中文](README.md) | [English](README.en.md)
</div>

<div align="center">
  <h3>觉得有用？<a href="https://github.com/fan56/dsh-llm-proxy/stargazers">去 GitHub 点个 Star</a><br>关注作者的<a href="https://xhslink.cn/o/Qf1iWPJZiM">小红书</a></h3>
</div>

## 功能亮点

- **一处配置，全进程生效。** 一个进程级 undici 路由 dispatcher 接管出站请求：命中 `llmProxy` 列表的流量（域名精确、`*.` 通配、完整 origin 三种写法，首条命中生效）走你指定的代理；其余流量沿用 `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` 等标准 env 代理语义；都没配则直连。
- **免重启热生效。** 全部配置键都可在宿主设置页直接修改，改完立即生效，不用重启 dsh；值没变的写入自动跳过，不会无谓重建。
- **代理挂了不断网（可选热探测）。** 条目加 `probe: true` 后，连接类失败会触发一次真实探活：代理确认挂了就自动回退系统路由，恢复后自动切回；还能配一串备用代理，按顺序探测、首个健康者接管——全程无需人工改配置或重启。
- **零残留。** 不写任何文件、环境变量只读不写；卸载时进程全局 dispatcher/fetch 对称还原（有专门的回归测试覆盖），磁盘上不留状态。
- **凭证脱敏。** 代理 URL 里的 `user:pass@host` 在日志和报错信息里一律显示为 `***@host`。
- **内置 agent 使用指南。** 随插件自动注册 `dsh-llm-proxy-config` skill：让 agent 帮你配代理、排障时会自动载入，也可用 `/dsh-llm-proxy` 手势直接调出。
- **`NODE_USE_ENV_PROXY` 的等价替代。** 无需设置该变量、无需重启，对新请求即时生效，且额外提供 LLM 分流。

## 安装

```bash
dsh plugin --profile <profile> add @aiwayds/dsh-llm-proxy
```

启动 dsh 后插件即生效——它在服务启动时接管进程全局 dispatcher。也可以手动把自带的 `cordis.patch.yml` 挂进 profile 的 bundles（见[配置文档](docs/configuration.md)）。内置 skill 随插件自动注册，零操作。

## 开启

| 你想要 | 做法 |
|---|---|
| 沿用系统代理，什么都不配 | 启动 dsh 前照常设置 `HTTPS_PROXY` 等 env——未命中列表的流量自动走 env 代理语义 |
| 把某个 LLM API 指到专用代理 | 在宿主设置页（或 profile patch 的 `dsh-llm-proxy` entry `config:` 段）加一条 `llmProxy` |
| 代理不稳定，怕挂了断网 | 条目加 `probe: true`，可再加 `proxyCandidates` 备用代理链 |
| 完全停用 | 设置页把 `enabled` 关掉——全局 dispatcher 一动不动 |

## 更多细节

- **配置键、match 规则、热探测调参、环境变量、旧配置迁移、排障清单** —— [中文](docs/configuration.md) · [English](docs/configuration.en.md)
- **面向 agent 的配置 / 排障指南** —— 随插件自动注册；也可单独安装：`npx skills add fan56/dsh-llm-proxy`

<div align="center">
  <h3>觉得有用？<a href="https://github.com/fan56/dsh-llm-proxy/stargazers">去 GitHub 点个 Star</a><br>关注作者的<a href="https://xhslink.cn/o/Qf1iWPJZiM">小红书</a></h3>
</div>

---

本项目基于 [Apache 2.0-NC 许可证](./LICENSE) 发布（标识：LicenseRef-Apache-2.0-NC；NC 指 No Claude，不是 Non-Commercial）。该许可证为 source-available 许可，不是 OSI 认可的开源许可证。许可证文本取自 [try-works/apachenc](https://github.com/try-works/apachenc)，仅删去了其中可选的自动化代理提示段。Copyright 2026 fan56。
