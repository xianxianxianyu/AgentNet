[English](./README.md) | 简体中文

# AgentNet

**分布式 Super-Agent 网络与白盒 DSH 运行时**

AgentNet 是一个零第三方运行时依赖、本地优先的分布式 Super-Agent 网络守护进程（`agentnetd`，默认 `:4847`）、轻量级命令行客户端（`agentnet`）与暗色像素便当控制台，采用纯 ESM Monorepo 组织（`Node.js >= 20`）。它将受 CDN 启发的子域名路由与 MTA/Exchange 交换机、非对称 **Lead–Partner** 协同内核、**三层缓存不变 `Background Truth`** 账本、**零凭据 `LayerFS` / `Obscura` 沙箱手脚（Hands）** 以及统一的 **CC-Switch** 模型与 OAuth 开关面板融合为一体。

---

## 核心特性

### 1. 分布式 Node Router 与类 CDN 子域名寻址
- **绑定物理节点的 `Node Router`（`agentnetd`，`:4847`）**：维护持久化 `SuperAgentRegistry`（`~/.agentnet`）与基于 Ed25519 签名的多节点 `PeerMesh`（支持 `agent@peer` 跨节点转发、时间戳/Nonce 防重放、`hop <= 8` 防环熔断以及流式 SHA-256 CAS 大对象传输）。
- **`O(1)` 零 LLM 子域名直达入口**：通过 `<sa_id>.agents.example.com`、`<sa_id>.localhost:4847`、`/agents/:sa_id/...` 或请求头 `X-AgentNet-Agent: <sa_id>` 接入的请求直接路由到对应 Super Agent 的 Lead 会话，**路由层消耗 0 LLM Token**。
- **四模 MTA/Exchange 路由与人工升级（`You`）**：支持 `direct`（`agent` / `agent@peer`）、`cap:<capability>`、`topic:<pattern>` 通配符广播与 `upstream` 网关转发，并提供 `/v1/inbox` 智能分拣与人类决策升级（`POST /api/router/you/:itemId/resolve`）。

### 2. 四网零信任接入与防蒸馏商业网关
- **按网络边界定制信任模型**：
  - **环回本机（Loopback `127.0.0.1` / `::1`）**：同源 UI 免密自动鉴权（校验 `X-AgentNet-UI: 1`、严格 `Origin`/`Referer` 端口及 `Sec-Fetch-Site` 防跨站 CSRF）。
  - **Tailnet 私网**：支持 `tailscale serve` 密钥路径剥离（`/_ts/<256-bit-secret>`）与 Unix Domain Socket（`~/.agentnet/run/tailnet.sock`），结合 `Tailscale LocalAPI WhoIs` 强校验可信登录用户（`AGENTNET_TRUSTED_TAILNET_USERS`）。
  - **受保护局域网（`--bind-lan`）**：绑定 `0.0.0.0` 时强制 Fail-Closed 管理员 Bearer Token 鉴权。
  - **公网 CDN 回源防护（`/api/edge/*`）**：通过 `X-Origin-Pull-Secret`（`AGENTNET_ORIGIN_PULL_SECRET` / `--origin-pull-required`）阻断绕过网关的直接回源请求。
- **双通道控制面 / CAS 数据面隔离**：将 `<= 16 KB` 的 JSON 控制信封（超限返回 `413 ControlFrameTooLarge`）与流式 SHA-256 CAS Blob 管道（`PUT/GET /api/router/blobs/:sha256`）彻底分离，杜绝大载荷引发队头阻塞。
- **原子租户账本（`TenantLedger`）与防蒸馏清洗器（`TraceScrubber`）**：强制租户作用域隔离（`403 TenantScopeForbidden`）、按次原子扣费与 5xx 自动退款（`402 QuotaExhausted`）及滑动窗口限流（`429 TooManyRequests`）。所有对外响应经 `TraceScrubber` 剥离 `<thinking>` 思维链、`tool_use`/`turn.progress` 轨迹、宿主机路径、`SOUL.md`/`AGENTS.md`/`MEMORY.md`/`SKILL.md` 及凭据，且严格保证仅 Super Agent Lead 可对外发声。

