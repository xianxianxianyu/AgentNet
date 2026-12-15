English | [简体中文](./README.zh-CN.md)

# AgentNet

**Distributed Super-Agent Network & White-Box DSH Runtime**

AgentNet is a zero-runtime-dependency, local-first Super-Agent network daemon (`agentnetd` on `:4847`), lightweight CLI (`agentnet`), and pixel-bento control workbench built as a pure ESM monorepo (`Node.js >= 20`). It pairs a CDN-inspired subdomain & MTA/Exchange router with an asymmetric **Lead–Partner** execution kernel, a **3-layer cache-invariant `Background Truth`** ledger, **zero-credential `LayerFS` / `Obscura` Hands**, and a unified **CC-Switch** model & OAuth switchboard.

---

## Core Features

### 1. Distributed Node Router & CDN-Inspired Subdomain Addressing
- **Machine-Bound `Node Router` (`agentnetd`, `:4847`)**: Maintains a persistent `SuperAgentRegistry` (`~/.agentnet`) and an Ed25519-signed multi-node `PeerMesh` (`agent@peer` forwarding, anti-replay timestamp/nonce verification, hop-count circuit breaker at `hop <= 8`, and streaming SHA-256 Content-Addressed Storage blob transfers).
- **`O(1)` Zero-LLM Subdomain Ingress**: Requests targeting `<sa_id>.agents.example.com`, `<sa_id>.localhost:4847`, `/agents/:sa_id/...`, or `X-AgentNet-Agent: <sa_id>` resolve directly to the target Super Agent's Lead session with **0 router LLM calls**.
- **4-Mode MTA/Exchange Routing & Human Escalation**: Supports `direct` (`agent` / `agent@peer`), `cap:<capability>`, `topic:<pattern>` wildcard fan-out, and `upstream` relay routing, plus `/v1/inbox` triage and explicit escalation to human approval (`You`) via `POST /api/router/you/:itemId/resolve`.

### 2. Four-Network Zero-Trust Ingress & Anti-Distillation Gateway
- **Tailored Trust Boundaries**:
  - **Loopback (`127.0.0.1` / `::1`)**: Same-origin UI auto-auth (`X-AgentNet-UI: 1` + strict `Origin`/`Referer` + `Sec-Fetch-Site` CSRF defense).
  - **Tailnet**: Zero-trust remote access over `tailscale serve` secret-path stripping (`/_ts/<256-bit-secret>`) and Unix Domain Socket (`~/.agentnet/run/tailnet.sock`) with `Tailscale LocalAPI WhoIs` identity verification (`AGENTNET_TRUSTED_TAILNET_USERS`).
  - **Guarded LAN (`--bind-lan`)**: Fail-closed `0.0.0.0` binding requiring admin bearer authentication.
  - **Public CDN Origin-Pull (`/api/edge/*`)**: Validated via `X-Origin-Pull-Secret` (`AGENTNET_ORIGIN_PULL_SECRET` / `--origin-pull-required`) so external traffic cannot bypass the gateway.
- **Dual-Lane Control / CAS Transport**: Isolates `<= 16 KB` JSON Control Lane envelopes (`413 ControlFrameTooLarge`) from streaming SHA-256 CAS Blob Lane payloads (`PUT/GET /api/router/blobs/:sha256`), preventing head-of-line blocking.
- **Atomic `TenantLedger` & `TraceScrubber`**: Enforces tenant scope isolation (`403 TenantScopeForbidden`), per-call credit metering (`402 QuotaExhausted` with automatic 5xx refunds), and sliding-window rate limits (`429 TooManyRequests`). External responses pass through `TraceScrubber`, stripping `<thinking>` CoT blocks, `tool_use` / `turn.progress` frames, host filesystem paths, protected agent specs (`SOUL.md`, `AGENTS.md`, `MEMORY.md`, `SKILL.md`), and credentials. Only the Super Agent Lead emits external replies.

