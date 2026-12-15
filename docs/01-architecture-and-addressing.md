# 01 · 系统架构与寻址体系（Network + CDN 融合视角）

## 1. 总体四平面架构

AgentNet 将「消息路由、Super Agent 执行、LayerFS 状态层、Obscura 浏览器引擎」抽象为与现代 CDN 同构的**四个正交平面**：

```mermaid
flowchart TB
    subgraph Clients["调用方（Tailnet 内可信设备 / 外部 Webhook 网关）"]
        U1["Owner CLI / Desktop / Mobile<br/>(Tailnet NodeKey: mac-laptop)"]
        U2["外部消息网关<br/>(Slack / Telegram / Webhook)"]
    end

    subgraph Control["控制与鉴权平面 (Control & Auth Plane)"]
        Auth["Identity & Capability Broker<br/>(WhoIs 校验 + HoK Token 签发)"]
        Dir["Service & Lease Directory<br/>(Agent Pool + Bucket 租约表 + Fencing Epoch)"]
        DNS["Split DNS / MagicDNS<br/>(*.agent.internal → Edge VIP)"]
    end

    subgraph EdgeIngress["边缘入口与路由平面 (Message Router / CDN Edge)"]
        R1["Message Router (Anycast / TailVIP)<br/>1. 规范化 URI (Subdomain / Path)<br/>2. 三锁鉴权校验<br/>3. 能力过滤 + 一致性哈希路由"]
    end

    subgraph ComputePool["分布式计算节点池 (Tailnet Nodes = MAC 实体)"]
        subgraph NodeA["Node A: Mac mini (macOS arm64)<br/>MAC: NodeKey_A / Tags: local,coder"]
            SA_A["Super Agent Runtime<br/>(coder / architect)"]
            WS_A["LayerFS Mounted Workspace<br/>(Hot Cache: branch b-42)"]
            OB_A["Obscura Local (allow-private-net)<br/>(E2E 验证本地 dev server)"]
        end

        subgraph NodeB["Node B: Tokyo VPS (Linux x86_64)<br/>MAC: NodeKey_B / Tags: jp-egress,browser"]
            SA_B["Super Agent Runtime<br/>(browser / research)"]
            WS_B["LayerFS Mounted Workspace<br/>(Hot Cache: branch b-99)"]
            OB_B["Obscura Stealth (JP Egress)<br/>(独立 --storage-dir 隔离)"]
        end
    end

    subgraph Origin["持久化源站平面 (CDN Origin)"]
        LFS_Code["LayerFS Shared Store (Code & Artifacts)<br/>PostgreSQL + 去重对象块"]
        LFS_Cred["Private Identity Vault Store<br/>(受控 Cookie / Identity 加密层，禁止对外 Publish)"]
    end

    U1 -->|"HTTPS / WSS / MCP (WireGuard)"| R1
    U2 -->|"Signed Webhook → Internal Token"| R1
    U1 -.->|"DNS 解析"| DNS
    R1 -.->|"校验身份 / 查 Bucket 租约"| Auth
    R1 -.->|"查询热节点 / 抢占租约"| Dir

    R1 -->|"Origin Shield (mTLS + Epoch)<br/>coder.agent.internal/b/42"| SA_A
    R1 -->|"Origin Shield (mTLS + Epoch)<br/>browser.agent.internal/b/99"| SA_B

    SA_A --- WS_A
    SA_A --- OB_A
    SA_B --- WS_B
    SA_B --- OB_B

    WS_A <-->|"Cold Mount / Commit / Rewind"| LFS_Code
    WS_B <-->|"Cold Mount / Commit / Rewind"| LFS_Code
    OB_B <-->|"受控读取 / 写回登录态"| LFS_Cred
```

### 为什么这套架构必须引入 CDN 范式？

普通微服务（K8s Service + 无状态 Pod）假设后端实例是**完全无状态、随处等价**的；但 Super Agent 系统恰好相反：
1. **重状态热缓存价值极高**：一个正在工作的 Bucket 里，LayerFS 已经挂载好依赖树、Super Agent 进程里有上下文缓存、Obscura 进程里维持着活页面/V8 堆/登录态——每次请求尽量命中**同一个热节点（Edge Cache Hit）**，延迟和开销能降一个量级。
2. **又必须能随时跨机迁移（Origin Pull）**：因为底层有 **LayerFS** 作为共享提交历史（Origin），任意一台 Tailnet 机器挂掉或过载，另一台机器只需 `layerfs workspace mount <proj> <branch>` 就能瞬间重建工作区继续干活（**Edge Cache Miss → 回源拉起**）。
3. **节点能力天然异构（Geo / Hardware PoP）**：你的 Mac mini 适合本地 Apple Silicon 开发、跑私有代码、访问局域网服务；东京 VPS 适合跑 `Obscura --stealth` 出海采集和 24/7 定时巡检；未来租的 GPU 节点适合跑本地模型。这和 CDN 按地理位置/算力特性划分 PoP 池完全同构。

