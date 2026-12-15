import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  readdir,
  readFile,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_MODEL_ROUTES,
  DEFAULT_URL,
  DSH_ROLE_PRESETS,
  ENV_VARS,
  SENSITIVE_ENV_KEYS,
} from "../../../protocol/src/index.mjs";
import { parseModelRoute, SUPPORTED_CLI_DRIVERS } from "../agent/dsh-runtime.mjs";
import { SUPPORTED_SANDBOX_DRIVERS } from "../agent/sandbox-driver.mjs";

function normalizeKeywordList(input) {
  if (Array.isArray(input)) {
    return [...new Set(input.map((c) => String(c || "").trim()).filter(Boolean))];
  }
  if (typeof input === "string") {
    return [...new Set(input.split(",").map((c) => c.trim()).filter(Boolean))];
  }
  return [];
}
import { generateAgentToken, sha256Hex } from "./auth-gate.mjs";
import {
  createHttpError,
  ensurePrivateDir,
  expandHome,
  isValidAgentId,
  normalizeTopics,
  readJsonIfExists,
  readJsonl,
  writeFileAtomic,
  writeJsonAtomic,
} from "./router-store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_RUNNER_SCRIPT = path.resolve(__dirname, "..", "agent", "agent-runner.mjs");
const DEFAULT_WORK_DIR = path.resolve(__dirname, "..", "..", "..", "..");

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === "EPERM") return true;
    return false;
  }
}

function buildSoulTemplate({ agentId, name, role, capabilities }) {
  return `# ${name || agentId}

- **Agent ID**: \`${agentId}\`
- **Role**: ${role || "General-purpose Super Agent"}
- **Capabilities**: ${(capabilities || []).join(", ") || "general"}

## Operating Principles
- Work autonomously inside your isolated sandbox workspace.
- Keep replies concise, accurate, and directly actionable.
- Persist durable lessons in \`MEMORY.md\`.
`;
}

function buildAgentsGuideTemplate({ agentId, role }) {
  return `# Super Agent Collaboration Protocol (${agentId})

You are running as an isolated Super Agent (\`${agentId}\`) managed by \`com.agentnet.daemon\` (\`agentnetd\`).
Role: ${role || "General-purpose Super Agent"}

## Cross-Agent Collaboration Commands
Your environment already provides your scoped credentials (\`AGENTNET_AGENT_ID\`, \`AGENTNET_TOKEN\`, \`AGENTNET_URL\`).

- Delegate a subtask to another Super Agent and wait for its answer:
  \`\`\`sh
  agentnet send --to <peer_agent_id> --text "<request>" --wait-reply
  \`\`\`
- Send a large file attachment (automatically uses SHA-256 CAS Blob Lane):
  \`\`\`sh
  agentnet send --to <peer_agent_id> --file <path> --text "<instructions>" --wait-reply
  \`\`\`
- Reply explicitly with a file attachment:
  \`\`\`sh
  agentnet reply --file <artifact_path> --text "<summary>"
  \`\`\`
- List available peer Super Agents:
  \`\`\`sh
  agentnet ps
  \`\`\`

## Reply Contract
- When your turn finishes normally, your final output is automatically sent back as \`task.reply\` unless you already ran \`agentnet reply\` or output \`NO_REPLY\`.
`;
}

export class AgentSupervisor {
  constructor({ store, authGate, routerEngine, repoRoot = DEFAULT_WORK_DIR, broadcast = null }) {
    this.store = store;
    this.authGate = authGate;
    this.routerEngine = routerEngine;
    this.repoRoot = path.resolve(repoRoot || DEFAULT_WORK_DIR);
    this.runnerScript = DEFAULT_RUNNER_SCRIPT;
    this.broadcast = typeof broadcast === "function" ? broadcast : () => {};

    this.routerUrl = DEFAULT_URL;
    this.closing = false;

    this.processes = new Map();
    this.startingPromises = new Map();
    this.runtime = new Map();
    this.restarts = new Map();
  }

  setRouterUrl(url) {
    this.routerUrl = String(url || "").replace(/\/+$/, "");
  }

  _getRuntime(agentId) {
    if (!this.runtime.has(agentId)) {
      this.runtime.set(agentId, {
        state: "dormant",
        pid: null,
        epoch: null,
        current_msg_id: null,
        last_heartbeat_at: null,
        last_error: null,
        sandbox: null,
      });
    }
    return this.runtime.get(agentId);
  }