### 3. 白盒 DSH Cordis 内核上的非对称 Lead–Partner 协同
- **默认委派 + 验证先行**：基于 `profiles/agentnet/cordis.patch.yml`（`@deepseek-ai/dsh`），高推理 **Super Agent Lead** 会话（默认 `deepseek-account/deepseek-v4-pro`）先确立 1 行可运行验证命令，再以 `<300 词` 增量简报委派给进程内可续接的 **Partner Worker** 会话（`:wid`，默认 `deepseek-account/deepseek-flash`）。
- **热上下文续接与 Thread Fast-Path**：绑定到同一 `thread_id` 的后续轮次直接命中 Thread Fast-Path，持续复用同一热 Partner `:wid`（`activation_count` 递增，避免重复冷启动）。
- **25 步预算与连续 2 次相同错误熔断器**：`PartnerCircuitBreaker` 将单次激活上限锁定为 **25 步**，并在检测到**连续 2 次归一化后完全相同的工具报错**时立即熔断循环，把已修改文件与错误现场升级回 Lead 进行根因恢复。

### 4. 三层缓存不变 `Background Truth` 与 Pre-LLM 溢出控制
- 彻底消除长程对话中的**上下文腐烂（Context Rot）**与**压缩洗白（Compaction Laundering）**，同时最大化 Prefix KV Cache 命中率：
  - **L0 冻结纪元基座（`BG-Base`，`epoch.vN.md`）**：在活跃 Epoch 期间保持字节级严格不变（SHA-256 校验），绝不在任务中途重写。
  - **L1 仅尾追加 `YAMATO` 事实账本（`BG-Delta`，`deltas.vN.jsonl`）**：机械记录已验证的文件变更、验证退出码、约束条件、已排除死胡同及 Spill 指针（`seq`、`wid`、`exitCode`）。
  - **L2 工作区与 `SpillLocator` 指针**：Pre-LLM `spill-policy` 在入模前将超限大输出（`maxInlineTokens: 2048`）截断落盘至 `spill://local/...`（`GET /spills/:locator`）；白盒 `SessionSurfaceSnapshot`（`GET /workers/:wid/context`）显式区分当前/被覆盖/仅日志事件；`RefGraph` 多跳召回（`GET /api/refgraph/recall`）配合 SQLite WAL FTS5 全文检索（`POST|GET /sessions/search`）实现无损按需回溯。
- **仅空闲期 EOQ 批量归档**：Epoch 轮转（`POST /agents/:sa_id/bg/compact`）仅在所有 Worker 空闲时执行（运行期拒绝压缩，除非显式传入 `--force`），将 `BG-Delta` 汇总滚入下一纪元 `epoch.v(N+1).md`。

### 5. 严格脑手分离（`LayerFS` 与 `Obscura` 零凭据沙箱）
- **子进程零凭据环境**：`scrubBrainCredentialsEnv` 在拉起任何 Hand 或 BYOM 子进程前彻底剥离 OAuth 令牌、LLM API Key、管理员 Token 与 `DSH_HOME`，确保所有秘钥仅驻留在宿主机 Brain 中。
- **写时复制 `LayerFS` 工作区（`/workspaces/:wid`）**：每个 Worker `:wid` 在隔离 Hand 中运行，支持即时 `changes`、`fork`、`publish` 与 `discard`（`POST /workers/:wid/hand/fork|publish|discard`），并内置 `git-worktree` 与 `sandbox-dir` 自动降级。
- **加固 `Obscura` 浏览器与 BYOM 远程节点**：将 `agentnet browse` 封装在 macOS Seatbelt（`sandbox-exec`）或 Linux `bwrap` 网络/文件沙箱中，隔离 `0700`/`0600` 存储目录并内核级封堵 `100.64.0.0/10` Tailnet SSRF；`BYOM` 远程执行（`agentnet byom`）同样运行在纯净零凭据隔离环境中。

### 6. CC-Switch 统一模型与密钥开关面板 + 16-Token 实时探针
- **单页管理 Role Slots 与多源凭据**：统一将 `LEAD`、`PARTNER`、`WATCHDOG` 角色槽位绑定至多厂商 OAuth 订阅（`anthropic`、`openai-codex`、`github-copilot`、`kimi-coding`、`xai`、`openrouter`、`meta`、`radius`、`deepseek-account`、`google-ai-ultra`）及自定义 API/中转预设（`openai-responses`、`openai-completions`、`anthropic-messages`、`google-generative-ai`）。
- **双写原子落盘与 KV Cache 无损切换**：在文件排他锁与乐观锁 `expectedRevision` 保护下，将密钥原子写入 `0600` `.credentials.yaml`，并将无密钥配置写入 `agentnet-providers.patch.yml`。默认切换角色模型时保留正在运行的 Worker KV Cache（`applyToRunningWorkers=false`），支持按需通过 `--apply` 立即生效。
- **真实 16-Token 流式探针**：`POST /api/settings/providers/probe` 与 `agentnet switchboard probe <id>` 会对四大传输协议发起真实 16-token 流式 TTFT 握手探测，失败时返回精准协议不匹配诊断与 `suggestedApi` 建议。