### 3. Asymmetric Lead–Partner Collaboration on White-Box DSH Cordis Kernel
- **Delegate by Default, Verification-First**: Layered over `profiles/agentnet/cordis.patch.yml` (`@deepseek-ai/dsh`), high-reasoning **Super Agent Lead** sessions (`deepseek-account/deepseek-v4-pro` default) define a runnable 1-line verification gate up front and dispatch concise `<300-word` incremental briefs to continuable in-process **Partner Worker** sessions (`:wid`, `deepseek-account/deepseek-flash` default).
- **Continuable Hot Reuse & Fast-Path Bypass**: Subsequent turns on a bound `thread_id` hit the Thread Fast-Path and reuse the existing warm Partner `:wid` across multi-stage tasks (`activation_count` increments without spawning redundant sessions).
- **25-Step & 2-Error Circuit Breaker**: `PartnerCircuitBreaker` caps each worker activation at **25 steps** and aborts immediately on **2 consecutive identical tool errors** (normalized across paths and line numbers), escalating changed files and failure telemetry back to the Lead for root-cause recovery.

### 4. Three-Layer Cache-Invariant `Background Truth` & Pre-LLM Spill Control
- **Defeats Context Rot & Compaction Laundering** while preserving Prefix KV Cache hit rates:
  - **L0 Frozen Epoch Base (`BG-Base`, `epoch.vN.md`)**: Byte-invariant (SHA-256 verified) during active work; never mutated mid-epoch.
  - **L1 Append-Only `YAMATO` Fact Ledger (`BG-Delta`, `deltas.vN.jsonl`)**: Mechanically appends verified file changes, verification exit codes, constraints, ruled-out dead ends, and spill pointers (`seq`, `wid`, `exitCode`).
  - **L2 Workspace & `SpillLocator` Pointers**: Pre-LLM `spill-policy` truncates oversized inline content (`maxInlineTokens: 2048`) to `spill://local/...` (`GET /spills/:locator`); white-box `SessionSurfaceSnapshot` (`GET /workers/:wid/context`) separates current/shadowed/log-only events; `RefGraph` provides multi-hop recall (`GET /api/refgraph/recall`) alongside SQLite WAL FTS5 full-text search (`POST|GET /sessions/search`).
- **Idle-Only EOQ Consolidation**: Epoch rotation (`POST /agents/:sa_id/bg/compact`) runs only when workers are idle (rejecting mid-flight compaction unless `--force` is explicitly supplied), rolling `BG-Delta` into `epoch.v(N+1).md`.

### 5. Strict Brain–Hand Separation (`LayerFS` & `Obscura` Zero-Credential Sandboxes)
- **Zero-Credential Child Environments**: `scrubBrainCredentialsEnv` strips OAuth tokens, LLM API keys, admin tokens, and `DSH_HOME` before spawning any Hand or BYOM child process—credentials live exclusively in the host Brain.
- **Copy-on-Write `LayerFS` Hands (`/workspaces/:wid`)**: Each worker `:wid` executes inside an isolated Hand supporting instant `changes`, `fork`, `publish`, and `discard` (`POST /workers/:wid/hand/fork|publish|discard`), with automatic `git-worktree` and `sandbox-dir` fallbacks.
- **Hardened `Obscura` Browser & BYOM Sandboxes**: Wraps browser inspection (`agentnet browse`) in macOS Seatbelt (`sandbox-exec`) or Linux `bwrap` network/filesystem sandboxes with `0700`/`0600` isolated storage and hard blocking of `100.64.0.0/10` Tailnet SSRF; remote `BYOM` execution (`agentnet byom`) runs inside clean-env isolated runners.

### 6. CC-Switch Unified Model & Key Switchboard + 16-Token Live Probe
- **Single-Page Provider & Role Bindings**: Binds `LEAD`, `PARTNER`, and `WATCHDOG` role slots across multi-provider OAuth subscriptions (`anthropic`, `openai-codex`, `github-copilot`, `kimi-coding`, `xai`, `openrouter`, `meta`, `radius`, `deepseek-account`, `google-ai-ultra`) and custom API/relay presets (`openai-responses`, `openai-completions`, `anthropic-messages`, `google-generative-ai`).
- **Dual-Write & KV-Cache-Safe Switching**: Atomically writes `0600` secrets to `.credentials.yaml` and a secret-free Cordis overlay (`agentnet-providers.patch.yml`) under an exclusive file lock with optimistic `expectedRevision` checks. Updating role slots keeps active worker sessions KV-cache-safe unless `applyToRunningWorkers` (`--apply`) is requested.
- **16-Token Live Streaming Probe**: `POST /api/settings/providers/probe` and `agentnet switchboard probe <id>` execute a real 16-token streaming TTFT handshake across all 4 wire protocols and return actionable protocol-mismatch hints (`suggestedApi`) on failure.

