# 配置与参考（dsh-llm-proxy）

dsh-llm-proxy 的技术参考：配置键全表、`llmProxy` 条目字段、match 规则、热探测调参、环境变量、旧配置迁移、运行机制、排障清单与开发说明。事实与远端 `main` 分支源码一致（核对日期 2026-12-22）。

## 配置入口

dsh 0.1.7 起插件配置 = 插件声明的 static Config schema（声明即注册）。本插件为 entry **`dsh-llm-proxy`** 声明了 `enabled` / `systemMode` / `llmProxy` 三个字段，且**全部 `.volatile()`**：

- 宿主据 schema 在设置页生成表单；用户值落在 profile patch 里该 entry 的 `config:` 段。
- 设置页改动**免重启热生效**（volatile-only 写入不重挂插件，插件原地重建 router）；解析值未变的写入自动跳过重建。
- bundle entry config（`cordis.patch.yml` insert 行的 `config:`）作为 base 层仍然有效；profile patch / 设置页值覆盖其上同名键。
- 未挂载 settings 服务的宿主上，事件订阅自动休眠，entry config 照常生效。

```yaml
# profile 的 cordis.patch.yml（设置页写入也落在这里）：
- id: dsh-llm-proxy
  config:
    enabled: true                    # 总开关，默认 true；false 时完全不动全局
    systemMode: env                  # 'env'（默认，读环境变量）| 'off'（全部直连，仅 llmProxy 生效）
    llmProxy:                        # 匹配列表，按顺序首条命中生效
      - match: "api.deepseek.org"    # 域名精确匹配（含任意端口）
        proxy: "http://127.0.0.1:7890"
      - match: "*.volces.com"        # 通配：volces.com 本身 + 任意子域
        proxy: "http://127.0.0.1:7891"
      - match: "https://api.openai.com"  # 完整 origin 精确匹配（大小写不敏感）
        proxy: "http://127.0.0.1:7892"
```

> entry id 必须是 `dsh-llm-proxy`（bundle patch insert 的 id）。旧 settings.yaml 段名写成其他键（如 `llm-proxy:`）不会被迁移，静默失效。

优先级语义：

```
LLM 列表命中 > SYSTEM proxy（env 语义）> 直连
```

## 配置键

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 总开关；`false` 时插件完全不动全局 dispatcher / fetch |
| `systemMode` | `"env"` | 未命中 `llmProxy` 的流量的回退模式：`env` 应用启动环境的 `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` / `NO_PROXY`（大小写均兼容）；`off` 一律直连 |
| `llmProxy` | `[]` | 有序匹配列表，首条命中生效；条目字段见下表 |

三个键全部 volatile。未知顶层键启动即报错（不会静默丢弃）。

## `llmProxy` 条目字段

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `match` | 必填 | 匹配模式，规则见下节；空串报错 |
| `proxy` | 必填 | 上游代理 URL；仅支持 `http://` 与 `https://` |
| `probe` | 关（不开启） | 是否开启热探测（可选，条目级 opt-in） |
| `probeUrl` | 从 `match` 推导 | 探测目标 URL；仅 http/https；不允许携带凭证；`match` 推导不出 URL 时必须显式写，否则启动报错 |
| `probeTimeoutMs` | `5000` | 每个候选的探测预算，取值 [100, 60000] |
| `probeIntervalMs` | `30000` | down 态恢复重探间隔，取值 [1000, 300000]；只管 down 态 |
| `probeCooldownMs` | `30000` | 探测成功后的冷却窗口，取值 [1000, 300000]；只管 up 态防抖 |
| `proxyCandidates` | 无 | 备用代理 URL 列表，按顺序探测、去重；首个健康者接管该条目（只改运行态，不改配置文件） |

校验规则（启动或热更时执行，报错 fail-fast）：

- 未知条目键报错——把 `probeCooldownMs` 拼成 `probeCooldown` 这类笔误不会被静默忽略。
- 数值越界、`probe` 非布尔值、`proxy` / `proxyCandidates` 用了 `socks5://` 等不支持的 schema，均启动报错。
- `proxy` / `probeUrl` / `proxyCandidates` 中的 URL 会先 trim 再校验。

## match 规则

| 写法 | 含义 |
| --- | --- |
| `api.example.com` | host 精确匹配，**任意端口**都算命中 |
| `api.example.com:8443` | host + 显式端口必须相等（https 默认 443 / http 默认 80 会补全比较） |
| `*.example.com` | `example.com` 本身及任意层级子域 |
| `https://api.example.com` | 完整 origin 精确匹配（scheme 也要一致） |

- 匹配全部大小写不敏感、**纯词法比较**（无 DNS、无 IO）。
- IDN 域名两侧统一归一化为 punycode（`中文.com` 与 `xn--fiq228c.com` 等价，pattern 和 origin 对称处理）。
- 实现为纯函数（`src/match.ts`），有完整单测。

## proxy 协议限制

undici `ProxyAgent` 只支持 **http:// 与 https://** 上游代理。`socks5://` 等 schema 在启动校验时直接报错：**SOCKS 不支持**。

