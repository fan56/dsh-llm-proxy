---
name: dsh-llm-proxy-config
description: "dsh 出站代理 / LLM 分流插件（@aiwayds/dsh-llm-proxy）使用指南。凡给 dsh 插件配置 HTTP 代理、LLM 出站分流、热探测，或排查代理网络问题时先读本指南：`dsh-llm-proxy` 插件配置（enabled/systemMode/llmProxy，设置页可改、免重启热更；旧 settings.yaml `dsh-llm-proxy:` 段启动时自动导入）、llmProxy match 规则、代理 407、CONNECT 挂起、socks5 报错（SOCKS 不支持）、NODE_USE_ENV_PROXY 等价替代。触发词：dsh 代理、HTTP 代理、LLM 分流、llmProxy、llm-proxy、407、CONNECT 挂起、SOCKS、HTTPS_PROXY、NO_PROXY、出站代理、NODE_USE_ENV_PROXY、热探测、probe、probeTimeoutMs、候选代理。"
---

# dsh-llm-proxy 使用指南（LLM 分流代理）

> dsh 插件：**SYSTEM proxy + LLM 分流代理**。进程级 undici 路由 Dispatcher 把 LLM 流量
> 按配置列表分流到指定代理，其余流量走系统代理（启动环境变量），都没配则直连。

## 配置入口（entry config / 设置页）

0.1.7 起配置=插件 entry `dsh-llm-proxy` 的 config（static Config schema 声明，三字段全部
volatile）：设置页表单可改、免重启热生效；用户值落在 profile patch 里该 entry 的 `config:` 段：

```yaml
- id: dsh-llm-proxy
  config:
    enabled: true                    # 总开关，默认 true；false 时完全不动全局
    systemMode: env                  # 'env'（默认，读环境变量）| 'off'（全部直连，仅 llmProxy 生效）
    llmProxy:                        # 匹配列表，按顺序首条命中生效
      - match: "api.deepseek.org"    # host 精确匹配（含任意端口）
        proxy: "http://127.0.0.1:7890"
      - match: "*.volces.com"        # 通配：volces.com 本身 + 任意子域
        proxy: "http://127.0.0.1:7891"
      - match: "https://api.openai.com"  # 完整 origin 精确匹配（大小写不敏感）
        proxy: "http://127.0.0.1:7892"
```

要点：

- **旧 `settings.yaml` 的 `dsh-llm-proxy:` 段自动迁移**：0.1.7 宿主启动时按
  「段名 = entry id」一次性导入（段内三键均为 volatile，可干净导入），旧文件改名为
  `settings.yaml.imported`。
- 编辑 **热生效**：无需重启，插件拆旧 router 按新配置原地重建（volatile-only 不重挂插件）。
- bundle entry config（cordis.patch.yml 的 `config:`）是 base 层；profile patch/设置页值
  覆盖其上同名键。未挂载 settings 服务的宿主上 entry config 照常生效。

## 优先级语义

```
LLM 列表命中 > SYSTEM proxy（env 语义）> 直连
```

- 命中 `llmProxy` 条目 → 走该条目指定的代理（undici `ProxyAgent`）；**命中条目直接进指定
  代理，不读 env `no_proxy`**。
- 未命中 → 共享 `EnvHttpProxyAgent`：`HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` /
  `NO_PROXY`（大小写均兼容）；`systemMode: off` 时未命中流量一律直连。
- 环境变量**只读不写**：插件不改 `process.env.HTTP_PROXY`（对已启动进程无意义）。
- 与 `NODE_USE_ENV_PROXY` 的关系：等价替代——无需该变量、无需重启，对新请求即时生效，
  且额外提供 LLM 分流。

## match 规则

| 写法 | 含义 |
|------|------|
| `api.example.com` | host 精确匹配，**任意端口**都算命中 |
| `api.example.com:8443` | host + 显式端口必须相等（https 默认 443 / http 默认 80 会补全比较） |
| `*.example.com` | `example.com` 本身及任意层级子域 |
| `https://api.example.com` | 完整 origin 精确匹配（scheme 也要一致） |