### 7. Obsidian Pixel-Bento Console & Snapzy Causal Routing Canvas
- **Zero-Dependency Static Workbench**: Built directly to `packages/dashboard/dist/` with zero external CDN URLs and zero backend runtime imports (disableable on headless servers with `--no-ui`).
- **Snapzy Routing Canvas & Live Inspection**: Features a 2-tier `Inbox → Node Router → You / Super Agent Swimlanes` orthogonal SVG conduit canvas with click-card Routing Provenance Modals, `+ New Super Agent` creation by name and subdomain slug, live `/workers/:wid` inspection with hot `steer()` and `switch-model`, a 3-Layer Background Truth Cockpit card, and a reactive 4-archetype / 8-state pixel **Agent Identity Card**.

---

## System Architecture

```mermaid
flowchart TB
    subgraph Clients["Clients & Four-Network Zero-Trust Ingress"]
        UI["Obsidian Pixel-Bento Console<br/>(Loopback Auto-Auth + CSRF Check)"]
        CLI["agentnet CLI<br/>(HTTP / UDS Client)"]
        TS["Tailnet Clients<br/>(/_ts/&lt;secret&gt; &amp; UDS WhoIs)"]
        EXT["External Tenants &amp; Peers<br/>(/api/edge/* Origin-Shield &amp; Ed25519)"]
    end

    subgraph NodeRouter["Node Router Daemon (agentnetd :4847 · ~/.agentnet)"]
        AUTH["AuthGate &amp; TenantLedger<br/>(402 Quota / 429 RPM / TraceScrubber)"]
        EX["Subdomain Normalizer &amp; MTA Exchange<br/>(direct / cap: / topic: / upstream / Inbox)"]
        REG["SuperAgentRegistry &amp; ThreadStore<br/>(O(1) Lead Fast-Path &amp; Takeover)"]
        SW["CC-Switch Model &amp; OAuth Bridge<br/>(.credentials.yaml 0600 + Cordis Patch)"]
        CAS["Dual-Lane CAS BlobStore &amp; PeerMesh<br/>(&lt;=16KB Control + Streaming SHA-256)"]
    end

    subgraph SuperAgentKernel["White-Box DSH Cordis Kernel (Brain)"]
        LEAD["Super Agent Lead Session<br/>(Verify Gate + &lt;300-word Briefs)"]
        PARTNER["Continuable Partner Workers (:wid)<br/>(25-Step / 2-Error Circuit Breaker)"]
        BG["3-Layer Background Truth<br/>(L0 Frozen Base + L1 YAMATO + L2 Spill/FTS5)"]
    end

    subgraph Hands["Zero-Credential Isolated Hands"]
        LFS["LayerFS / GitWorktree / SandboxDir<br/>(fork / changes / publish / discard)"]
        OBS["Obscura Browser Sandbox<br/>(Seatbelt / bwrap · 100.64.0.0/10 Blocked)"]
        BYOM["BYOM Remote Runners<br/>(Clean-Env Isolated Execution)"]
    end

    UI -->|"X-AgentNet-UI: 1"| AUTH
    CLI -->|"Bearer / UDS"| AUTH
    TS -->|"Tailscale Serve"| AUTH
    EXT -->|"X-Origin-Pull-Secret"| AUTH

    AUTH --> EX --> REG
    REG --> LEAD
    SW -.->|"Role Slots + 16-Tok Probe"| LEAD
    SW -.->|"Role Slots"| PARTNER
    LEAD -->|"Delegate &amp; Reuse :wid"| PARTNER
    PARTNER -.->|"Breaker Escalation"| LEAD
    LEAD <--> BG
    PARTNER -->|"YAMATO Delta &amp; Spills"| BG
    CAS <-->|"Spill / Artifact Pull"| BG

    PARTNER -->|"scrubBrainCredentialsEnv"| LFS
    PARTNER -->|"stdio MCP"| OBS
    REG -.->|"Clean-Env Exec"| BYOM
```

