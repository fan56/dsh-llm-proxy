### 觉得有用？[去 GitHub 点个 Star](https://github.com/fan56/dsh-llm-proxy/stargazers) · 关注作者的[小红书](https://xhslink.cn/o/Qf1iWPJZiM)

![功能预览](preview.zh.svg)

LLM 流量按域名分流到指定代理，其余流量走系统代理——一个进程级 undici 路由 dispatcher，不额外的进程，不落任何盘。

## 功能亮点

- **按 origin 分流。** 域名精确、`*.` 通配、完整 origin 三种写法，首条命中生效：命中流量走该条目代理，其余沿用启动环境里 `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` 的语义，都没配则直连。
- **免重启热生效。** 三个配置键全部可在宿主设置页直接修改，改完立即生效，不用重启 dsh。
- **可选热探测 + 备用代理链。** 条目加 `probe: true` 后连接类失败自动探活：代理挂了自动回退系统路由、恢复后自动切回；`proxyCandidates` 备用代理按顺序探测、首个健康者接管——全程无需人工改配置或重启。
- **零残留。** 不写任何文件、环境变量只读不写；卸载时进程全局 dispatcher/fetch 对称还原（有回归测试覆盖），日志中代理凭证一律脱敏为 `***@host`。
- **内置 agent 指南。** `dsh-llm-proxy-config` skill 随插件自动注册：让 agent 配代理、排障时自动载入，也可用 `/dsh-llm-proxy` 手势调出。

## 安装

```bash
dsh plugin --profile <profile> add @aiwayds/dsh-llm-proxy
```

插件在服务启动时接管进程全局 dispatcher；内置 skill 自动注册，零操作。

## 开启

| 你想要 | 做法 |
|---|---|
| 沿用系统代理，什么都不配 | 启动 dsh 前照常设置 `HTTPS_PROXY` 等 env——未命中列表的流量自动走 env 语义 |
| 把某个 LLM API 指到专用代理 | 在设置页或 profile patch 里加一条 `llmProxy` |
| 代理不稳定 | 条目加 `probe: true`（可再加 `proxyCandidates` 备用代理链） |
| 完全停用 | 设置页把 `enabled` 关掉——全局 dispatcher 一动不动 |

## 完整参考

配置键全表、match 规则、热探测调参、环境变量、旧配置迁移与排障：[配置文档（中文）](https://github.com/fan56/dsh-llm-proxy/blob/main/docs/configuration.md) · [configuration reference (English)](https://github.com/fan56/dsh-llm-proxy/blob/main/docs/configuration.en.md)