---

## 2. 现代网络 + CDN 概念到 AgentNet 的精确映射

| 维度 | 经典网络 / CDN 机制 | 在 AgentNet 中的工程落点 | 解决的核心问题 |
| :--- | :--- | :--- | :--- |
| **L2 物理层身份** | MAC 地址（网卡硬件烧录） | **Tailnet `NodeKey` + Machine ID**（WireGuard 公钥加密绑定） | 机器级强身份，不可伪造、不可通过改 IP 冒充 |
| **L3 拓扑与虚拟入口** | 单播 IP vs Anycast VIP / ECMP | 节点单播 Tailnet IP（如 `100.64.0.10`）仅作管理/直连；对外暴露 **Service VIP / Edge Router Pool** | 解耦「服务地址」与「具体哪台机器」，支持多机冗余与滚动切换 |
| **L4/L7 服务寻址** | Hostname / Subdomain + SNI | **`<agent>.agent.internal`**（如 `coder.agent.internal`） | 按 Super Agent 维度独立配置路由池、TLS 证书、浏览器 Origin 与权限边界 |
| **L7 缓存键与亲和** | CDN Cache Key + 一致性哈希 | **`(agent_id, bucket_id)`**（URL Path `/b/<bucket_id>`） | 保证同一会话/任务流稳定命中已热挂载 LayerFS 与 Obscura 的同一节点 |
| **边缘缓存命中/回源** | Cache Hit / Origin Pull | **Warm Hit**（热进程直通）vs **Cold Mount**（节点拉起 LayerFS 分支并恢复 Obscura Storage） | 兼顾热态低延迟与跨机无损容灾 |
| **回源防护** | CDN Origin Shield / Authenticated Origin Pulls | Worker 拒绝任何非 Router 节点的直连（Tailnet ACL + mTLS） | 杜绝绕过统一鉴权、限流、审计的旁路访问 |
| **缓存失效 / 回滚** | CDN Purge / Versioned URL | **`layerfs branch rewind / fork`** + 强制递增 Bucket Fencing Epoch | Agent 跑偏或并行探索时，瞬时切回干净历史点，旧节点写请求自动失效 |

---

## 3. 核心抉择：Subdomain vs `IP/path` 深度拆解

你提到的纠结非常精准：

> Tailnet 里一台机器一个网络地址（类似 MAC），但逻辑 IP/服务可以指向多台机器。那访问不同 Super Agent 时，应该用 **子域名**（如 `agent1.agent.internal`），还是 **路径**（如 `100.64.0.10/agent1` 和 `100.64.0.10/agent2`）？

### 3.1 六维架构对比

| 评估维度 | 方案 A：Subdomain 区分 Agent<br/>`https://coder.agent.internal/b/42/...` | 方案 B：单 IP + Path 区分 Agent<br/>`https://100.64.0.10/agent1/b/42/...` |
| :--- | :--- | :--- |
| **1. 多机分流 / CDN 路由** | **极佳**：不同 Agent 可在 DNS/Anycast 层直接指向不同机器池（如 `browser`→东京，`coder`→Mac mini），零绕路 | **受限**：所有 Agent 共享一个 IP，必须全量进同一台 L7 反代再二次转发（跨机 hairpinning，白增一跳延迟与单点故障） |
| **2. 浏览器同源安全（SOP）** | **原生隔离**：`agent1.*` 和 `agent2.*` 属于不同 Origin，Cookie / localStorage / CORS / CSP 彻底隔离 | **同源污染风险**：`/agent1` 与 `/agent2` 共享同一 Origin，前端面板或 WebSocket Cookie 极易串域 |
| **3. 协议纯净度（MCP / CDP / WS / gRPC）** | **零侵入**：子路径完全留给业务与协议（`/mcp`、`/cdp`、`/b/42/stream`），不用写脆弱的 Path Rewrite 规则 | **路径污染**：下游 MCP/CDP/前端资产必须感知前缀 `/agent1`，极易在重定向和 WebSocket Upgrade 时踩坑 |
| **4. TLS / SNI 与鉴权受众（`aud`）** | **L4 可见**：不解密 HTTP 就能按 SNI 路由或限流；JWT 的 `aud` 天然对应标准 Hostname | **仅 L7 可见**：必须先终结 TLS 并解析完整 HTTP Header 才能决定发给谁 |
| **5. 零配置上手成本** | 需要配一次 Split DNS（如 Tailscale Split DNS / CoreDNS）+ 内网 CA/通配符证书 | **Day-1 零配置**：拿到 Tailscale IP 立即可用，无需改任何 DNS |
| **6. 动态扩缩 Agent 数量** | 配合通配符解析 `*.agent.internal` + 通配符证书，新增 Agent 同样零改动 | 新增 Agent 仅改反代路由表，零改动 |