### 7. Obsidian 暗色像素便当控制台与 Snapzy 因果分拣画布
- **零外部 CDN 的纯静态工作台**：直接构建至 `packages/dashboard/dist/`，零外链、零后端代码耦合（无头服务器可通过 `--no-ui` 关闭静态托管）。
- **Snapzy 实时分拣画布与白盒检视**：提供 `Inbox → Node Router → You / Super Agent 泳道` 正交 SVG 路由总线的因果画布（点击任意卡片可展开溯源弹窗）、按名称与子域名标识创建 `+ 新建 Super Agent`、实时检视 `/workers/:wid` 并热执行 `steer()` / `switch-model`、3 层 Background Truth 驾驶舱卡片，以及 4 种 Archetype / 8 种状态的响应式像素 **Agent Identity Card**。

---

## 系统架构图

```mermaid
flowchart TB
    subgraph Clients["接入客户端与四网零信任入口"]
        UI["Obsidian 像素便当控制台<br/>(环回同源免密 + CSRF 校验)"]
        CLI["agentnet 命令行<br/>(HTTP / UDS 客户端)"]
        TS["Tailnet 远端设备<br/>(/_ts/&lt;secret&gt; 与 UDS WhoIs)"]
        EXT["外部租户与对等节点<br/>(/api/edge/* 回源密钥与 Ed25519)"]
    end

    subgraph NodeRouter["Node Router 守护进程 (agentnetd :4847 · ~/.agentnet)"]
        AUTH["AuthGate 与 TenantLedger<br/>(402 额度 / 429 限流 / TraceScrubber)"]
        EX["子域名归一化与 MTA 交换机<br/>(direct / cap: / topic: / upstream / Inbox)"]
        REG["SuperAgentRegistry 与 ThreadStore<br/>(O(1) Lead 直通与人工接管)"]
        SW["CC-Switch 模型开关与 OAuth 桥<br/>(.credentials.yaml 0600 + Cordis 补丁)"]
        CAS["双通道 CAS BlobStore 与 PeerMesh<br/>(&lt;=16KB 控制通道 + 流式 SHA-256)"]
    end

    subgraph SuperAgentKernel["白盒 DSH Cordis 内核 (Brain)"]
        LEAD["Super Agent Lead 会话<br/>(验证门禁 + &lt;300 词增量简报)"]
        PARTNER["可续接 Partner Workers (:wid)<br/>(25 步上限 / 2 次同错熔断器)"]
        BG["3 层 Background Truth<br/>(L0 冻结基座 + L1 YAMATO + L2 Spill/FTS5)"]
    end

    subgraph Hands["零凭据隔离 Hands"]
        LFS["LayerFS / GitWorktree / SandboxDir<br/>(fork / changes / publish / discard)"]
        OBS["Obscura 浏览器沙箱<br/>(Seatbelt / bwrap · 封禁 100.64.0.0/10)"]
        BYOM["BYOM 远程执行节点<br/>(Clean-Env 隔离运行)"]
    end

    UI -->|"X-AgentNet-UI: 1"| AUTH
    CLI -->|"Bearer / UDS"| AUTH
    TS -->|"Tailscale Serve"| AUTH
    EXT -->|"X-Origin-Pull-Secret"| AUTH

    AUTH --> EX --> REG
    REG --> LEAD
    SW -.->|"角色槽位与 16-Tok 探针"| LEAD
    SW -.->|"角色槽位"| PARTNER
    LEAD -->|"委派并复用 :wid"| PARTNER
    PARTNER -.->|"熔断升级"| LEAD
    LEAD <--> BG
    PARTNER -->|"YAMATO 增量与 Spill"| BG
    CAS <-->|"Spill / 产物拉取"| BG

    PARTNER -->|"scrubBrainCredentialsEnv"| LFS
    PARTNER -->|"stdio MCP"| OBS
    REG -.->|"零凭据执行"| BYOM
```

### Lead–Partner 协同与三层 Background Truth 流水线

