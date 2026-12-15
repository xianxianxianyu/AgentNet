# 02 · AgentNet 形式化系统建模

本文档给出 AgentNet 的**核心实体代数、路由调度函数、状态生命周期状态机，以及分布式并发写入不变量**，作为后续编写 Control Plane / Router / Worker 协议与代码的权威规范。

---

## 1. 核心实体与身份代数

系统由以下 6 个核心对象集合构成：

### 1.1 物理节点（Machine / MAC 等价体）
$$M = \langle \text{node\_key},\; \text{tail\_ip},\; \text{tags},\; \text{caps},\; \text{region},\; \text{health} \rangle$$
- $\text{node\_key}$：Tailnet 颁发的 WireGuard 公钥（全局唯一、不可伪造，对应 **L2 MAC**）。
- $\text{tail\_ip}$：该节点在 Tailnet 内的单播管理 IP（仅作点对点可达，不作服务身份）。
- $\text{caps} \subseteq \{\text{macos-arm64},\; \text{linux-x86\_64},\; \text{gpu},\; \text{obscura-render},\; \text{obscura-stealth},\; \text{local-lan},\; \text{jp-egress}\}$：节点能力向量。
- $\text{health} = (\text{alive},\; \text{cpu\_load},\; \text{mem\_free},\; \text{active\_buckets})$。

### 1.2 Super Agent 服务（Subdomain 等价体）
$$A = \langle \text{agent\_id},\; \text{fqdn},\; \text{req\_caps},\; \text{pref\_region},\; \text{pool\_selector},\; \text{default\_policy} \rangle$$
- $\text{fqdn} = \text{agent\_id} \mathbin{\Vert} \text{".agent.internal"}$：唯一逻辑服务标识。
- $\text{req\_caps}$：运行该 Super Agent 所需的**硬能力约束**（如 `browser` 需要 `obscura-render + obscura-stealth`）。
- 候选机器池（Origin/Edge Pool）定义为：
  $$\mathcal{P}(A) = \{ m \in \mathcal{M} \mid A.\text{req\_caps} \subseteq m.\text{caps} \;\land\; m.\text{health.alive} = \text{true} \}$$

### 1.3 任务桶 / 会话分片（Bucket / Path & Cache Key 等价体）
$$B = \langle \text{bucket\_id},\; \text{agent\_id},\; \text{owner},\; \text{lfs\_ref},\; \text{obscura\_id},\; \text{lease} \rangle$$
- **全局缓存键（Cache Key）**：$K = (\text{agent\_id},\; \text{bucket\_id})$。
- $\text{lfs\_ref} = (\text{store},\; \text{project},\; \text{branch},\; \text{head\_commit})$：该 Bucket 绑定的 LayerFS 代码/产物分支。
- $\text{obscura\_id} \in \text{Option}\langle \text{IdentityRef} \rangle$：可选绑定的独立私有浏览器身份（Cookie + localStorage + proxy 模板）。
- $\text{lease} = (\text{holder\_node\_key},\; \text{epoch} \in \mathbb{N}^+,\; \text{expires\_at})$：**单写者租约与单调递增围栏号（Fencing Token）**。

### 1.4 规范请求信封（Canonical Message Envelope）
$$E = \langle \text{msg\_id},\; \text{caller},\; \text{route}=(A, B, \text{endpoint}),\; \text{cap\_token},\; \text{idempotency\_key},\; \text{payload} \rangle$$

---

## 2. CDN 风格路由与调度函数 $\mathcal{R}$

给定一条通过鉴权的规范请求 $E$（目标为 $K = (A, B)$），Message Router 的调度函数 $\mathcal{R}(K, \mathcal{M}, \mathcal{L})$ 按以下严格顺序决策：

$$\mathcal{R}(K) = \begin{cases}
(m_{\text{holder}},\; \text{WARM\_HIT}) & \text{if } \text{ValidLease}(K) \;\land\; m_{\text{holder}} \in \mathcal{P}(A) \;\land\; \neg\text{Overloaded}(m_{\text{holder}}) \\[6pt]
(m^*,\; \text{COLD\_MOUNT}) & \text{otherwise, where } m^* = \arg\max_{m \in \mathcal{P}(A)} \text{Score}(K, m)
\end{cases}$$

### 2.1 冷启动 / 迁移打分函数 $\text{Score}(K, m)$

采用 **带界负载的一致性哈希（Consistent Hashing with Bounded Loads）+ 区域/亲和加权**：

$$\text{Score}(K, m) = w_1 \cdot \mathbf{1}[m = \text{RendezvousHash}(K, \mathcal{P}(A))] + w_2 \cdot \text{RegionAffinity}(A, m) + w_3 \cdot \text{CacheWarmth}(K.\text{lfs\_ref}, m) - w_4 \cdot \text{LoadPenalty}(m)$$

其中：
- **Rendezvous Hash（最高随机权重哈希）**：保证集群增删一台机器时，仅 $1/|\mathcal{P}(A)|$ 的 Bucket 需要迁移，其余热缓存全部保活。
- **CacheWarmth**：优先选择 LayerFS 本地对象缓存里已经预热过父 Commit 数据块的节点（减少冷挂载回源流量）。
- **LoadPenalty**：防止单节点过载（当活跃 Bucket 数超过 $1.25 \times \text{avg\_load}$ 时平滑溢出到次优节点）。

---

## 3. Bucket 生命周期状态机（Warm Hit / Cold Mount / Fork / Evict）

每个 Bucket $K = (A, B)$ 在全局视角下遵循严格的状态机流转：

