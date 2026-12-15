# 03 · 融合「MAC + IP + CDN」的三锁零信任鉴权模型

## 1. 为什么传统单一鉴权在 Super Agent 网络里必然失效？

如果只借用传统网络或 Web 的某一层鉴权，都会留下致命盲区：

| 单一方案 | 缺失的维度 | 典型攻击 / 故障场景 |
| :--- | :--- | :--- |
| **只靠 Tailnet IP / WireGuard**（纯 MAC 级） | 缺乏**应用层主体与资源粒度** | 同一台机器上跑着多个工具/进程，或 Agent 被网页 Prompt Injection 劫持，拿着机器身份直接跨权调用另一个 Super Agent 或删库 |
| **只靠静态 API Key / Bearer Token**（纯 L7 级） | 缺乏**物理节点绑定（MAC）** | Token 一旦被日志打印或泄露，攻击者在任意网络/机器上都能重放调用 |
| **直连 Worker IP（无 CDN Origin Shield）** | 缺乏**统一策略与租约围栏** | 客户端绕过 Message Router 直连某台机器，绕开限流、审计，甚至触发多机并发写爆 LayerFS / Obscura `cookies.json` |

因此，AgentNet 将 **L2/L3（Tailnet MAC）× L4（CDN Origin Shield）× L7（能力令牌 Capability Token）** 焊死成**三锁联动鉴权（Triple-Lock Zero-Trust Auth）**。

---

## 2. 三锁鉴权模型设计

### 锁一（L2/L3 · MAC 层）：Tailnet 加密机器身份（WhoIs）
- **载体**：Tailscale WireGuard 隧道自带的加密 `NodeKey` + `Tailscale LocalAPI WhoIs(remoteAddr)`。
- **验证内容**：
  1. 来源 TCP 连接对应的 `NodeKey` 属于当前 Tailnet；
  2. 节点的 `Tags` 合法（如 `tag:owner-device`、`tag:router`、`tag:worker-coder`、`tag:worker-browser`）。
- **核心价值**：**彻底消灭伪造 IP 和内网嗅探**，且无需在客户端配置永久机器密码。

### 锁二（L4 · CDN 回源层）：Origin Shield（Router → Worker 强隔离）
- **机制**：借鉴 Cloudflare Authenticated Origin Pulls，在 Tailscale ACL 层**硬性封堵**普通设备直接访问 Worker 端口：
  - `tag:owner-device` → **只能访问** `tag:router:443`；
  - `tag:router` → **唯一允许访问** `tag:worker:8443`（并叠加内网 CA 签发的双向 **mTLS** 证书校验）。
- **核心价值**：保证所有进入 Super Agent、LayerFS 和 Obscura 的流量**100% 经过 Message Router 的路由、租约围栏与审计日志**，无旁路可钻。

### 锁三（L7 · 应用能力层）：Holder-of-Key Capability Token（防泄露、防越权、防重放）
- **载体**：短时效（如 TTL 5–15 分钟）JWT 或 Macaroon，由 Capability Broker 签发，结构如下：

```json
{
  "iss": "broker.agent.internal",
  "sub": "user:alice",
  "aud": "browser.agent.internal",
  "jti": "tok_01JXYZ...",
  "exp": 1797108000,
  "cnf": {
    "tailnet_node_key": "nodekey:a1b2c3d4..."
  },
  "scope": {
    "bucket_id": "b-99",
    "layerfs_branch": "agentnet/browser/b-99",
    "layerfs_ops": ["read", "write", "commit"],
    "obscura_identity": "research-jp-01",
    "allow_private_net": false,
    "max_usd_budget": 1.50
  }
}
```

- **最关键的安全设计 —— `cnf.tailnet_node_key`（MAC 绑定）**：
  - Router 收到请求时，**实时比对** `WhoIs(conn.RemoteAddr).NodeKey === token.cnf.tailnet_node_key`！
  - **效果**：即使该 Token 被恶意网页或受损进程偷走，只要拿到另一台机器（甚至同一 Tailnet 里的另一台 VPS）去重放，**MAC 层校验瞬间熔断拒止**！
- **子 Agent 委派（Attenuation / 权限衰减）**：
  - 当 `coder` Super Agent 需要调用 `browser` Super Agent 查文档时，使用 Macaroon 或 Broker 换取一个**权限严格收缩的子 Token**：只能读特定 `bucket_id`、禁止写代码分支、禁止访问 `allow_private_net`、预算更低、且 `cnf.tailnet_node_key` 重新绑定到 `coder` 所在 Worker 节点的 `NodeKey`。

---

## 3. 端到端请求与鉴权时序