### Lead–Partner & 3-Layer Background Truth Pipeline

```mermaid
flowchart LR
    IN["Trigger / Subdomain<br/>(&lt;sa_id&gt;.agents.example.com)"] --> FP{"Bound Thread<br/>Fast-Path?"}
    FP -->|"Unbound / /v1/inbox"| TRIAGE["FastFilter &amp; MTA Triage<br/>(Super Agent or You)"]
    FP -->|"Bound thread_id (0 Router LLM)"| LEAD
    TRIAGE --> LEAD["Super Agent Lead<br/>1-Line Verify Gate + &lt;300-word Brief"]

    LEAD -->|"Reuse or Spawn :wid"| WORKER["Continuable Partner :wid<br/>(Zero-Credential Hand)"]
    WORKER --> GATE{"Circuit Breaker<br/>(&lt;=25 Steps, &lt;2 Identical Errors)"}
    GATE -->|"Tripped"| ESC["Interrupt &amp; Escalate<br/>Changed Files + Error State to Lead"]
    GATE -->|"Verified"| YAMATO["Append L1 YAMATO Delta<br/>(deltas.vN.jsonl)"]

    BASE["L0 Frozen BG-Base<br/>(epoch.vN.md · Byte-Invariant SHA-256)"] --> KV["Prefix KV Cache + L2 Spill/FTS5"]
    YAMATO --> KV
    YAMATO -.->|"Idle-Only EOQ Rotation"| COMPACT["Roll into epoch.v(N+1).md"]
```

---

## Monorepo Layout

| Package / Path | Responsibility | Runtime Deps | Target |
| :--- | :--- | :--- | :--- |
| [`packages/protocol`](./packages/protocol/package.json) | Canonical constants (`:4847`, `~/.agentnet`, `AGENTNET_*`), subdomain & MTA addressing parser, v4 & Switchboard schemas, error codes | `0` | `@agentnet/protocol` |
| [`packages/daemon`](./packages/daemon/package.json) | `agentnetd` HTTP/SSE/UDS server, AuthGate, Node Router, DSH Lead/Partner kernel, 3-Layer BG Truth, LayerFS/Obscura/BYOM Hands, CC-Switch, PeerMesh, TenantLedger, TraceScrubber, `launchd`/`systemd` service manager | `0` | `@agentnet/daemon` |
| [`packages/cli`](./packages/cli/package.json) | Zero-dep `agentnet` HTTP/UDS client (`agent`, `auth`, `switchboard`, `thread`, `worker`, `search`, `recall`, `speculative`, `watchdog`, `byom`, `trigger`, `overview`, `approve`, `router`, `daemon`, `ui`, `doctor`) | `0` | `@agentnet/cli` |
| [`packages/dashboard`](./packages/dashboard/package.json) | Static Obsidian Pixel-Bento SPA (`Snapzy` routing canvas, `Stage`, `Telemetry`, `CC-Switch`, `Identity Card`) built to `dist/` | `0` | `@agentnet/dashboard` |
| [`profiles/agentnet/cordis.patch.yml`](./profiles/agentnet/cordis.patch.yml) | Cordis overlay (`sdk-preset`) defining `lead`, `partner`, `router`, `watchdog`, `architect`, `coder`, `researcher`, SQLite WAL FTS5 search, and `2048`-token pre-LLM spill policy | `—` | DSH runtime overlay |
| [`docs/`](./docs/01-architecture-and-addressing.md) | Formal system model, CDN addressing topology, and triple-lock zero-trust authentication specifications | `—` | Architecture docs |
| [`scripts/doctor.mjs`](./scripts/doctor.mjs) | Repository invariant audit (`--json`) and full integration test runner (`--test`) | `0` | Verification harness |

---

## Prerequisites

- **Required**: `Node.js >= 20` (tested on Node v20+, zero third-party npm packages required).
- **Optional External Runtimes**:
  - `dsh` (`@deepseek-ai/dsh` / `AGENTNET_DSH_BIN`) for live Cordis SDK & headless LLM execution (the built-in `mock` driver runs all routing, kernel, and sandbox tests without external LLM keys).
  - `layerfs` (`AGENTNET_LAYERFS_BIN`) for CoW filesystem workspaces (`git-worktree` and `sandbox-dir` fallbacks are built in).
  - `obscura` (`AGENTNET_OBSCURA_BIN`) for Seatbelt/bwrap browser sandboxes and CDP inspection.
  - `tailscale` (`AGENTNET_TAILSCALE_BIN`) for Tailnet Serve HTTPS ingress and UDS `WhoIs` verification.