## 热探测（可选，条目级）

代理进程退出、端口被占/释放、CONNECT 隧道挂起时，普通请求会一直撞死代理，直到人工改配置或重启。条目加 `probe: true` 后，插件在连接类错误触发时自动探活并临时改路，**无需重启**：

**触发条件**：超时 / 连接类错误（`UND_ERR_CONNECT_TIMEOUT`、`UND_ERR_HEADERS_TIMEOUT`、`UND_ERR_BODY_TIMEOUT`、`UND_ERR_SOCKET`、`UND_ERR_PRX_CONN`、`UND_ERR_PRX_TIMEOUT`、`ETIMEDOUT`、`ECONNREFUSED`、`ECONNRESET`、`ECONNABORTED`、`EPIPE`、`EHOSTUNREACH`、`ENETUNREACH`、`ENOTFOUND`、`EAI_AGAIN`，遍历 `cause` 与 `AggregateError.errors`），以及代理对 HTTPS CONNECT 返回非 200。**不会触发**：源站返回的 HTTP 4xx/5xx（含 408/504），即使错误消息里含 `timeout` 字样。

**工作机制**：

1. 请求经该条目代理失败且是触发类错误 → 启动**一次**探测（HEAD 请求经同一代理访问 `probeUrl`）；任何 HTTP 响应——哪怕 401/403/5xx——都证明代理链路健康。
2. 探测成功 → 路由不变，进入 `probeCooldownMs` 冷却，避免抖动源站每请求一探针；若探活的是候选项则切到该候选项并记日志（恢复的主代理会在下一次探测时赢回）。
3. 探测失败 → 条目标记 **down**，该条目流量自动回退 system dispatcher（env 语义，或 `systemMode: off` 时的直连），并按 `probeIntervalMs` 周期重探；恢复成功即切回并记日志。down 态期间，之前在途请求的迟到失败**不会**再次触发探针。
4. 探针使用**一次性 ProxyAgent** 并自带独立 deadline（`agent.destroy()` 兜底），HTTPS CONNECT/TLS 黑洞也在 `probeTimeoutMs` 内失败；候选链去重后逐个探测，每个候选独立预算，不会互相饿死。

一次请求失败只决定「要不要探测」，探测结论才决定路由——单次慢请求不会把健康条目改路。

## 环境变量与系统代理

- 本插件**没有专用环境变量**；系统代理语义由共享的 undici `EnvHttpProxyAgent` 提供，读取**启动环境**的 `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` / `NO_PROXY`（大小写均兼容）。
- 环境变量**只读不写**：插件不修改 `process.env.HTTP_PROXY` 等变量——对已启动的进程无意义。
- 与 `NODE_USE_ENV_PROXY` 官方姿势的关系：等价替代——无需该变量、无需重启，对新请求即时生效，且额外提供 LLM 分流能力。

## 旧配置自动迁移

- 0.1.7+ 宿主启动时把旧 `settings.yaml` 各段按「段名 = entry id」一次性导入 profile patch。本插件旧段名与 entry id 同为 `dsh-llm-proxy`、三个键都在 volatile Config 里，存量用户值零手工迁移；导入后旧文件被宿主改名为 `settings.yaml.imported`。
- 段名写成其他键（如 `llm-proxy:`）不会被导入，静默失效。

## 运行机制（实现要点）

- service start 时创建自定义 undici 路由 Dispatcher 并 `setGlobalDispatcher(router)`；router 的 `dispatch()` 按 origin 分流：命中 → 该条目的 `ProxyAgent`（按 URL 缓存复用）；未命中 → 共享 `EnvHttpProxyAgent`（`systemMode: off` 时为直连 `Agent`）。
- **`undici.install?.()` 防版本偏斜**：Node 内建 fetch 与 npm undici 版本偏斜时，bundled fetch 经 npm undici dispatcher 不解压导致 `response.json()` 失败；用 pristine/owned 双守卫只在未被替换时 install。
- **error 兜底 listener**：undici Client 中途断流会发裸 `error` 事件导致 unhandled crash——对本插件创建的每个 dispatcher 挂 EventEmitter 级 error 兜底 listener。
- **HMR 重载窗口闭环**：接管状态（原始 dispatcher/fetch + 活跃层列表）存放在 `Symbol.for` 共享槽位，跨模块副本可见；cordis `Group.update` 先 create 后 remove、vendor HMR 先 re-import 后 dispose，新版 apply 可能发生在旧版 dispose 之前；dispose 只摘除自己那一层，把 globals 还给最近的存活层，绝不打掉别人的路由器；他人对 fetch 的主动覆盖不被破坏。
- **dispose 非阻塞**：先把 globals 还回去（新请求立即不再进入旧 router），再后台 fire-and-forget 地 `close()` 排空在途请求——长 LLM 流式响应不会拖住热重载。
- **凭证脱敏**：proxy URL 中的 userinfo（`user:pass@host`）在日志/error message 里一律脱敏为 `***@host`。
- 日志经宿主 logger 以正确的 receiver 调用，日志失败不影响路由。

## 排障清单