```mermaid
flowchart LR
    IN["Trigger / 子域名入口<br/>(&lt;sa_id&gt;.agents.example.com)"] --> FP{"是否命中已绑定<br/>Thread Fast-Path?"}
    FP -->|"未绑定 / /v1/inbox"| TRIAGE["FastFilter 与 MTA 分拣<br/>(路由至 Super Agent 或 You)"]
    FP -->|"已绑定 thread_id (0 路由 LLM)"| LEAD
    TRIAGE --> LEAD["Super Agent Lead<br/>设定 1 行验证门禁 + &lt;300 词简报"]

    LEAD -->|"复用或创建 :wid"| WORKER["可续接 Partner :wid<br/>(零凭据 Hand 工作区)"]
    WORKER --> GATE{"熔断门禁<br/>(&lt;=25 步，&lt;2 次连续相同报错)"}
    GATE -->|"触发熔断"| ESC["中止循环并升级<br/>将改动文件与错误现场交回 Lead"]
    GATE -->|"验证通过"| YAMATO["追加 L1 YAMATO 增量账本<br/>(deltas.vN.jsonl)"]

    BASE["L0 冻结 BG-Base<br/>(epoch.vN.md · 字节级 SHA-256 不变)"] --> KV["Prefix KV Cache + L2 Spill/FTS5"]
    YAMATO --> KV
    YAMATO -.->|"仅空闲期 EOQ 轮转"| COMPACT["归档滚入 epoch.v(N+1).md"]
```

---

## Monorepo 目录结构

| 包 / 路径 | 核心职责 | 运行时依赖 | 产物定位 |
| :--- | :--- | :--- | :--- |
| [`packages/protocol`](./packages/protocol/package.json) | 规范常量（`:4847`、`~/.agentnet`、`AGENTNET_*`）、子域名与 MTA 寻址解析器、v4 与 Switchboard Schema、错误码 | `0` | `@agentnet/protocol` |
| [`packages/daemon`](./packages/daemon/package.json) | `agentnetd` HTTP/SSE/UDS 服务端、AuthGate、Node Router、DSH Lead/Partner 内核、3 层 BG Truth、LayerFS/Obscura/BYOM Hands、CC-Switch、PeerMesh、TenantLedger、TraceScrubber、`launchd`/`systemd` 服务管理 | `0` | `@agentnet/daemon` |
| [`packages/cli`](./packages/cli/package.json) | 零依赖 `agentnet` HTTP/UDS 客户端（`agent`、`auth`、`switchboard`、`thread`、`worker`、`search`、`recall`、`speculative`、`watchdog`、`byom`、`trigger`、`overview`、`approve`、`router`、`daemon`、`ui`、`doctor`） | `0` | `@agentnet/cli` |
| [`packages/dashboard`](./packages/dashboard/package.json) | 静态 Obsidian 像素便当控制台（`Snapzy` 路由画布、`Stage`、`Telemetry`、`CC-Switch`、`Identity Card`），构建产物位于 `dist/` | `0` | `@agentnet/dashboard` |
| [`profiles/agentnet/cordis.patch.yml`](./profiles/agentnet/cordis.patch.yml) | 基于 `sdk-preset` 的 Cordis 补丁，定义 `lead`、`partner`、`router`、`watchdog`、`architect`、`coder`、`researcher` 预设、SQLite WAL FTS5 检索与 `2048` token Pre-LLM Spill 策略 | `—` | DSH 运行时配置补丁 |
| [`docs/`](./docs/01-architecture-and-addressing.md) | 系统架构与 CDN 寻址、形式化一致模型、三锁零信任鉴权设计文档 | `—` | 架构设计文档 |
| [`scripts/doctor.mjs`](./scripts/doctor.mjs) | 仓库不变量检查（`--json`）与全量自动化测试执行器（`--test`） | `0` | 巡检与测试入口 |

---

## 环境要求

- **必需**：`Node.js >= 20`（零第三方 npm 运行时依赖）。
- **可选外部运行时**：
  - `dsh`（`@deepseek-ai/dsh` / `AGENTNET_DSH_BIN`）：用于真实 Cordis SDK 与无头模型执行（内置 `mock` 驱动可在无外部模型密钥的情况下完整运行所有路由、内核与沙箱测试）。
  - `layerfs`（`AGENTNET_LAYERFS_BIN`）：用于写时复制（CoW）文件系统工作区（内置 `git-worktree` 与 `sandbox-dir` 自动回退）。
  - `obscura`（`AGENTNET_OBSCURA_BIN`）：用于 Seatbelt/bwrap 浏览器沙箱与 CDP 检视。
  - `tailscale`（`AGENTNET_TAILSCALE_BIN`）：用于 Tailscale Serve HTTPS 接入与 UDS `WhoIs` 校验。