  _emitStateChange(agentId, extra = {}) {
    const rt = this._getRuntime(agentId);
    this.broadcast({
      type: "agent.state.changed",
      agent_id: agentId,
      state: rt.state,
      pid: rt.pid,
      current_msg_id: rt.current_msg_id,
      sandbox: rt.sandbox,
      ...extra,
      timestamp: new Date().toISOString(),
    });
  }

  _buildCleanRunnerEnv(agentId, agentToken) {
    const clean = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (SENSITIVE_ENV_KEYS.has(k)) continue;
      if (k === ENV_VARS.TOKEN || k === "MOYU_AGENT_TOKEN") continue;
      clean[k] = v;
    }
    clean[ENV_VARS.HOME] = this.store.agentnetHome;
    clean[ENV_VARS.AGENT_ID] = agentId;
    clean[ENV_VARS.TOKEN] = agentToken;
    clean[ENV_VARS.URL] = this.routerUrl;
    return clean;
  }

  async patchAgent(agentId, patch = {}) {
    const manifest = await this._readManifest(agentId);
    if (!manifest) {
      throw createHttpError(404, `Agent "${agentId}" not found.`, { code: "AgentNotFound" });
    }
    if (typeof patch.name === "string" && patch.name.trim()) manifest.name = patch.name.trim();
    if (typeof patch.role === "string") manifest.role = patch.role.trim();
    if (typeof patch.avatar_archetype === "string" && patch.avatar_archetype.trim()) {
      manifest.avatar_archetype = patch.avatar_archetype.trim();
    }
    if (typeof patch.pixel_color === "string" && patch.pixel_color.trim()) {
      manifest.pixel_color = patch.pixel_color.trim();
    }
    if (patch.capabilities !== undefined) {
      manifest.capabilities = normalizeKeywordList(patch.capabilities);
    }
    if (patch.routing_keywords !== undefined) {
      manifest.routing_keywords = normalizeKeywordList(patch.routing_keywords);
    }
    if (patch.topics !== undefined) {
      manifest.topics = normalizeTopics(patch.topics);
    }
    await writeJsonAtomic(this.store.getAgentManifestPath(agentId), manifest, { mode: 0o600 });
    return this.inspectAgent(agentId);
  }

  async _discoverAgentIds() {
    let entries = [];
    try {
      entries = await readdir(this.store.agentsDir, { withFileTypes: true });
    } catch (err) {
      if (err && err.code === "ENOENT") return [];
      throw err;
    }
    const ids = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!isValidAgentId(entry.name)) continue;
      const manifestPath = path.join(this.store.agentsDir, entry.name, "agent.json");
      if (existsSync(manifestPath)) {
        ids.push(entry.name);
      }
    }
    ids.sort();
    return ids;
  }

  async _readManifest(agentId) {
    if (!isValidAgentId(agentId)) return null;
    return readJsonIfExists(this.store.getAgentManifestPath(agentId));
  }

  async createAgent(input = {}) {
    const agentId = String(input.agent_id || input.agentId || input.id || "").trim();
    if (!isValidAgentId(agentId)) {
      throw createHttpError(
        400,
        `Invalid agent_id "${agentId}". Use lowercase letters, digits, hyphens, or underscores (cannot be "owner" or "all").`,
        { code: "InvalidAgentId" },
      );
    }

    const agentDir = this.store.getAgentDir(agentId);
    const manifestPath = this.store.getAgentManifestPath(agentId);
    if (existsSync(manifestPath)) {
      throw createHttpError(409, `Agent "${agentId}" already exists.`, {
        code: "AgentAlreadyExists",
        fix: `Inspect it with \`agentnet inspect ${agentId}\` or remove it first with \`agentnet remove ${agentId}\`.`,
      });
    }

    const cliDriver = String(input.cli_driver || input.cli?.driver || "dsh").trim().toLowerCase();
    if (!SUPPORTED_CLI_DRIVERS.includes(cliDriver)) {
      throw createHttpError(
        400,
        `Unsupported cli.driver "${cliDriver}". Expected one of: ${SUPPORTED_CLI_DRIVERS.join(", ")}.`,
        { code: "InvalidCliDriver" },
      );
    }

    const rawPreset = input.agent_preset || input.preset || (DSH_ROLE_PRESETS.includes(agentId) ? agentId : "coder");
    const agentPreset = String(rawPreset).trim().toLowerCase();
    if (!DSH_ROLE_PRESETS.includes(agentPreset)) {
      throw createHttpError(
        400,
        `Unsupported agent_preset "${agentPreset}". Expected one of: ${DSH_ROLE_PRESETS.join(", ")}.`,
        { code: "InvalidPreset" },
      );
    }
    const defaultRoute = DEFAULT_MODEL_ROUTES[agentPreset] || DEFAULT_MODEL_ROUTES.coder;
    const rawRoute = input.model_route;
    const parsedRoute = rawRoute
      ? parseModelRoute(rawRoute, defaultRoute)
      : parseModelRoute(
          {
            provider: input.provider || undefined,
            model: input.model || input.cli?.model || undefined,
          },
          defaultRoute,
        );
    const modelRoute = parsedRoute.route;

    const lifecycleMode =
      String(input.mode || input.lifecycle?.mode || "on_demand").trim().toLowerCase() === "daemon"
        ? "daemon"
        : "on_demand";
    const idleTtlSec = Number(input.idle_ttl_sec ?? input.lifecycle?.idle_ttl_sec ?? 300);
    const turnTimeoutSec = Number(input.turn_timeout_sec ?? input.lifecycle?.turn_timeout_sec ?? 600);
    const maxRestartBackoffSec = Number(
      input.max_restart_backoff_sec ?? input.lifecycle?.max_restart_backoff_sec ?? 30,
    );
    const maxAttempts = Number(input.max_attempts ?? input.lifecycle?.max_attempts ?? 3);

    const capabilities = normalizeKeywordList(input.capabilities);
    const routingKeywords = normalizeKeywordList(input.routing_keywords);
    const topics = normalizeTopics(input.topics);

    const workspaceDir = input.workspace_dir || input.sandbox?.workspace_dir
      ? expandHome(input.workspace_dir || input.sandbox?.workspace_dir)
      : path.join(agentDir, "workspace");

    const sandboxDriver = String(input.sandbox_driver || input.sandbox?.driver || "dir")
      .trim()
      .toLowerCase();
    if (!SUPPORTED_SANDBOX_DRIVERS.includes(sandboxDriver)) {
      throw createHttpError(
        400,
        `Unsupported sandbox.driver "${sandboxDriver}". Expected one of: ${SUPPORTED_SANDBOX_DRIVERS.join(", ")}.`,
        { code: "InvalidSandboxDriver" },
      );
    }

    const rawRepoDir = input.repo_dir || input.sandbox?.repo_dir || input.sandbox?.git_worktree?.repo_dir || "";
    const repoDir = rawRepoDir ? expandHome(rawRepoDir) : null;
    const baseBranch = input.base_branch || input.sandbox?.base_branch || input.sandbox?.git_worktree?.base_branch || null;
    const rawWorktreeRoot = input.worktree_root || input.sandbox?.worktree_root || input.sandbox?.git_worktree?.worktree_root || "";
    const worktreeRoot = rawWorktreeRoot ? expandHome(rawWorktreeRoot) : null;
    const autoCommitOnTurnEnd =
      (input.auto_commit_on_turn_end ??
        input.sandbox?.auto_commit_on_turn_end ??
        input.sandbox?.layerfs?.auto_commit_on_turn_end) !== false;

    const browserEnabled = Boolean(input.browser_enabled ?? input.obscura ?? input.browser?.enabled);
    const rawMaxStorage = input.max_storage_bytes ?? input.storage?.max_bytes;
    const maxStorageBytes =
      rawMaxStorage !== undefined && Number.isFinite(Number(rawMaxStorage)) && Number(rawMaxStorage) > 0
        ? Math.floor(Number(rawMaxStorage))
        : 512 * 1024 * 1024;

    const now = new Date().toISOString();
    const rawMaxConc = Number(input.max_concurrent_workers ?? input.lifecycle?.max_concurrent_workers ?? 4);
    const manifest = {
      v: 1,
      agent_id: agentId,
      name: String(input.name || agentId).trim(),
      role: String(input.role || "").trim(),
      ...(input.avatar_archetype ? { avatar_archetype: String(input.avatar_archetype).trim() } : {}),
      ...(input.pixel_color ? { pixel_color: String(input.pixel_color).trim() } : {}),
      capabilities,
      ...(routingKeywords.length > 0 ? { routing_keywords: routingKeywords } : {}),
      topics,
      agent_preset: agentPreset,
      model_route: modelRoute,
      lifecycle: {
        mode: lifecycleMode,
        idle_ttl_sec: Number.isFinite(idleTtlSec) && idleTtlSec > 0 ? idleTtlSec : 300,
        turn_timeout_sec: Number.isFinite(turnTimeoutSec) && turnTimeoutSec > 0 ? turnTimeoutSec : 600,
        max_restart_backoff_sec:
          Number.isFinite(maxRestartBackoffSec) && maxRestartBackoffSec > 0 ? maxRestartBackoffSec : 30,
        max_attempts:
          Number.isInteger(maxAttempts) && maxAttempts >= 1 ? Math.min(20, maxAttempts) : 3,
        max_concurrent_workers: Number.isInteger(rawMaxConc) && rawMaxConc >= 1 ? Math.min(32, rawMaxConc) : 4,
      },
      cli: {
        driver: cliDriver,
        bin: input.cli_bin || input.cli?.bin || null,
        model: input.model || input.cli?.model || parsedRoute.model,
        effort: input.effort || input.cli?.effort || "high",
        permission_mode: input.permission_mode || input.cli?.permission_mode || "auto",
        extra_args: Array.isArray(input.extra_args || input.cli?.extra_args)
          ? (input.extra_args || input.cli?.extra_args).map((a) => String(a))
          : [],
      },
      sandbox: {
        driver: sandboxDriver,
        workspace_dir: workspaceDir,
        repo_dir: repoDir,
        base_branch: baseBranch,
        worktree_root: worktreeRoot,
        auto_commit_on_turn_end: autoCommitOnTurnEnd,
        layerfs: {
          bin: input.layerfs_bin || input.sandbox?.layerfs?.bin || null,
          project: input.layerfs_project || input.sandbox?.layerfs?.project || input.sandbox?.layerfs?.store || null,
          store: input.sandbox?.layerfs?.store || input.layerfs_project || null,
          branch: input.layerfs_branch || input.sandbox?.layerfs?.branch || "main",
          auto_commit_on_turn_end: autoCommitOnTurnEnd,
        },
      },
      browser: {
        driver: "obscura",
        enabled: browserEnabled,
      },
      storage: {
        max_bytes: maxStorageBytes,
      },
      created_at: now,
    };

    const { token, sha256, prefix } = generateAgentToken(agentId);

    await ensurePrivateDir(agentDir);
    await ensurePrivateDir(path.join(agentDir, "memory"));
    await ensurePrivateDir(path.join(agentDir, "skills"));
    await ensurePrivateDir(path.join(agentDir, "logs"));
    if (workspaceDir.startsWith(`${agentDir}${path.sep}`)) {
      await ensurePrivateDir(workspaceDir);
    }
    if (browserEnabled) {
      await ensurePrivateDir(path.join(agentDir, "browser-storage"));
    }

    await writeJsonAtomic(manifestPath, manifest, { mode: 0o600 });
    await writeFileAtomic(this.store.getAgentTokenPath(agentId), `${token}\n`, { mode: 0o600 });
    await writeFileAtomic(
      path.join(agentDir, "SOUL.md"),
      buildSoulTemplate({
        agentId,
        name: manifest.name,
        role: manifest.role,
        capabilities: manifest.capabilities,
      }),
      { mode: 0o600 },
    );
    await writeFileAtomic(
      path.join(agentDir, "AGENTS.md"),
      buildAgentsGuideTemplate({ agentId, role: manifest.role }),
      { mode: 0o600 },
    );

    const claudeMdPath = path.join(agentDir, "CLAUDE.md");
    try {
      await lstat(claudeMdPath);
    } catch {
      try {
        await symlink("AGENTS.md", claudeMdPath);
      } catch {
        await writeFile(claudeMdPath, buildAgentsGuideTemplate({ agentId, role: manifest.role }), {
          encoding: "utf8",
          mode: 0o600,
        });
      }
    }

    const memoryPath = path.join(agentDir, "MEMORY.md");
    if (!existsSync(memoryPath)) {
      await writeFileAtomic(
        memoryPath,
        `# ${agentId} Persistent Memory\n\n<!-- One dated fact per line -->\n`,
        { mode: 0o600 },
      );
    }

    await writeJsonAtomic(
      this.store.getAgentStatePath(agentId),
      {
        cli_session_id: null,
        total_turns: 0,
        last_turn_at: null,
        last_commit: null,
      },
      { mode: 0o600 },
    );

    await this.store.upsertAgentRegistry(agentId, {
      tokenSha256: sha256,
      tokenPrefix: prefix,
      capabilities: manifest.capabilities,
      topics: manifest.topics,
      role: manifest.role,
      cliDriver: manifest.cli.driver,
    });

    await this.store.appendAudit({
      event: "agent.created",
      agent_id: agentId,
      cli_driver: manifest.cli.driver,
      mode: manifest.lifecycle.mode,
    });

    this.broadcast({
      type: "agent.created",
      agent_id: agentId,
      mode: manifest.lifecycle.mode,
      cli_driver: manifest.cli.driver,
      timestamp: now,
    });

    if (manifest.lifecycle.mode === "daemon") {
      await this.startAgent(agentId, { reason: "daemon_auto_start" });
    }

    const summary = await this.inspectAgent(agentId);
    return {
      ok: true,
      agent: summary,
      agent_dir: agentDir,
      token_path: this.store.getAgentTokenPath(agentId),
      token_prefix: prefix,
    };
  }

  async removeAgent(agentId, { purge = false } = {}) {
    if (!isValidAgentId(agentId)) {
      throw createHttpError(400, `Invalid agent_id "${agentId}".`, { code: "InvalidAgentId" });
    }
    const manifest = await this._readManifest(agentId);
    const reg = await this.store.getRegisteredAgent(agentId);
    if (!manifest && !reg) {
      throw createHttpError(404, `Agent "${agentId}" not found.`, { code: "AgentNotFound" });
    }

    await this.stopAgent(agentId);
    await this.store.removeAgentRegistry(agentId);

    const agentDir = this.store.getAgentDir(agentId);
    if (purge) {
      await rm(agentDir, { recursive: true, force: true });
    } else {
      try {
        await unlink(this.store.getAgentTokenPath(agentId));
      } catch {
        // ignore if already removed
      }
    }

    this.runtime.delete(agentId);
    await this.store.appendAudit({
      event: "agent.removed",
      agent_id: agentId,
      purged: Boolean(purge),
    });
    this.broadcast({
      type: "agent.removed",
      agent_id: agentId,
      purged: Boolean(purge),
      timestamp: new Date().toISOString(),
    });

    return {
      ok: true,
      agent_id: agentId,
      removed: true,
      purged: Boolean(purge),
    };
  }

  async inspectAgent(agentId) {
    if (!isValidAgentId(agentId)) {
      throw createHttpError(400, `Invalid agent_id "${agentId}".`, { code: "InvalidAgentId" });
    }
    const manifest = await this._readManifest(agentId);
    if (!manifest) {
      throw createHttpError(404, `Agent "${agentId}" not found.`, { code: "AgentNotFound" });
    }

    const agentDir = this.store.getAgentDir(agentId);
    const [stateData, sandboxState, lockData, inboxCount, reg] = await Promise.all([
      readJsonIfExists(this.store.getAgentStatePath(agentId)),
      readJsonIfExists(path.join(agentDir, "sandbox-state.json")),
      readJsonIfExists(this.store.getAgentLockPath(agentId)),
      this.store.countPendingInbox(agentId),
      this.store.getRegisteredAgent(agentId),
    ]);

    const rt = this._getRuntime(agentId);
    const tracked = this.processes.get(agentId);
    let activePid = null;
    if (tracked && isPidAlive(tracked.pid)) {
      activePid = tracked.pid;
    } else if (lockData?.pid && isPidAlive(Number(lockData.pid))) {
      activePid = Number(lockData.pid);
    }

    let state = rt.state;
    if (!activePid && state !== "starting" && state !== "error") {
      state = "dormant";
    } else if (activePid && state === "dormant") {
      state = "idle_warm";
    }

    return {
      agent_id: agentId,
      name: manifest.name,
      role: manifest.role,
      avatar_archetype: manifest.avatar_archetype || null,
      pixel_color: manifest.pixel_color || null,
      capabilities: manifest.capabilities || [],
      routing_keywords: Array.isArray(manifest.routing_keywords) ? manifest.routing_keywords : [],
      topics: Array.isArray(manifest.topics) ? manifest.topics : [],
      cli_driver: manifest.cli?.driver || "dsh",
      cli_bin: manifest.cli?.bin || null,
      agent_preset: manifest.agent_preset || (DSH_ROLE_PRESETS.includes(agentId) ? agentId : "coder"),
      model_route:
        manifest.model_route ||
        DEFAULT_MODEL_ROUTES[manifest.agent_preset] ||
        DEFAULT_MODEL_ROUTES.coder,
      mode: manifest.lifecycle?.mode || "on_demand",
      idle_ttl_sec: manifest.lifecycle?.idle_ttl_sec ?? 300,
      state,
      pid: activePid,
      inbox_count: inboxCount,
      stream_connected: this.routerEngine.hasConnectedStream(agentId, { runnerOnly: true }),
      wake_paused: this.routerEngine.isWakePaused(agentId),
      cli_session_id: stateData?.cli_session_id || null,
      total_turns: Number(stateData?.total_turns || 0),
      last_turn_at: stateData?.last_turn_at || null,
      last_commit: stateData?.last_commit || sandboxState?.head_commit || null,
      token_prefix: reg?.token_prefix || null,
      sandbox: sandboxState || rt.sandbox || {
        driver: manifest.sandbox?.driver || "dir",
        mounted: false,
        mount_path: manifest.sandbox?.workspace_dir || path.join(agentDir, "workspace"),
      },
      manifest,
      agent_dir: agentDir,
      last_heartbeat_at: rt.last_heartbeat_at,
      last_error: rt.last_error,
    };
  }

  async getAgentRoutingCandidateInfo(agentId) {
    const manifest = await this._readManifest(agentId);
    const lockData = await readJsonIfExists(this.store.getAgentLockPath(agentId));
    const pendingCount = await this.store.countPendingInbox(agentId);
    const rt = this._getRuntime(agentId);
    const tracked = this.processes.get(agentId);
    let activePid = null;
    if (tracked && isPidAlive(tracked.pid)) {
      activePid = tracked.pid;
    } else if (lockData?.pid && isPidAlive(Number(lockData.pid))) {
      activePid = Number(lockData.pid);
    }
    let state = rt.state;
    if (!activePid && state !== "starting" && state !== "error") {
      state = "dormant";
    } else if (activePid && state === "dormant") {
      state = "idle_warm";
    }
    return {
      agent_id: agentId,
      state,
      mode: manifest?.lifecycle?.mode || "on_demand",
      pid: activePid,
      pending_count: pendingCount,
    };
  }

  async listAgents() {
    const ids = await this._discoverAgentIds();
    const list = [];
    for (const id of ids) {
      try {
        list.push(await this.inspectAgent(id));
      } catch {
        // skip corrupted entry
      }
    }
    return list;
  }

  async startAgent(agentId, { promoteDaemon = false, reason = "manual" } = {}) {
    if (!isValidAgentId(agentId)) {
      throw createHttpError(400, `Invalid agent_id "${agentId}".`, { code: "InvalidAgentId" });
    }
    const manifest = await this._readManifest(agentId);
    if (!manifest) {
      throw createHttpError(404, `Agent "${agentId}" not found.`, { code: "AgentNotFound" });
    }

    if (promoteDaemon && manifest.lifecycle?.mode !== "daemon") {
      manifest.lifecycle = { ...(manifest.lifecycle || {}), mode: "daemon" };
      await writeJsonAtomic(this.store.getAgentManifestPath(agentId), manifest, { mode: 0o600 });
    }

    const pendingRestart = this.restarts.get(agentId);
    if (pendingRestart?.timer) {
      clearTimeout(pendingRestart.timer);
      pendingRestart.timer = null;
    }

    const existing = this.processes.get(agentId);
    if (existing && isPidAlive(existing.pid)) {
      return this.inspectAgent(agentId);
    }

    const lockData = await readJsonIfExists(this.store.getAgentLockPath(agentId));
    if (lockData?.pid && isPidAlive(Number(lockData.pid))) {
      const rt = this._getRuntime(agentId);
      rt.pid = Number(lockData.pid);
      if (rt.state === "dormant") rt.state = "idle_warm";
      return this.inspectAgent(agentId);
    }

    if (this.startingPromises.has(agentId)) {
      return this.startingPromises.get(agentId);
    }

    const startPromise = (async () => {
      let agentToken = "";
      try {
        agentToken = (await readFile(this.store.getAgentTokenPath(agentId), "utf8")).trim();
      } catch {
        throw createHttpError(500, `Missing scoped token file for agent "${agentId}".`, {
          code: "MissingAgentToken",
        });
      }

      const epoch = Date.now();
      const childEnv = this._buildCleanRunnerEnv(agentId, agentToken);
      const child = spawn(
        process.execPath,
        [
          this.runnerScript,
          "--id",
          agentId,
          "--home",
          this.store.agentnetHome,
          "--url",
          this.routerUrl,
        ],
        {
          cwd: this.repoRoot,
          env: childEnv,
          stdio: ["ignore", "ignore", "pipe"],
        },
      );

      let stderrTail = "";
      child.stderr?.on("data", (chunk) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
      });

      const procEntry = {
        child,
        pid: child.pid,
        startedAt: Date.now(),
        epoch,
        manualStop: false,
      };
      this.processes.set(agentId, procEntry);

      const rt = this._getRuntime(agentId);
      rt.state = "starting";
      rt.pid = child.pid;
      rt.epoch = epoch;
      rt.last_error = null;
      this._emitStateChange(agentId, { reason });

      await this.store.appendAudit({
        event: "agent.runner.spawned",
        agent_id: agentId,
        pid: child.pid,
        reason,
      });

      child.on("exit", async (code, signal) => {
        const cur = this.processes.get(agentId);
        if (cur && cur.child === child) {
          this.processes.delete(agentId);
        }

        const cleanExit = procEntry.manualStop || (code === 0 && !signal);
        const runtime = this._getRuntime(agentId);
        if (runtime.pid === child.pid || !this.processes.has(agentId)) {
          runtime.pid = null;
          runtime.current_msg_id = null;
          runtime.state = cleanExit ? "dormant" : "error";
          if (!cleanExit) {
            runtime.last_error = stderrTail.trim() || `Runner exited with code=${code} signal=${signal}`;
          }
        }

        await this.store.appendAudit({
          event: cleanExit ? "agent.runner.exited" : "agent.runner.crashed",
          agent_id: agentId,
          pid: child.pid,
          exit_code: code,
          signal: signal || null,
        });

        this._emitStateChange(agentId, {
          exit_code: code,
          signal: signal || null,
          crashed: !cleanExit,
        });

        if (!this.closing && !procEntry.manualStop) {
          const latestManifest = await this._readManifest(agentId);
          if (latestManifest?.lifecycle?.mode === "daemon") {
            const maxBackoffMs =
              Math.max(1, Number(latestManifest.lifecycle.max_restart_backoff_sec ?? 30)) * 1000;
            const prevRec = this.restarts.get(agentId) || { timer: null, attempts: 0 };
            const attempts = prevRec.attempts + 1;
            const delayMs = Math.min(maxBackoffMs, 200 * Math.pow(2, Math.min(attempts - 1, 6)));

            const timer = setTimeout(() => {
              const r = this.restarts.get(agentId);
              if (r) r.timer = null;
              if (!this.closing) {
                this.startAgent(agentId, { reason: `daemon_restart_${attempts}` }).catch(() => {});
              }
            }, delayMs);
            timer.unref?.();

            this.restarts.set(agentId, { timer, attempts });
            this.broadcast({
              type: "agent.restart.scheduled",
              agent_id: agentId,
              attempt: attempts,
              delay_ms: delayMs,
              timestamp: new Date().toISOString(),
            });
          }
        }
      });

      return this.inspectAgent(agentId);
    })();

    this.startingPromises.set(agentId, startPromise);
    try {
      return await startPromise;
    } finally {
      this.startingPromises.delete(agentId);
    }
  }

  async stopAgent(agentId, { timeoutMs = 5000 } = {}) {
    if (!isValidAgentId(agentId)) {
      throw createHttpError(400, `Invalid agent_id "${agentId}".`, { code: "InvalidAgentId" });
    }

    const pendingRestart = this.restarts.get(agentId);
    if (pendingRestart?.timer) {
      clearTimeout(pendingRestart.timer);
      this.restarts.delete(agentId);
    }

    const entry = this.processes.get(agentId);
    if (entry) {
      entry.manualStop = true;
      const rt = this._getRuntime(agentId);
      rt.state = "stopping";
      this._emitStateChange(agentId, { reason: "manual_stop" });

      if (isPidAlive(entry.pid)) {
        const exited = new Promise((resolve) => {
          const timer = setTimeout(() => {
            try {
              entry.child.kill("SIGKILL");
            } catch {
              // ignore
            }
            resolve();
          }, timeoutMs);
          timer.unref?.();
          entry.child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
        try {
          entry.child.kill("SIGTERM");
        } catch {
          // ignore
        }
        await exited;
      }
      this.processes.delete(agentId);
    } else {
      const lockData = await readJsonIfExists(this.store.getAgentLockPath(agentId));
      if (lockData?.pid && isPidAlive(Number(lockData.pid))) {
        try {
          process.kill(Number(lockData.pid), "SIGTERM");
        } catch {
          // ignore
        }
      }
    }

    const rt = this._getRuntime(agentId);
    rt.state = "dormant";
    rt.pid = null;
    rt.current_msg_id = null;
    this._emitStateChange(agentId, { reason: "stopped" });
    return { ok: true, agent_id: agentId, state: "dormant" };
  }

  async notifyInboxReady(agentId, _envelope) {
    if (this.closing) return;
    if (this.routerEngine.isWakePaused(agentId)) return;
    if (this.routerEngine.hasConnectedStream(agentId, { runnerOnly: true })) return;
    try {
      await this.startAgent(agentId, { reason: "wake_on_message" });
    } catch (err) {
      const rt = this._getRuntime(agentId);
      rt.state = "error";
      rt.last_error = err instanceof Error ? err.message : String(err);
      this._emitStateChange(agentId, { error: rt.last_error });
    }
  }

  async handleHeartbeat(agentId, body, principal) {
    this.authGate.enforceAgentScope(principal, agentId);
    const rt = this._getRuntime(agentId);
    const prevState = rt.state;
    const nextState = String(body?.state || rt.state || "idle_warm");

    rt.state = nextState;
    if (body?.pid !== undefined) rt.pid = body.pid;
    if (body?.epoch !== undefined) rt.epoch = body.epoch;
    if (body?.current_msg_id !== undefined) rt.current_msg_id = body.current_msg_id;
    if (body?.sandbox !== undefined) rt.sandbox = body.sandbox;
    if (body?.error !== undefined) rt.last_error = body.error;
    rt.last_heartbeat_at = new Date().toISOString();

    if (nextState === "idle_warm") {
      const restartRec = this.restarts.get(agentId);
      if (restartRec && !restartRec.timer) {
        restartRec.attempts = 0;
      }
    }

    if (prevState !== nextState || nextState === "busy" || nextState === "dormant" || nextState === "error") {
      this._emitStateChange(agentId, {
        reason: body?.reason || "heartbeat",
        cli_session_id: body?.cli_session_id || null,
        total_turns: body?.total_turns ?? null,
      });
    }

    return { ok: true, agent_id: agentId, state: rt.state };
  }

  async readAgentLogs(agentId, { tail = 50 } = {}, principal) {
    this.authGate.enforceAgentScope(principal, agentId);
    const manifest = await this._readManifest(agentId);
    if (!manifest) {
      throw createHttpError(404, `Agent "${agentId}" not found.`, { code: "AgentNotFound" });
    }
    const rows = await readJsonl(this.store.getAgentLogsPath(agentId));
    const n = Math.max(1, Math.min(1000, Number(tail) || 50));
    return {
      ok: true,
      agent_id: agentId,
      total: rows.length,
      logs: rows.slice(-n),
    };
  }

  async startDaemonAgents() {
    if (this.closing) return;
    const ids = await this._discoverAgentIds();
    for (const id of ids) {
      const manifest = await this._readManifest(id);
      if (!manifest) continue;

      const existingReg = await this.store.getRegisteredAgent(id);
      if (!existingReg) {
        try {
          const rawToken = (await readFile(this.store.getAgentTokenPath(id), "utf8")).trim();
          if (rawToken) {
            await chmod(this.store.getAgentTokenPath(id), 0o600).catch(() => {});
            await this.store.upsertAgentRegistry(id, {
              tokenSha256: sha256Hex(rawToken),
              tokenPrefix: `${rawToken.slice(0, Math.min(24, rawToken.length))}...`,
              capabilities: manifest.capabilities || [],
              topics: manifest.topics || [],
              role: manifest.role || "",
              cliDriver: manifest.cli?.driver || "mock",
            });
          }
        } catch {
          // ignore agents without token
        }
      }

      if (manifest.lifecycle?.mode === "daemon") {
        this.startAgent(id, { reason: "daemon_startup" }).catch(() => {});
      }
    }
  }

  async close() {
    this.closing = true;
    for (const rec of this.restarts.values()) {
      if (rec?.timer) clearTimeout(rec.timer);
    }
    this.restarts.clear();

    const activeIds = Array.from(this.processes.keys());
    await Promise.all(activeIds.map((id) => this.stopAgent(id, { timeoutMs: 2500 }).catch(() => {})));
  }
}