| 现象 | 处理 |
| --- | --- |
| 完全不生效 | 先查 entry id / 旧段名：必须是 `dsh-llm-proxy`；写成 `llm-proxy:` 等其他键不会被读到，静默失效 |
| 启动即报错 | proxy 用了 `socks5://` 等不支持的 schema；换 http(s) 代理 |
| 走了代理但目标返回 407 | 代理自身认证问题，检查代理凭证（日志中代理 userinfo 已脱敏为 `***@host`） |
| 疑似代理问题 | 先用 `curl -x <proxy> <目标URL>` 复验代理本身通不通，通了再查 dsh 侧配置；再按下面的「手动 e2e 验证」观察代理访问日志确认分流是否符合预期 |

## 手动 e2e 验证（CI 无网，不做真实请求测试）

```bash
# 1. 配一个本地回显代理（如 clash/mihomo 的 mixed-port 7890）
export HTTPS_PROXY=http://127.0.0.1:7890
# 2. 给 dsh-llm-proxy entry 配 llmProxy（设置页/profile patch），把某个 API 域名指到另一端口
# 3. 启动 dsh 后发起对话，观察代理访问日志：
#    - llmProxy 命中域名的请求出现在该条代理日志里
#    - 其他外网请求出现在 7890 日志里
# 4. unset HTTPS_PROXY 重启 → 只有 llmProxy 命中的流量走代理，其余直连
```

## 卸载

```bash
dsh plugin --profile <profile> remove @aiwayds/dsh-llm-proxy
```

宿主自动清理：profile 清单里的 `dsh.profile.bundles` 条目被摘除，本包的 patch 层随之卸下。

插件自身**不在磁盘上留下任何状态**——不写任何文件，环境变量只读不写；进程级 undici/fetch 全局接管的拆除是对称的（`test/dispose.test.mjs` 覆盖 dispose 后 globals 还原与 HMR 窗口），dispose 干净。

会留存的只有**手动安装的 skill**（安装方式见下节），需手工删除：

```bash
rm ~/.dsh/skills/dsh-llm-proxy-config    # 手动拷贝/软链的副本
rm -r ~/.agents/skills/dsh-llm-proxy-config   # npx skills add 装出的条目
```

## 内置 skill（dsh-llm-proxy-config）

本包自带一个 dsh skill（`skills/dsh-llm-proxy-config/SKILL.md`）：面向 agent 的配置 + 排障指南，frontmatter `description` 内嵌触发词（dsh 代理、HTTP 代理、LLM 分流、llmProxy、407、CONNECT 挂起、SOCKS、NODE_USE_ENV_PROXY、热探测等），进入每会话 skill 目录供模型路由。三种获取方式：

1. **随插件自动注册（零操作）**：插件挂载后 skill 随 `apply()` 自动注册（user-invocable + model-invocable），`/dsh-llm-proxy` 手势可直接调出指南。
2. **GitHub 安装（不装插件，只要 skill）**：`npx skills add fan56/dsh-llm-proxy`（装到 `~/.agents/skills/`）。
3. **手动**：`git clone` 本仓库后，把 `skills/dsh-llm-proxy-config/` 拷贝或软链到 `~/.dsh/skills/`。

## 兼容性与边界

- **skills 服务依赖**：本插件声明 `inject: ['skills']`，要求宿主 dsh 提供 skills 服务；无该服务的宿主上，本插件（含代理路由功能）不会加载。
- **Node 版本**（`package.json` engines）：`^24.22.3 || >=26.13.1`。
- **宿主伴生包**（peerDependencies，全部 optional，由宿主提供）：`@deepseek-ai/cordis` `~4.2.0`、`@deepseek-ai/schemastery` `^3.20.0`、`@deepseek-ai/dsh-settings` / `@deepseek-ai/dsh-skill` `>=0.3.0-rc.1 <0.4.0`。
- **SOCKS 不支持**（见上）。
- CI 无网：真实请求路径靠上面的手动 e2e 验证覆盖。

## 开发

```bash
npm run build   # tsc -> lib/
npm run check   # tsc --noEmit
npm test        # node --test（match / router 探针分流 / probe 回归与真实链路 / config 边界 /
                # skill 注册 / dispose 对称性 / e2e 全链路：apply → 全局 fetch 分流 → dispose 恢复 + HMR 窗口）
npm run smoke   # 真实宿主 boot 冒烟
```

⚠️ 铁律：本包的 `@deepseek-ai/*` 只声明在 **peerDependencies**（devDependencies 保留供本地构建）。请勿把它们挪进 dependencies——那会装出第二份 cordis 闭包，导致双实例崩溃（详见 dsh 生态 link-dsh-closure 机制）。

---

本项目基于 [Apache 2.0-NC 许可证](../LICENSE) 发布（标识：LicenseRef-Apache-2.0-NC；NC 指 No Claude，不是 Non-Commercial）。该许可证为 source-available 许可，不是 OSI 认可的开源许可证。许可证文本取自 [try-works/apachenc](https://github.com/try-works/apachenc)，仅删去了其中可选的自动化代理提示段。Copyright 2026 fan56。