---

## 快速开始

```sh
# 1. 运行仓库结构审计与全部 60 项自动化测试
npm test

# 2. 重新构建静态像素控制台资源（dist/ 已预构建）
npm run build:dashboard

# 3. 前台启动守护进程（:4847，~/.agentnet）
npm start
# 或在无头 / 局域网服务器模式启动：
./packages/daemon/bin/agentnetd.mjs --port 4847 --no-ui --bind-lan

# 4. 或安装为系统后台常驻服务（macOS launchd / Linux systemd --user）
./packages/cli/bin/agentnet.mjs daemon install --port 4847
./packages/cli/bin/agentnet.mjs daemon status --json

# 5. 在 Node Router 上管理具名 Super Agent
agentnet agent create --name "Code Architect" --subdomain architect \
  --purpose "Architecture & implementation" --capabilities "cap:code,cap:arch"
agentnet agent list
agentnet agent inspect architect
agentnet agent bg architect

# 6. 接入 OAuth / 中转站密钥并执行 16-token 流式 TTFT 探针
agentnet auth flows
agentnet switchboard status
agentnet switchboard set my-relay --preset codex-relay \
  --base-url https://relay.example.com/v1 --api-key "<API_KEY>"
agentnet switchboard probe my-relay
agentnet switchboard roles --lead deepseek-account/deepseek-v4-pro --partner deepseek-account/deepseek-flash

# 7. 下发 Trigger、检视白盒 Worker 并检索会话
agentnet trigger architect --text "Audit module exports and verify tests"
agentnet worker list
agentnet search "module exports"
agentnet send --to architect --text "Check status" --wait-reply
```

### 可选 Tailscale 零信任暴露

在本地启动 `:4847` 的 `agentnetd` 后，可将 Tailscale Serve 绑定至自动生成的 `0600` 密钥路径（`~/.agentnet/router/tailnet-ingress.secret`）：

```sh
tailscale serve --bg --https=4847 "http://127.0.0.1:4847/_ts/$(cat ~/.agentnet/router/tailnet-ingress.secret)"
```

远端 Tailnet 设备访问 `https://my-node.tailnet.ts.net:4847` 时会通过 `Tailscale-User-Login` / `WhoIs` 校验身份，而本机 localhost TCP 无法伪造 Tailnet 请求头。

---

## CLI 与双平面 HTTP API 概览

### 主要 CLI 命令组（`agentnet --help`）
- **Node Super Agents 与消息**：`agent <list|create|inspect|bg>`、`create`、`ps`、`inspect`、`start`、`stop`、`remove`、`send`、`reply`、`logs`、`browse`、`publish`、`unpublish`、`published`、`runner`
- **认证与模型开关面板**：`auth <flows|status|login|respond|logout>`、`switchboard <status|set|probe|roles|remove>`（别名：`models`）
- **DSH 内核与 RefGraph**：`thread <list|show|subscribe|unsubscribe|takeover|resume>`、`worker <list|create|inspect|context|steer|switch-model|hand|stop>`、`search`、`recall`、`speculative <run|list>`、`watchdog <status|tick|ask>`、`byom <register|list|remove|exec>`、`trigger`、`overview`、`approve`
- **路由器、网格与守护进程**：`status`、`identity`、`peer <list|add|remove|ping|agents>`、`upstream <show|set|clear>`、`inbox`、`watch`、`ack`、`blob-get`、`gc`、`dlq <list|replay>`、`tenant`、`daemon <install|status|restart|logs|uninstall>`、`ui`、`capabilities`、`doctor [--test]`

### HTTP 双平面接口（`:4847`）
- **External Delivery Plane** *（面向宿主令牌与受限 `an_pub_*` 租户令牌）*：
  - `GET /profile`（或 `/api/profile`）— 公开 Super Agent 档案与子域名解析信息
  - `POST /v1/inbox` — 无固定收件人的 MTA / 收件箱智能分拣（`FastFilter` -> Super Agent 或 `You`）
  - `POST /v1/triggers`（或 `/agents/:sa_id/v1/triggers`）— 子域名 / Thread 绑定直通入口
  - `GET /v1/threads/:thread_id` — 作用域隔离的 Thread 与关联 Worker 状态查询
  - `GET /api/published`、`POST /api/published/:slug/invoke` — 外部计费能力目录与调用