---

## Quick Start

```sh
# 1. Verify workspace invariants and run the full 60-test verification suite
npm test

# 2. Rebuild the static Pixel-Bento dashboard bundle (optional, prebuilt in dist/)
npm run build:dashboard

# 3. Start the foreground daemon (:4847, ~/.agentnet)
npm start
# Or headless / LAN-guarded on a server:
./packages/daemon/bin/agentnetd.mjs --port 4847 --no-ui --bind-lan

# 4. Or install as an OS background service (launchd on macOS / systemd --user on Linux)
./packages/cli/bin/agentnet.mjs daemon install --port 4847
./packages/cli/bin/agentnet.mjs daemon status --json

# 5. Manage named Super Agents on the Node Router
agentnet agent create --name "Code Architect" --subdomain architect \
  --purpose "Architecture & implementation" --capabilities "cap:code,cap:arch"
agentnet agent list
agentnet agent inspect architect
agentnet agent bg architect

# 6. Connect OAuth / relay providers and probe 16-token streaming TTFT
agentnet auth flows
agentnet switchboard status
agentnet switchboard set my-relay --preset codex-relay \
  --base-url https://relay.example.com/v1 --api-key "<API_KEY>"
agentnet switchboard probe my-relay
agentnet switchboard roles --lead deepseek-account/deepseek-v4-pro --partner deepseek-account/deepseek-flash

# 7. Dispatch triggers, inspect white-box workers, and search sessions
agentnet trigger architect --text "Audit module exports and verify tests"
agentnet worker list
agentnet search "module exports"
agentnet send --to architect --text "Check status" --wait-reply
```

### Optional Tailscale Zero-Trust Exposure

When running `agentnetd` locally on `:4847`, bind Tailscale Serve to the auto-generated `0600` secret path (`~/.agentnet/router/tailnet-ingress.secret`):

```sh
tailscale serve --bg --https=4847 "http://127.0.0.1:4847/_ts/$(cat ~/.agentnet/router/tailnet-ingress.secret)"
```

Remote tailnet clients access `https://my-node.tailnet.ts.net:4847` with zero-trust `Tailscale-User-Login` / `WhoIs` verification while localhost TCP cannot spoof Tailnet headers.

---

## CLI & Dual-Plane HTTP API Overview

### Primary CLI Groups (`agentnet --help`)
- **Node Super Agents & Messaging**: `agent <list|create|inspect|bg>`, `create`, `ps`, `inspect`, `start`, `stop`, `remove`, `send`, `reply`, `logs`, `browse`, `publish`, `unpublish`, `published`, `runner`
- **Auth & Switchboard**: `auth <flows|status|login|respond|logout>`, `switchboard <status|set|probe|roles|remove>` (alias: `models`)
- **DSH Kernel & RefGraph**: `thread <list|show|subscribe|unsubscribe|takeover|resume>`, `worker <list|create|inspect|context|steer|switch-model|hand|stop>`, `search`, `recall`, `speculative <run|list>`, `watchdog <status|tick|ask>`, `byom <register|list|remove|exec>`, `trigger`, `overview`, `approve`
- **Router, Mesh & Daemon**: `status`, `identity`, `peer <list|add|remove|ping|agents>`, `upstream <show|set|clear>`, `inbox`, `watch`, `ack`, `blob-get`, `gc`, `dlq <list|replay>`, `tenant`, `daemon <install|status|restart|logs|uninstall>`, `ui`, `capabilities`, `doctor [--test]`

### HTTP Planes (`:4847`)
- **External Delivery Plane** *(accessible to owner tokens and scoped `an_pub_*` tenant tokens)*:
  - `GET /profile` (or `/api/profile`) — Public Super Agent profile & subdomain resolution
  - `POST /v1/inbox` — Unaddressed MTA/inbox triage (`FastFilter` -> Super Agent or `You`)
  - `POST /v1/triggers` (or `/agents/:sa_id/v1/triggers`) — Subdomain / thread-bound trigger ingress
  - `GET /v1/threads/:thread_id` — Scoped thread & linked worker status
  - `GET /api/published`, `POST /api/published/:slug/invoke` — Metered capability catalog & invocation