```mermaid
sequenceDiagram
    autonumber
    participant Client as 调用方 (NodeKey_U)
    participant Broker as Capability Broker
    participant Router as Message Router (Edge VIP)
    participant Dir as Lease Directory
    participant Worker as Worker (NodeKey_B / Tokyo)
    participant LFS as LayerFS Origin Store

    Client->>Broker: 申请访问 browser.agent.internal / b-99<br/>(经 Tailnet，Broker 通过 WhoIs 读取 NodeKey_U)
    Broker-->>Client: 签发短时 HoK Token<br/>(cnf.node_key=NodeKey_U, aud=browser, bucket=b-99)

    Client->>Router: HTTPS POST https://browser.agent.internal/b/99/mcp<br/>Authorization: Bearer <HoK Token>
    Note over Router: 锁一: WhoIs(conn) == token.cnf.node_key?<br/>锁三: 验签 + aud/bucket/exp 匹配?
    Router->>Dir: 查询 (browser, b-99) 有效 Lease
    alt Warm Hit (NodeKey_B 持有有效 Lease)
        Dir-->>Router: holder=NodeKey_B, epoch=7
    else Cold Miss (无热节点 / 原节点失联)
        Dir-->>Router: CAS 分配 NodeKey_B, epoch=8 (cold_mount=true)
    end

    Router->>Worker: Origin Shield mTLS 转发<br/>(附带 Fencing-Epoch=8 + 收缩后的执行 Token)
    Note over Worker: 锁二: 验证来源确为 Router mTLS + ACL<br/>核验 Epoch=8 未过期
    opt Cold Mount
        Worker->>LFS: layerfs workspace mount agentnet/browser/b-99
        LFS-->>Worker: 工作区就绪 + 注入独立 Obscura storage-dir
    end
    Worker->>Worker: Super Agent + Obscura 执行任务
    Worker->>LFS: layerfs workspace commit (附带 Fencing-Epoch=8)
    Worker-->>Router: 返回结构化结果 / Artifact 链接
    Router-->>Client: 响应 + 审计 TraceID
```

---

## 4. 威胁模型与防御矩阵

| 威胁场景 | 触发条件 | 防御机制 |
| :--- | :--- | :--- |
| **Token 泄露跨机重放** | 日志泄露或网页窃取 Bearer Token | `cnf.tailnet_node_key` 与连接 `WhoIs` 不一致，Router 当场拒绝 |
| **跨 Super Agent 越权** | `browser` Agent 被注入后尝试调 `coder` 改本机代码 | Token `aud` 严格绑定子域名 + Broker 仅签发收缩权限子 Token |
| **跨 Bucket 数据串扰** | 两个并发任务访问同一 Worker 节点 | 每个 Bucket 独立 LayerFS 分支挂载目录 + 独立 Obscura `--storage-dir` |
| **Prompt Injection 触发 SSRF** | 恶意网页诱导 Obscura 扫内网 `100.x.y.z` 或 `127.0.0.1` | Obscura 默认禁私网 + `allow_private_net` 由 Token 显式授权（仅 `local-dev` 场景放开）+ Tailnet ACL 禁止 `worker-browser` 访问内网管理端口 |
| **绕过 Router 直连 Worker** | 受损节点尝试直接连 `100.x.y.z:8443` | Tailscale ACL + Origin Shield mTLS 双向拦截，拒绝非 Router 来源 |
| **脑裂并发写坏 Cookie/分支** | 节点网络抖动导致双活 | Directory 单调递增 `Fencing Epoch`，存储层拒绝旧 Epoch 写入 |

---

## 5. 最小可落地 Tailscale 配置草图

### 5.1 Tailscale ACL（HuJSON 概念片段）

```jsonc
{
  "tagOwners": {
    "tag:owner-device":  ["autogroup:admin"],
    "tag:router":        ["autogroup:admin"],
    "tag:worker-coder":  ["autogroup:admin"],
    "tag:worker-browser":["autogroup:admin"],
    "tag:origin-store":  ["autogroup:admin"]
  },
  "acls": [
    // 1. 人类设备只能访问 Edge Router（443）和 Capability Broker，禁止直连 Worker
    {
      "action": "accept",
      "src": ["tag:owner-device"],
      "dst": ["tag:router:443", "tag:router:8444"]
    },
    // 2. Origin Shield：只有 Router 能访问 Worker 执行端口（8443）
    {
      "action": "accept",
      "src": ["tag:router"],
      "dst": ["tag:worker-coder:8443", "tag:worker-browser:8443"]
    },
    // 3. Worker 只能按职责访问对应的 LayerFS Origin Store
    {
      "action": "accept",
      "src": ["tag:worker-coder", "tag:worker-browser"],
      "dst": ["tag:origin-store:5432"]
    }
  ]
}
```

### 5.2 Split DNS + 通配符映射（从 IP+Path 切到 Subdomain）

1. 在 Tailscale Admin Console → **DNS → Nameservers → Add nameserver → Restrict to domain (`Split DNS`)**：
   - Domain：`agent.internal`
   - Nameserver：指向你自建的轻量 CoreDNS（跑在 Router 节点上），配置一条通配符记录：
     ```text
     *.agent.internal  IN  A  <Edge-Router-TailVIP-or-Pool-IPs>
     ```
2. 证书方案：
   - 纯私网内使用自建内网 CA（如 `step-ca` / `mkcert`）签发 `*.agent.internal` 泛域名证书，信任根装入本机和 Worker 容器；
   - 若你已有公网域名（如 `*.agent.yourdomain.com`），可直接用 **ACME DNS-01**（Cloudflare API）免费拿公开受信任的泛域名 Let's Encrypt 证书，但把 A 记录解析到你的私有 Tailnet IP（**公开可信证书 + 纯内网私有可达**，所有客户端零证书告警）。