匹配全部大小写不敏感、纯词法比较（无 DNS/IO）；IDN 域名两侧统一归一化为 punycode。

**proxy 仅支持 http:// 与 https://**（undici ProxyAgent 限制）；`socks5://` 等在启动校验
时直接报错（fail-fast）：**SOCKS 不支持**。

## 热探测（可选，条目级）

代理进程退出、端口被占/释放、CONNECT 隧道挂起时，普通请求会一直撞死代理直到人工改配置或重启。
条目加 `probe: true` 后，插件会在**连接类错误触发时**自动探活并临时改路，**无需重启**：

```yaml
- id: dsh-llm-proxy
  config:
    llmProxy:
      - match: "api.example.com"
        proxy: "http://127.0.0.1:7890"
        probe: true
        probeUrl: "https://api.example.com/"   # 可选；默认从 match 推导
        probeTimeoutMs: 5000                   # 100–60000，默认 5000
        probeIntervalMs: 30000                 # 1000–300000，默认 30000（仅 down 态）
        probeCooldownMs: 30000                 # 1000–300000，默认 30000（仅 up 态）
        proxyCandidates:                       # 可选；按顺序探测，首个健康者接管
          - "http://127.0.0.1:7891"
```

**触发条件**：超时 / 连接类错误（`UND_ERR_CONNECT_TIMEOUT`、`ECONNREFUSED`、`ECONNRESET`、
`ECONNABORTED`、`ETIMEDOUT`、`UND_ERR_PRX_CONN` 等，`AggregateError.errors` 也会遍历），
以及代理对 HTTPS CONNECT 返回 5xx。**不会触发**：源站返回的 HTTP 4xx/5xx（含 408/504），
即使错误消息含 `timeout`。

**工作机制**：

1. 请求经该条目代理失败且是触发类错误 → 启动**一次**探测（HEAD 请求经同一代理到
   `probeUrl`）；任何 HTTP 响应（哪怕 401/403/5xx）都算代理链路健康。
2. 探测成功 → 路由不变，进入 `probeCooldownMs` 冷却，避免抖动源站每请求一探针；
   若探测到的是候选项，则切到该候选项并记日志。
3. 探测失败 → 条目标记 **down**，后续该条目流量自动回退到 system dispatcher（`env`
   语义或 `systemMode: off` 时的直连），并按 `probeIntervalMs` 周期重探；恢复成功即
   切回条目代理并记日志。down 态期间，旧在途请求的迟到失败**不会**再次触发探针。
4. 探针使用**一次性 ProxyAgent**并自带独立 deadline（`agent.destroy()` 兜底），
   HTTPS `CONNECT`/TLS 黑洞也在 `probeTimeoutMs` 内失败；候选链去重后按顺序逐个
   探测，每个候选独立预算，不会互相饿死。

**配置边界与容错**：未知条目键（如把 `probeCooldownMs` 写成 `probeCooldown`）**启动即报错**；
数值越界或 `probe` 非布尔值同样启动报错；`probe: true` 但 `match` 无法推导出 URL 时
必须显式写 `probeUrl`。日志中代理 URL 的 userinfo 一律脱敏为 `***@host`。

## 排障清单

1. **完全不生效** → 先查 entry id/旧段名：必须是 `dsh-llm-proxy`；写成 `llm-proxy:` 等
   其他键不会被读到，**静默失效**。
2. **启动即报错** → proxy 用了 `socks5://` 等不支持的 schema；换 http(s) 代理。
3. **走了代理但目标返回 407** → 代理自身认证问题，检查代理凭证；本插件日志/error
   message 中 proxy URL 的 userinfo 一律脱敏为 `***@host`。
4. **疑似代理问题** → 先用 `curl -x <proxy> <目标URL>` 复验代理本身通不通，通了再查 dsh
   侧配置；随后按仓库 README「手动 e2e 验证」观察代理访问日志确认分流是否按预期。