- **Internal Control Plane** *(loopback UI auto-auth, Tailnet `WhoIs`, or `an_adm_*` admin token)*:
  - `GET /api/health`, `GET /api/capabilities`, `GET /api/events` (SSE), `GET /api/console/agentnet`
  - `GET|POST /node/agents`, `GET /node/agents/:sa_id`, `GET /agents/:sa_id/bg`, `POST /agents/:sa_id/bg/compact`
  - `GET|POST /workers`, `GET /workers/:wid` (`<1 KB` pulse), `GET /workers/:wid/context`, `POST /workers/:wid/steer`, `POST /workers/:wid/switch-model`, `GET /workers/:wid/hand/changes`, `POST /workers/:wid/hand/{fork,publish,discard}`
  - `GET /spills/:locator`, `GET|POST /sessions/search`, `GET /api/refgraph/recall`
  - `GET|POST /auth/flows`, `GET /api/settings/switchboard`, `PUT /api/settings/providers/:id`, `POST /api/settings/providers/probe`, `POST /api/settings/providers/:id/probe`, `PUT /api/settings/roles`
  - `POST /api/router/inbox`, `POST /api/router/you/:itemId/resolve`, `POST /api/router/messages`, `PUT|GET /api/router/blobs/:sha256`, `POST|GET /api/router/peers`, `GET|POST /api/watchdog/*`, `GET|POST /api/byom/nodes/*`

---

## Environment Variables

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `AGENTNET_HOME` | `~/.agentnet` | State directory (router store, Super Agents, CAS blobs, `.credentials.yaml`, logs) |
| `AGENTNET_HOST` / `AGENTNET_PORT` | `127.0.0.1` / `4847` | Daemon listen host and port (`AGENTNET_URL` overrides CLI target) |
| `AGENTNET_SOCKET` | `—` | Connect CLI directly over Unix Domain Socket |
| `AGENTNET_TOKEN` / `AGENTNET_ADMIN_TOKEN` | Auto-generated (`0600`) | Bearer token override for CLI or daemon admin auth |
| `AGENTNET_PUBLIC_DOMAIN` | `agents.example.com` | Base domain used for `<sa_id>.<domain>` subdomain routing |
| `AGENTNET_TRUSTED_TAILNET_USERS` | `—` | Comma-separated Tailscale user logins allowed through Tailnet zero-trust ingress |
| `AGENTNET_ORIGIN_PULL_SECRET` / `AGENTNET_ORIGIN_PULL_REQUIRED` | `—` / `false` | Require `X-Origin-Pull-Secret` on `/api/edge/*` or block direct non-edge HTTP traffic |
| `AGENTNET_DSH_BIN` / `DSH_HOME` | Auto-discovered / `~/.dsh` | Path to `dsh` binary and DSH state home |
| `AGENTNET_LAYERFS_BIN` / `AGENTNET_OBSCURA_BIN` / `AGENTNET_TAILSCALE_BIN` | Auto-discovered | Override external sandbox or Tailscale binaries |

---

## Architecture Deep Dives

- [01 · Architecture & CDN Addressing](./docs/01-architecture-and-addressing.md) *(Chinese)*
- [02 · Formal System Model & Fencing Invariants](./docs/02-formal-model.md) *(Chinese)*
- [03 · Triple-Lock Zero-Trust Auth Model](./docs/03-auth-and-security-model.md) *(Chinese)*

---

## Verification

Run the repository doctor audit and full automated test suite (60 tests across 18 suites in 9 test files, covering `@agentnet/protocol`, `@agentnet/daemon`, `@agentnet/cli`, `@agentnet/dashboard`, four-network ingress, DSH Lead/Partner circuit breaker, 3-layer BG Truth, LayerFS CoW isolation, CC-Switch 16-token probes, and Obscura CDP UI flows):

```sh
npm test
# Or directly:
node scripts/doctor.mjs --test
```

## License

[MIT](./LICENSE) © 2026 xianxianxianyu