```mermaid
stateDiagram-v2
    [*] --> DORMANT : 创建 Bucket<br/>(仅在 LayerFS Store 中有 Branch 元数据)

    DORMANT --> MOUNTING : 请求到达 (Cache Miss)<br/>CAS 抢占 Lease (epoch = e + 1)
    MOUNTING --> WARM : LayerFS mount + 启动 Agent/Obscura 成功
    MOUNTING --> DORMANT : 挂载失败 → 释放 Lease

    WARM --> WARM : 后续请求命中 (Warm Hit)<br/>持续续约 Lease + 周期性 Checkpoint Commit
    WARM --> FORKING : 触发并行探索 / 多分支试验<br/>layerfs branch fork → 生成子 Bucket K1..Kn
    FORKING --> WARM : 子分支已派发至节点池

    WARM --> DRAINING : 空闲超时 (TTL) / 主动迁移 / 节点维护<br/>停止新请求进入
    DRAINING --> DORMANT : Obscura flush + LayerFS commit + unmount<br/>释放 Lease

    WARM --> RECOVERING : 持有节点失联 (Lease 过期)
    RECOVERING --> MOUNTING : 新节点以 epoch = e + 2 接管<br/>从最后已提交 Commit 冷挂载恢复
```

### 关键恢复语义说明
- **LayerFS 代码与文件产物**：只要在每个 Tool Step / Turn 结束时自动做轻量 `layerfs workspace commit`，节点突然断电最多丢失当前未完成的一步，新节点 `mount` 最新 commit 即可无损续跑。
- **Obscura 浏览器状态边界**（工程实情，必须在模型里显式声明）：
  - `cookies.json` 与 `localStorage/` 会在导航结束与正常退出时刷盘，因此支持随 LayerFS 迁移/恢复；
  - `sessionStorage` 与 `IndexedDB` 仅驻留内存，**Cold Mount 迁移后视为失效（Ephemeral）**，Super Agent 收到 `migrated: true` 标记时，若检测到登录态失效需自动重跑登录或降级恢复流程。

---

## 4. 分布式一致性核心不变量（防脑裂设计）

把 LayerFS + Obscura 放进多机分布式网络后，**最危险的 Bug 是“双活写冲突（Split-Brain）”**：
- 场景：Node A 发生短暂网络抖动（GC 停顿或 Wi-Fi 闪断），控制面误以为 Node A 挂了，把 Bucket 42 调度到 Node B；此时 Node A 恢复，**Node A 和 Node B 同时往同一个 LayerFS 分支与同一个 Obscura `--storage-dir` 写入**，直接损坏 `cookies.json` 或产生不可控分支冲突（Obscura 文档明确禁止多进程并发共享 `--storage-dir`）。

### 解决方案：单调 Fencing Epoch 不变量

强制规定 4 条系统级不变量（Invariants）：

1. **单写者不变量（Single-Writer per Bucket）**
   - 任意时刻，一个 `(agent_id, bucket_id)` 最多只对应一个有效 Lease：$(m_{\text{holder}}, \text{epoch})$。
2. **严格围栏校验（Fencing Token Enforcement）**
   - 每次 Lease 易主，Directory 原子执行 `epoch := epoch + 1`（通过 PostgreSQL / SQLite 事务 CAS）。
   - **所有外部副作用写入**——包括 `layerfs commit`、向 Private Identity Vault 回写 `cookies.json`、向用户发最终回复——都必须携带 `epoch`；存储层拒绝任何 `req.epoch < current.epoch` 的迟到写请求。
3. **写盘隔离不变量（Storage-Dir Exclusivity）**
   - 每个 Worker 启动 Obscura 时，强制绑定带 Epoch 隔离的本地工作路径：
     ```text
     /var/lib/agentnet/mounts/<agent>/<bucket>-e<epoch>/.browser/storage
     ```
   - 仅在持有当前最新 `epoch` 时，才允许将该目录的 `cookies.json` 同步回 Private Identity Vault。
4. **代码与凭据存储物理隔离不变量（Credential-Code Separation）**
   - 代码仓库所在的 `LFS_Code` 分支 **严禁包含** Obscura `storage/`（明文 Cookie）或代理明文密码；
   - 凭据与登录态单独存放在 `LFS_Cred`（禁止 `publish` 到外部 Git 仓），由 Worker 在挂载期通过独立路径注入 `OBSCURA_STORAGE_DIR` 与环境变量 `${PROXY_PASS}`。

---

## 5. 核心接口契约（伪类型定义）

```ts
// 1. 路由归一化结果（抹平 Subdomain 与 IP+Path 差异）
interface CanonicalRoute {
  readonly agentId: string;       // e.g. "coder" | "browser"
  readonly bucketId: string;      // e.g. "b-42"
  readonly endpoint: string;      // e.g. "/messages" | "/mcp" | "/cdp"
}

// 2. Lease 租约记录（Directory 存储）
interface BucketLease {
  readonly key: `${string}:${string}`; // `${agentId}:${bucketId}`
  readonly holderNodeKey: string;      // Tailnet WireGuard NodeKey (MAC)
  readonly epoch: number;              // 单调递增 Fencing Token
  readonly expiresAtMs: number;
  readonly lfsBranch: string;          // e.g. "agentnet/coder/b-42"
  readonly lastCommitSha: string;
}

// 3. Router → Worker 内部转发头（经 Origin Shield mTLS 保护）
interface WorkerDispatchHeaders {
  "X-AgentNet-Canonical-Agent": string;
  "X-AgentNet-Bucket-Id": string;
  "X-AgentNet-Fencing-Epoch": string;
  "X-AgentNet-Caller-NodeKey": string;  // 原始调用方 MAC
  "X-AgentNet-Capability-Token": string; // HoK 绑定短时 Token
  "X-AgentNet-Cold-Mount"?: "1";        // 告知 Worker 需冷挂载恢复
}
```