### 3.2 推荐设计：分层分工 + 双入口规范化（Canonical Normalizer）

**不要在同一个维度争论二选一，而是给它们分配各自最擅长的层级：**

1. **Subdomain = Super Agent（服务边界 / 路由池 / 安全 Origin）**
2. **Path = Bucket + Resource（状态分片 / Cache Key / 协议端点）**

标准规范地址（Canonical URI）定义为：

```text
https://<agent>.<zone>/b/<bucket_id>/<endpoint>

示例：
- https://coder.agent.internal/b/stella-auth-refactor/messages
- https://coder.agent.internal/b/stella-auth-refactor/mcp
- https://browser.agent.internal/b/market-scan-01/cdp
- https://research.agent.internal/b/pot-survey/artifacts/report.md
```

同时，在 **Message Router 入口层** 内置一个轻量 **Route Normalizer**，允许在早期测试或无 DNS 环境里用 **IP + Path 别名** 访问，入口瞬间归一化为同一内部路由元组：

```text
入口形态 1（生产推荐 · Subdomain）:
  https://coder.agent.internal/b/42/messages
                                             ──┐
                                               ├──▶  CanonicalRoute {
入口形态 2（开发兜底 · IP+Path 别名）:          │       agent:    "coder",
  https://100.64.0.10/a/coder/b/42/messages ──┘       bucket:   "42",
                                                       endpoint: "/messages"
                                                     }
```

**这样设计的工程收益**：
- Super Agent 自身、鉴权 Token 里的 `aud/scope`、LayerFS 的分支命名、Obscura 的存储路径**全部只认 `CanonicalRoute`**，彻底与外部是域名还是 IP 解耦。
- 你今天就可以在 `100.64.0.10/a/coder/b/42/...` 上 5 分钟把原型跑通；明天配好 Tailscale Split DNS 后，直接切到 `coder.agent.internal/b/42/...`，一行 Agent 业务代码都不用改。

---

## 4. 四大核心组件在网络化后的职责边界

1. **Message Router（边缘路由网关）**
   - 唯一对外入口（可部署多副本，通过 Tailscale Service VIP 或 DNS 轮询暴露）。
   - 负责：URI 归一化 → 三锁鉴权 → 语义/显式路由（决定去哪个 Super Agent 和 Bucket）→ 节点亲和调度（查租约表/一致性哈希）→ 故障时触发 Cold Mount 迁移。
   - **绝不直接执行重工具、不挂载 LayerFS、不跑 Obscura**。
2. **Super Agent Worker（无位置绑定的计算单元）**
   - 运行在任意具备匹配标签的 Tailnet 节点上；持有 LLM 推理循环、工具编排与本地会话缓冲。
   - 接收 Router 转发的请求时，必须核验 **Origin Shield mTLS + Capability Token + Fencing Epoch**。
3. **LayerFS（分布式状态源站 + 边缘热缓存层）**
   - 每个 `(agent, bucket)` 对应一条独立的 LayerFS Branch（如 `agentnet/<agent>/b-<bucket_id>`）。
   - 节点接单前挂载该 Branch（热节点直接复用，冷节点秒级挂载）；关键步或空闲驱逐时自动 `commit` 回共享 Store。
   - 当 Super Agent 需要并行探索（Speculation / MCTS / 多视角调研）时，直接 `layerfs branch fork` 出子分支调度到多台机器并行执行，最后只合并/发布胜出分支。
4. **Obscura（按节点标签分布的边缘浏览器引擎）**
   - 每个 Worker 进程按需拉起独立 `obscura mcp` / `obscura serve`，将 `--storage-dir` 指向当前 Bucket 的受控挂载目录。
   - **按出口与用途路由**：
     - 公开互联网抓取 / 反爬采集 → 路由到带 `tag:egress-jp` 的 VPS 节点（`obscura --stealth --platform macos`）；
     - 本地前端自检 / 内网服务调试 → 路由到带 `tag:local-dev` 的开发机节点（`obscura --allow-private-network`）。