- **Internal Control Plane** *（环回 UI 同源免密、Tailnet `WhoIs` 或 `an_adm_*` 管理员令牌）*：
  - `GET /api/health`、`GET /api/capabilities`、`GET /api/events`（SSE）、`GET /api/console/agentnet`
  - `GET|POST /node/agents`、`GET /node/agents/:sa_id`、`GET /agents/:sa_id/bg`、`POST /agents/:sa_id/bg/compact`
  - `GET|POST /workers`、`GET /workers/:wid`（`<1 KB` 状态脉冲）、`GET /workers/:wid/context`、`POST /workers/:wid/steer`、`POST /workers/:wid/switch-model`、`GET /workers/:wid/hand/changes`、`POST /workers/:wid/hand/{fork,publish,discard}`
  - `GET /spills/:locator`、`GET|POST /sessions/search`、`GET /api/refgraph/recall`
  - `GET|POST /auth/flows`、`GET /api/settings/switchboard`、`PUT /api/settings/providers/:id`、`POST /api/settings/providers/probe`、`POST /api/settings/providers/:id/probe`、`PUT /api/settings/roles`
  - `POST /api/router/inbox`、`POST /api/router/you/:itemId/resolve`、`POST /api/router/messages`、`PUT|GET /api/router/blobs/:sha256`、`POST|GET /api/router/peers`、`GET|POST /api/watchdog/*`、`GET|POST /api/byom/nodes/*`

---

## 环境变量

| 变量名 | 默认值 | 用途 |
| :--- | :--- | :--- |
| `AGENTNET_HOME` | `~/.agentnet` | 状态根目录（路由账本、Super Agent 目录、CAS Blobs、`.credentials.yaml`、日志） |
| `AGENTNET_HOST` / `AGENTNET_PORT` | `127.0.0.1` / `4847` | 守护进程监听地址与端口（`AGENTNET_URL` 可覆盖 CLI 目标） |
| `AGENTNET_SOCKET` | `—` | 让 CLI 直接通过 Unix Domain Socket 通信 |
| `AGENTNET_TOKEN` / `AGENTNET_ADMIN_TOKEN` | 自动生成（`0600`） | 覆盖 CLI 或守护进程的管理员 Bearer 令牌 |
| `AGENTNET_PUBLIC_DOMAIN` | `agents.example.com` | `<sa_id>.<domain>` 子域名寻址基础域名 |
| `AGENTNET_TRUSTED_TAILNET_USERS` | `—` | 逗号分隔的可信 Tailscale 登录用户列表 |
| `AGENTNET_ORIGIN_PULL_SECRET` / `AGENTNET_ORIGIN_PULL_REQUIRED` | `—` / `false` | 校验 `/api/edge/*` 的 `X-Origin-Pull-Secret` 或封禁非 Edge 直连流量 |
| `AGENTNET_DSH_BIN` / `DSH_HOME` | 自动探测 / `~/.dsh` | 指定 `dsh` 可执行文件路径与 DSH 状态目录 |
| `AGENTNET_LAYERFS_BIN` / `AGENTNET_OBSCURA_BIN` / `AGENTNET_TAILSCALE_BIN` | 自动探测 | 覆盖外部沙箱或 Tailscale 可执行文件路径 |

---

## 架构深度文档

- [01 · 系统架构与寻址体系（Network + CDN 融合视角）](./docs/01-architecture-and-addressing.md)
- [02 · AgentNet 形式化系统建模](./docs/02-formal-model.md)
- [03 · 融合「MAC + IP + CDN」的三锁零信任鉴权模型](./docs/03-auth-and-security-model.md)

---

## 验证与测试

运行仓库巡检与完整自动化测试套件（共 9 个测试文件、18 个测试套件、60 个测试用例，覆盖 `@agentnet/protocol`、`@agentnet/daemon`、`@agentnet/cli`、`@agentnet/dashboard`、四网鉴权、DSH Lead/Partner 熔断器、三层 Background Truth、LayerFS CoW 隔离、CC-Switch 16-token 探针与 Obscura CDP UI 端到端测试）：

```sh
npm test
# 或直接运行：
node scripts/doctor.mjs --test
```

## 许可证

[MIT](./LICENSE) © 2026 xianxianxianyu
