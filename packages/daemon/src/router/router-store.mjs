import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, chmod, copyFile, mkdir, readdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  AGENT_ID_RE,
  LEGACY_CLI_AGENT_IDS,
  LEGACY_CLI_DRIVERS,
  PEER_ID_RE,
  SLUG_RE,
  TENANT_ID_RE,
  createHttpError,
  expandHome,
  isValidAgentId,
  isValidPeerId,
  isValidPrincipalName,
  isValidPublishedSlug,
  isValidRecipientAddress,
  isValidTenantId,
  matchesTopicPattern,
  normalizeTopics,
  parseAgentAddress,
  parseExchangeTarget,
  resolveAgentNetHome,
  scrubTracePreview,
} from "../../../protocol/src/index.mjs";

export {
  AGENT_ID_RE,
  PEER_ID_RE,
  SLUG_RE,
  TENANT_ID_RE,
  createHttpError,
  expandHome,
  isValidAgentId,
  isValidPeerId,
  isValidPrincipalName,
  isValidPublishedSlug,
  isValidRecipientAddress,
  isValidTenantId,
  matchesTopicPattern,
  normalizeTopics,
  parseAgentAddress,
  parseExchangeTarget,
  resolveAgentNetHome,
  scrubTracePreview,
};

const COMPACT_LINE_THRESHOLD = 200;
const TRACE_HOP_INDEX_MAX = 400;
const LEGACY_CLI_AGENT_ID_SET = new Set(LEGACY_CLI_AGENT_IDS);
const LEGACY_CLI_DRIVER_SET = new Set(LEGACY_CLI_DRIVERS);
const SAFE_AGENT_BACKUP_FILES = ["agent.json", "super-agent.json", "state.json", "SOUL.md", "MEMORY.md", "AGENTS.md"];

export function isLegacyCliRecord(agentId, cliDriver = "") {
  const id = String(agentId || "").trim().toLowerCase();
  const driver = String(cliDriver || "").trim().toLowerCase();
  return (Boolean(id) && LEGACY_CLI_AGENT_ID_SET.has(id)) || (Boolean(driver) && LEGACY_CLI_DRIVER_SET.has(driver));
}

export async function ensurePrivateDir(dirPath) {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  try {
    await chmod(dirPath, 0o700);
  } catch {
    // ignore on filesystems that do not support POSIX chmod
  }
}

export async function writeFileAtomic(filePath, content, { mode = 0o600 } = {}) {
  const dir = path.dirname(filePath);
  await ensurePrivateDir(dir);
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`,
  );
  try {
    await writeFile(tmpPath, content, { encoding: "utf8", mode });
    try {
      await chmod(tmpPath, mode);
    } catch {
      // ignore chmod failures on non-POSIX fs
    }
    await rename(tmpPath, filePath);
  } catch (err) {
    try {
      await unlink(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export async function writeJsonAtomic(filePath, data, { mode = 0o600 } = {}) {
  await writeFileAtomic(filePath, `${JSON.stringify(data, null, 2)}\n`, { mode });
}

export async function readJsonIfExists(filePath) {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw);
  } catch (err) {
    if (err && (err.code === "ENOENT" || err instanceof SyntaxError)) {
      return null;
    }
    throw err;
  }
}

export async function appendJsonl(filePath, record, { mode = 0o600 } = {}) {
  const dir = path.dirname(filePath);
  await ensurePrivateDir(dir);
  const line = `${JSON.stringify(record)}\n`;
  await appendFile(filePath, line, { encoding: "utf8", mode });
  try {
    await chmod(filePath, mode);
  } catch {
    // ignore
  }
}

export async function readJsonl(filePath) {
  let raw;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return [];
    throw err;
  }
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") {
        rows.push(parsed);
      }
    } catch {
      // skip malformed/truncated trailing line
    }
  }
  return rows;
}

export function isEnvelopeExpired(envelope, nowMs = Date.now()) {
  if (!envelope || typeof envelope !== "object") return false;
  const ttlMs = Number(envelope.ttl_ms);
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) return false;
  const createdMs = Date.parse(envelope.created_at || "");
  if (!Number.isFinite(createdMs)) return false;
  return createdMs + ttlMs <= nowMs;
}

export class RouterStore {
  constructor({ agentnetHome, moyuHome = null, tailnetSocketPath = "" } = {}) {
    this.agentnetHome = resolveAgentNetHome({ agentnetHome, moyuHome });
    this.routerDir = path.join(this.agentnetHome, "router");
    this.inboxDir = path.join(this.routerDir, "inbox");
    this.dlqDir = path.join(this.routerDir, "dlq");
    this.blobsDir = path.join(this.routerDir, "blobs");
    this.agentsDir = path.join(this.agentnetHome, "agents");
    this.runDir = path.join(this.agentnetHome, "run");
    this.registryPath = path.join(this.routerDir, "registry.json");
    this.tenantsPath = path.join(this.routerDir, "tenants.json");
    this.ledgerPath = path.join(this.routerDir, "ledger.jsonl");
    this.publishedPath = path.join(this.routerDir, "published.json");
    this.auditPath = path.join(this.routerDir, "audit.jsonl");
    this.adminTokenPath = path.join(this.routerDir, "admin.token");
    this.tailnetIngressSecretPath = path.join(this.routerDir, "tailnet-ingress.secret");
    this.nodeIdentityPath = path.join(this.routerDir, "node-identity.json");
    this.trustedPeersPath = path.join(this.routerDir, "trusted-peers.json");
    this.meshConfigPath = path.join(this.routerDir, "mesh-config.json");
    this.tracesPath = path.join(this.routerDir, "traces.jsonl");
    this.triagePath = path.join(this.routerDir, "inbox-triage.json");
    this.tailnetSocketPath = tailnetSocketPath
      ? expandHome(tailnetSocketPath)
      : path.join(this.runDir, "tailnet-ingress.sock");
    this._traceHops = new Map();
    this._inboxItems = new Map();
    this._writeQueue = Promise.resolve();
  }

  setTailnetSocketPath(socketPath) {
    this.tailnetSocketPath = socketPath
      ? expandHome(socketPath)
      : path.join(this.runDir, "tailnet-ingress.sock");
  }

  async init() {
    await ensurePrivateDir(this.agentnetHome);
    await ensurePrivateDir(this.routerDir);
    await ensurePrivateDir(this.inboxDir);
    await ensurePrivateDir(this.dlqDir);
    await ensurePrivateDir(this.blobsDir);
    await ensurePrivateDir(this.agentsDir);
    if (!existsSync(this.registryPath)) {
      await writeJsonAtomic(this.registryPath, { v: 1, agents: {} }, { mode: 0o600 });
    }
    await this.migrateLegacyCliState();
    this._traceHops.clear();
    const existingTraceRows = await readJsonl(this.tracesPath);
    for (const row of existingTraceRows) {
      if (row && row.msg_id && row.trace_id) {
        this._upsertTraceHopMemory(row);
      }
    }
    this._inboxItems.clear();
    const savedTriage = await readJsonIfExists(this.triagePath);
    if (savedTriage && Array.isArray(savedTriage.items)) {
      for (const item of savedTriage.items) {
        if (item && item.item_id) {
          this._inboxItems.set(String(item.item_id), item);
        }
      }
    }
  }

  getInboxItem(itemId) {
    const id = String(itemId || "").trim();
    const item = id ? this._inboxItems.get(id) : null;
    return item ? structuredClone(item) : null;
  }

  listInboxItems({ status = null, agentId = null, limit = 100 } = {}) {
    const out = [];
    for (const item of this._inboxItems.values()) {
      if (status && item.status !== status) continue;
      if (agentId && item.target_agent_id !== agentId) continue;
      out.push(structuredClone(item));
    }
    out.sort((a, b) =>
      String(b.received_at || b.updated_at || "").localeCompare(
        String(a.received_at || a.updated_at || ""),
      ),
    );
    const n = Math.max(1, Math.min(200, Number(limit) || 100));
    return out.slice(0, n);
  }

  listYouQueue({ limit = 50 } = {}) {
    return this.listInboxItems({ status: "needs_you", limit });
  }

  async upsertInboxItem(item) {
    if (!item || !item.item_id) {
      throw createHttpError(400, "Inbox item requires item_id.", { code: "InvalidInboxItem" });
    }
    return this._serialize(async () => {
      const id = String(item.item_id);
      const stored = structuredClone(item);
      this._inboxItems.set(id, stored);
      const sorted = Array.from(this._inboxItems.values())
        .sort((a, b) =>
          String(b.received_at || b.updated_at || "").localeCompare(
            String(a.received_at || a.updated_at || ""),
          ),
        )
        .slice(0, 200);
      this._inboxItems.clear();
      for (const row of sorted) {
        this._inboxItems.set(String(row.item_id), row);
      }
      await writeJsonAtomic(this.triagePath, { v: 1, items: sorted }, { mode: 0o600 });
      return structuredClone(stored);
    });
  }

  _serialize(fn) {
    const next = this._writeQueue.then(fn, fn);
    this._writeQueue = next.catch(() => {});
    return next;
  }

  getAgentDir(agentId) {
    if (!isValidAgentId(agentId)) {
      throw createHttpError(400, `Invalid agent_id "${agentId}".`, { code: "InvalidAgentId" });
    }
    return path.join(this.agentsDir, agentId);
  }

  getAgentManifestPath(agentId) {
    return path.join(this.getAgentDir(agentId), "agent.json");
  }

  getSuperAgentManifestPath(agentId) {
    return path.join(this.getAgentDir(agentId), "super-agent.json");
  }

  async readAgentOrSuperAgentManifest(agentId) {
    const manifest = await readJsonIfExists(this.getAgentManifestPath(agentId));
    if (manifest) return manifest;
    const sa = await readJsonIfExists(this.getSuperAgentManifestPath(agentId));
    if (!sa?.sa_id) return null;
    const leadRoute = sa.leadModel?.provider && sa.leadModel?.model
      ? `${sa.leadModel.provider}/${sa.leadModel.model}`
      : "deepseek-account/deepseek-v4-pro";
    return {
      v: 1,
      agent_id: sa.sa_id,
      sa_id: sa.sa_id,
      name: sa.name || sa.displayName || sa.sa_id,
      role: sa.purpose || "",
      capabilities: Array.isArray(sa.capabilities) ? sa.capabilities : [],
      topics: Array.isArray(sa.topics) ? sa.topics : [],
      agent_preset: "lead",
      model_route: leadRoute,
      lifecycle: {
        mode: "on_demand",
        max_concurrent_workers: Number(sa.quota?.maxConcurrentWorkers || 4),
      },
      cli: {
        driver: "dsh",
        bin: null,
        model: sa.leadModel?.model || "deepseek-v4-pro",
      },
      sandbox: {
        driver: "dir",
        workspace_dir: path.join(this.getAgentDir(sa.sa_id), "workspace"),
      },
      _superAgent: true,
    };
  }

  getAgentTokenPath(agentId) {
    return path.join(this.getAgentDir(agentId), "token");
  }

  getAgentStatePath(agentId) {
    return path.join(this.getAgentDir(agentId), "state.json");
  }

  getAgentLockPath(agentId) {
    return path.join(this.getAgentDir(agentId), "runner.lock");
  }

  getAgentLogsPath(agentId) {
    return path.join(this.getAgentDir(agentId), "logs", "runner.jsonl");
  }

  getInboxPath(agentId) {
    if (!isValidPrincipalName(agentId)) {
      throw createHttpError(400, `Invalid inbox target "${agentId}".`, { code: "InvalidAgentId" });
    }
    return path.join(this.inboxDir, `${agentId}.jsonl`);
  }

  getDlqPath(agentId) {
    if (!isValidPrincipalName(agentId)) {
      throw createHttpError(400, `Invalid DLQ target "${agentId}".`, { code: "InvalidAgentId" });
    }
    return path.join(this.dlqDir, `${agentId}.jsonl`);
  }

  async loadRegistry() {
    const reg = await readJsonIfExists(this.registryPath);
    if (!reg || typeof reg !== "object" || !reg.agents || typeof reg.agents !== "object") {
      return { v: 1, agents: {} };
    }
    return reg;
  }

  async upsertAgentRegistry(
    agentId,
    { tokenSha256, tokenPrefix, capabilities = [], topics = [], role = "", cliDriver = "mock" },
  ) {
    if (!isValidAgentId(agentId)) {
      throw createHttpError(400, `Invalid agent_id "${agentId}".`, { code: "InvalidAgentId" });
    }
    return this._serialize(async () => {
      const reg = await this.loadRegistry();
      const now = new Date().toISOString();
      const prev = reg.agents[agentId];
      reg.agents[agentId] = {
        agent_id: agentId,
        token_sha256: tokenSha256,
        token_prefix: tokenPrefix,
        capabilities: Array.isArray(capabilities) ? capabilities : [],
        topics: normalizeTopics(topics),
        role: String(role || ""),
        cli_driver: String(cliDriver || "mock"),
        created_at: prev?.created_at || now,
        updated_at: now,
        revoked_at: null,
      };
      await writeJsonAtomic(this.registryPath, reg, { mode: 0o600 });
      return reg.agents[agentId];
    });
  }

  async removeAgentRegistry(agentId) {
    if (!isValidAgentId(agentId)) {
      throw createHttpError(400, `Invalid agent_id "${agentId}".`, { code: "InvalidAgentId" });
    }
    return this._serialize(async () => {
      const reg = await this.loadRegistry();
      const existed = Boolean(reg.agents[agentId]);
      delete reg.agents[agentId];
      await writeJsonAtomic(this.registryPath, reg, { mode: 0o600 });
      return existed;
    });
  }

  async getRegisteredAgent(agentId) {
    if (!isValidAgentId(agentId)) return null;
    const reg = await this.loadRegistry();
    return reg.agents[agentId] || null;
  }

  async listRegisteredAgents() {
    const reg = await this.loadRegistry();
    return Object.values(reg.agents);
  }

  async appendInboxEnvelope(agentId, envelope) {
    const inboxPath = this.getInboxPath(agentId);
    return this._serialize(async () => {
      await appendJsonl(
        inboxPath,
        {
          op: "enqueue",
          msg_id: envelope.msg_id,
          enqueued_at: new Date().toISOString(),
          envelope,
        },
        { mode: 0o600 },
      );
    });
  }

  async ackInboxMessage(agentId, msgId, ackedBy = agentId) {
    const inboxPath = this.getInboxPath(agentId);
    return this._serialize(async () => {
      await appendJsonl(
        inboxPath,
        {
          op: "ack",
          msg_id: String(msgId),
          acked_by: String(ackedBy),
          acked_at: new Date().toISOString(),
        },
        { mode: 0o600 },
      );
      const rows = await readJsonl(inboxPath);
      if (rows.length >= COMPACT_LINE_THRESHOLD) {
        await this._compactInboxUnlocked(agentId);
      }
    });
  }

  async getPendingInbox(agentId, nowMs = Date.now()) {
    const inboxPath = this.getInboxPath(agentId);
    const rows = await readJsonl(inboxPath);
    const stateByMsgId = new Map();

    for (const row of rows) {
      if (row.op === "enqueue" && row.envelope?.msg_id) {
        const msgId = row.envelope.msg_id;
        const env = {
          ...row.envelope,
          attempts: Number(row.envelope.attempts || 0),
        };
        const cur = stateByMsgId.get(msgId);
        if (!cur || cur.status !== "pending" || env.replayed_at !== cur.envelope.replayed_at) {
          stateByMsgId.set(msgId, {
            status: "pending",
            envelope: env,
            attempts: env.attempts,
            last_error: null,
          });
        }
      } else if (row.op === "fail" && row.msg_id) {
        const cur = stateByMsgId.get(row.msg_id);
        if (cur && cur.status === "pending") {
          cur.attempts = Number(row.attempt ?? cur.attempts + 1);
          cur.last_error = row.error || cur.last_error || null;
          cur.envelope = {
            ...cur.envelope,
            attempts: cur.attempts,
          };
        }
      } else if (row.op === "ack" && row.msg_id) {
        const cur = stateByMsgId.get(row.msg_id);
        if (cur) cur.status = "acked";
      } else if (row.op === "dead_letter" && row.msg_id) {
        const cur = stateByMsgId.get(row.msg_id);
        if (cur) cur.status = "dead_lettered";
      }
    }

    const pending = [];
    const expired = [];
    for (const rec of stateByMsgId.values()) {
      if (rec.status !== "pending") continue;
      if (isEnvelopeExpired(rec.envelope, nowMs)) {
        expired.push(rec.envelope);
      } else {
        pending.push(rec.envelope);
      }
    }

    return { pending, expired, totalRows: rows.length };
  }

  async _compactInboxUnlocked(agentId, nowMs = Date.now()) {
    const inboxPath = this.getInboxPath(agentId);
    const { pending } = await this.getPendingInbox(agentId, nowMs);
    const lines = pending
      .map((envelope) =>
        JSON.stringify({
          op: "enqueue",
          msg_id: envelope.msg_id,
          enqueued_at: envelope.created_at || new Date(nowMs).toISOString(),
          envelope,
        }),
      )
      .join("\n");
    await writeFileAtomic(inboxPath, lines ? `${lines}\n` : "", { mode: 0o600 });
    return pending.length;
  }

  async compactInbox(agentId, nowMs = Date.now()) {
    return this._serialize(() => this._compactInboxUnlocked(agentId, nowMs));
  }

  async countPendingInbox(agentId, nowMs = Date.now()) {
    const { pending } = await this.getPendingInbox(agentId, nowMs);
    return pending.length;
  }

  async listInboxAgentIds() {
    let entries = [];
    try {
      entries = await readdir(this.inboxDir);
    } catch (err) {
      if (err && err.code === "ENOENT") return [];
      throw err;
    }
    return entries
      .filter((e) => e.endsWith(".jsonl"))
      .map((e) => e.slice(0, -".jsonl".length))
      .filter((id) => isValidPrincipalName(id))
      .sort();
  }

  async listDlqAgentIds() {
    let entries = [];
    try {
      entries = await readdir(this.dlqDir);
    } catch (err) {
      if (err && err.code === "ENOENT") return [];
      throw err;
    }
    return entries
      .filter((e) => e.endsWith(".jsonl"))
      .map((e) => e.slice(0, -".jsonl".length))
      .filter((id) => isValidPrincipalName(id))
      .sort();
  }

  async recordInboxFailure(agentId, msgId, { error = "", failedBy = agentId, defaultMaxAttempts = 3 } = {}) {
    const inboxPath = this.getInboxPath(agentId);
    return this._serialize(async () => {
      const { pending } = await this.getPendingInbox(agentId);
      const env = pending.find((e) => e.msg_id === msgId);
      if (!env) return null;

      const nextAttempts = Number(env.attempts || 0) + 1;
      const maxAttempts = Math.max(1, Number(env.max_attempts || defaultMaxAttempts));
      const now = new Date().toISOString();

      if (nextAttempts >= maxAttempts) {
        await appendJsonl(
          inboxPath,
          {
            op: "dead_letter",
            msg_id: String(msgId),
            attempts: nextAttempts,
            error: String(error || ""),
            dead_lettered_at: now,
          },
          { mode: 0o600 },
        );

        const dlqEntry = {
          op: "dead_letter",
          msg_id: String(msgId),
          agent_id: agentId,
          attempts: nextAttempts,
          max_attempts: maxAttempts,
          last_error: String(error || ""),
          dead_lettered_at: now,
          envelope: {
            ...env,
            attempts: nextAttempts,
            max_attempts: maxAttempts,
          },
        };
        await appendJsonl(this.getDlqPath(agentId), dlqEntry, { mode: 0o600 });
        await this._compactInboxUnlocked(agentId);
        return {
          dead_lettered: true,
          attempts: nextAttempts,
          max_attempts: maxAttempts,
          entry: dlqEntry,
        };
      }

      await appendJsonl(
        inboxPath,
        {
          op: "fail",
          msg_id: String(msgId),
          attempt: nextAttempts,
          error: String(error || ""),
          failed_at: now,
          failed_by: String(failedBy || agentId),
        },
        { mode: 0o600 },
      );

      return {
        dead_lettered: false,
        attempts: nextAttempts,
        max_attempts: maxAttempts,
        envelope: {
          ...env,
          attempts: nextAttempts,
          max_attempts: maxAttempts,
        },
      };
    });
  }

  _reduceDlqRows(rows) {
    const byId = new Map();
    for (const row of rows) {
      if (row.op === "dead_letter" && row.msg_id) {
        byId.set(row.msg_id, row);
      } else if (row.op === "replayed" && row.msg_id) {
        byId.delete(row.msg_id);
      }
    }
    return Array.from(byId.values());
  }

  async getDlqMessages(agentId = null) {
    if (agentId) {
      const rows = await readJsonl(this.getDlqPath(agentId));
      return this._reduceDlqRows(rows);
    }
    const ids = await this.listDlqAgentIds();
    const all = [];
    for (const id of ids) {
      const rows = await readJsonl(this.getDlqPath(id));
      all.push(...this._reduceDlqRows(rows));
    }
    return all;
  }

  async findDlqMessageById(msgId) {
    const target = String(msgId || "").trim();
    if (!target) return null;
    const ids = await this.listDlqAgentIds();
    for (const id of ids) {
      const entries = await this.getDlqMessages(id);
      const entry = entries.find((e) => e.msg_id === target);
      if (entry) {
        return { agentId: id, entry };
      }
    }
    return null;
  }

  async markDlqReplayed(agentId, msgId, { replayedBy = "owner" } = {}) {
    const dlqPath = this.getDlqPath(agentId);
    return this._serialize(async () => {
      await appendJsonl(
        dlqPath,
        {
          op: "replayed",
          msg_id: String(msgId),
          replayed_by: String(replayedBy || "owner"),
          replayed_at: new Date().toISOString(),
        },
        { mode: 0o600 },
      );
      const rows = await readJsonl(dlqPath);
      const active = this._reduceDlqRows(rows);
      const lines = active.map((item) => JSON.stringify(item)).join("\n");
      await writeFileAtomic(dlqPath, lines ? `${lines}\n` : "", { mode: 0o600 });
      return active.length;
    });
  }

  async collectActiveBlobRefs(nowMs = Date.now()) {
    const refs = new Set();
    const inboxIds = await this.listInboxAgentIds();
    for (const id of inboxIds) {
      const { pending } = await this.getPendingInbox(id, nowMs);
      for (const env of pending) {
        for (const blob of env.blobs || []) {
          if (blob?.sha256) refs.add(String(blob.sha256).toLowerCase());
        }
      }
    }
    const dlqEntries = await this.getDlqMessages(null);
    for (const entry of dlqEntries) {
      for (const blob of entry.envelope?.blobs || []) {
        if (blob?.sha256) refs.add(String(blob.sha256).toLowerCase());
      }
    }
    return refs;
  }

  async compactAllInboxes({ nowMs = Date.now(), dryRun = false } = {}) {
    const ids = await this.listInboxAgentIds();
    let compactedInboxes = 0;
    let removedInboxRows = 0;
    let expiredPruned = 0;

    for (const id of ids) {
      await this._serialize(async () => {
        const { pending, expired, totalRows } = await this.getPendingInbox(id, nowMs);
        expiredPruned += expired.length;
        const removed = Math.max(0, totalRows - pending.length);
        if (removed > 0) {
          compactedInboxes += 1;
          removedInboxRows += removed;
          if (!dryRun) {
            await this._compactInboxUnlocked(id, nowMs);
          }
        }
      });
    }

    return {
      compacted_inboxes: compactedInboxes,
      removed_inbox_rows: removedInboxRows,
      expired_pruned: expiredPruned,
    };
  }

  async appendAudit(entry) {
    await appendJsonl(
      this.auditPath,
      {
        ts: new Date().toISOString(),
        ...entry,
      },
      { mode: 0o600 },
    );
  }

  _upsertTraceHopMemory(input) {
    const msgId = String(input?.msg_id || "").trim();
    if (!msgId) return null;
    const prev = this._traceHops.get(msgId);
    const traceId = String(input?.trace_id || prev?.trace_id || "").trim();
    if (!traceId) return null;

    const now = new Date().toISOString();
    const pick = (key, fallback = null) =>
      input[key] !== undefined ? input[key] : prev?.[key] !== undefined ? prev[key] : fallback;

    const rawError = input.error !== undefined ? input.error : prev?.error ?? null;
    const rawPreview = input.text_preview !== undefined ? input.text_preview : prev?.text_preview ?? "";
    const createdAt = String(pick("created_at", now) || now);
    const updatedAt = String(input.updated_at || now);

    let latencyMs = pick("latency_ms", null);
    if (latencyMs === null && input.status && ["replied", "failed", "delivered", "scrubbed"].includes(input.status)) {
      const startMs = Date.parse(createdAt);
      const endMs = Date.parse(updatedAt);
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
        latencyMs = endMs - startMs;
      }
    }

    const record = {
      msg_id: msgId,
      parent_msg_id: pick("parent_msg_id", null),
      trace_id: traceId,
      from: String(pick("from", "owner") || "owner"),
      to: String(pick("to", "") || ""),
      resolved_to: String(pick("resolved_to", pick("to", "")) || ""),
      exchange_mode: String(pick("exchange_mode", "direct") || "direct"),
      kind: String(pick("kind", "task.request") || "task.request"),
      hop_count: Number(pick("hop_count", 0) || 0),
      lane: String(pick("lane", "control") || "control"),
      delivery: String(pick("delivery", "at_least_once") || "at_least_once"),
      status: String(pick("status", "queued") || "queued"),
      blob_bytes: Number(pick("blob_bytes", 0) || 0),
      attempts: Number(pick("attempts", 0) || 0),
      error_code: input.error_code !== undefined ? input.error_code : prev?.error_code ?? null,
      error: rawError ? scrubTracePreview(rawError, 200) : null,
      text_preview: rawPreview ? scrubTracePreview(rawPreview, 120) : "",
      peer_id: pick("peer_id", null),
      route_path: pick("route_path", null),
      thread_id: pick("thread_id", null),
      trigger_id: pick("trigger_id", null),
      worker_id: pick("worker_id", null),
      batch_id: pick("batch_id", null),
      batch_size: pick("batch_size", null),
      channel: pick("channel", null),
      created_at: createdAt,
      updated_at: updatedAt,
      latency_ms: latencyMs,
    };

    if (prev) {
      this._traceHops.delete(msgId);
    }
    this._traceHops.set(msgId, record);
    while (this._traceHops.size > TRACE_HOP_INDEX_MAX) {
      const oldestKey = this._traceHops.keys().next().value;
      if (oldestKey === undefined) break;
      this._traceHops.delete(oldestKey);
    }
    return record;
  }

  async recordTraceHop(hopInput = {}) {
    const record = this._upsertTraceHopMemory(hopInput);
    if (!record) return null;
    await this._serialize(async () => {
      await appendJsonl(this.tracesPath, record, { mode: 0o600 });
    });
    return record;
  }

  getTraceHop(msgId) {
    const key = String(msgId || "").trim();
    return key ? this._traceHops.get(key) || null : null;
  }

  listTraceHopsForAgent(agentId, { limit = 100 } = {}) {
    const target = String(agentId || "").trim();
    if (!target) return [];
    const matchesPrincipal = (val) => {
      const s = String(val || "").trim();
      return s === target || s.startsWith(`${target}@`);
    };
    const matched = [];
    for (const hop of this._traceHops.values()) {
      if (
        matchesPrincipal(hop.from) ||
        matchesPrincipal(hop.to) ||
        matchesPrincipal(hop.resolved_to)
      ) {
        matched.push({ ...hop });
      }
    }
    matched.sort((a, b) => {
      const cmp = String(a.created_at || "").localeCompare(String(b.created_at || ""));
      return cmp !== 0 ? cmp : Number(a.hop_count || 0) - Number(b.hop_count || 0);
    });
    const n = Math.max(1, Math.min(400, Number(limit) || 100));
    return matched.slice(-n);
  }

  listTraces({ limit = 50, onlyErrors = false } = {}) {
    const byTrace = new Map();
    for (const hop of this._traceHops.values()) {
      if (!byTrace.has(hop.trace_id)) {
        byTrace.set(hop.trace_id, []);
      }
      byTrace.get(hop.trace_id).push({ ...hop });
    }

    const traces = [];
    for (const [traceId, hops] of byTrace.entries()) {
      hops.sort((a, b) => {
        const cmp = String(a.created_at || "").localeCompare(String(b.created_at || ""));
        return cmp !== 0 ? cmp : Number(a.hop_count || 0) - Number(b.hop_count || 0);
      });
      const rootHop = hops.find((h) => !h.parent_msg_id) || hops[0];
      let updatedAt = hops[0].updated_at || hops[0].created_at || "";
      let errorCount = 0;
      for (const h of hops) {
        const ts = h.updated_at || h.created_at || "";
        if (ts > updatedAt) updatedAt = ts;
        if (["failed", "dead_lettered", "scrubbed"].includes(h.status) || Boolean(h.error_code)) {
          errorCount += 1;
        }
      }
      const hasError = errorCount > 0;
      if (onlyErrors && !hasError) continue;
      traces.push({
        trace_id: traceId,
        root_msg_id: rootHop.msg_id,
        started_at: hops[0].created_at,
        updated_at: updatedAt,
        has_error: hasError,
        error_count: errorCount,
        hop_count: hops.length,
        hops,
      });
    }

    traces.sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")));
    const n = Math.max(1, Math.min(150, Number(limit) || 50));
    return traces.slice(0, n);
  }

  async readAuditLogs({ agentId = null, limit = 50 } = {}) {
    const rows = await readJsonl(this.auditPath);
    const filtered = agentId
      ? rows.filter(
          (r) =>
            r.agent_id === agentId ||
            r.from === agentId ||
            r.to === agentId ||
            r.actor === agentId,
        )
      : rows;
    const n = Math.max(1, Math.min(1000, Number(limit) || 50));
    return filtered.slice(-n);
  }

  async migrateLegacyCliState() {
    return this._serialize(async () => {
      const overviewPath = path.join(this.routerDir, "agent-overview.json");
      const routerSessionsPath = path.join(this.routerDir, "router-sessions.json");
      const saRegistryPath = path.join(this.agentnetHome, "agents-registry.json");

      const [reg, overview, routerSessions, triage, saReg] = await Promise.all([
        readJsonIfExists(this.registryPath),
        readJsonIfExists(overviewPath),
        readJsonIfExists(routerSessionsPath),
        readJsonIfExists(this.triagePath),
        readJsonIfExists(saRegistryPath),
      ]);
      const traceRows = await readJsonl(this.tracesPath);

      const prunedIds = new Set();

      const legacyDirEntries = [];
      let agentDirEntries = [];
      try {
        agentDirEntries = await readdir(this.agentsDir, { withFileTypes: true });
      } catch (err) {
        if (!err || err.code !== "ENOENT") throw err;
      }
      for (const entry of agentDirEntries) {
        if (!entry.isDirectory()) continue;
        const manifest = await readJsonIfExists(path.join(this.agentsDir, entry.name, "agent.json"));
        if (isLegacyCliRecord(entry.name, manifest?.cli?.driver)) {
          prunedIds.add(entry.name);
          legacyDirEntries.push(entry.name);
        }
      }

      const legacyRegIds = [];
      if (reg?.agents && typeof reg.agents === "object") {
        for (const [id, entry] of Object.entries(reg.agents)) {
          if (isLegacyCliRecord(id, entry?.cli_driver) || prunedIds.has(id)) {
            prunedIds.add(id);
            legacyRegIds.push(id);
          }
        }
      }

      const legacyOverviewIds = [];
      if (Array.isArray(overview?.records)) {
        for (const rec of overview.records) {
          if (isLegacyCliRecord(rec?.agent_id) || prunedIds.has(rec?.agent_id)) {
            if (rec?.agent_id) prunedIds.add(rec.agent_id);
            legacyOverviewIds.push(rec?.agent_id);
          }
        }
      }

      const legacySessionIds = [];
      if (Array.isArray(routerSessions?.sessions)) {
        for (const sess of routerSessions.sessions) {
          if (isLegacyCliRecord(sess?.agent_id, sess?.cli_driver) || prunedIds.has(sess?.agent_id)) {
            if (sess?.agent_id) prunedIds.add(sess.agent_id);
            legacySessionIds.push(sess?.agent_id);
          }
        }
      }

      const hasLegacyTriage =
        Array.isArray(triage?.items) &&
        triage.items.some(
          (item) =>
            isLegacyCliRecord(item?.target_agent_id, item?.cli_driver) ||
            (item?.target_agent_id && prunedIds.has(item.target_agent_id)),
        );

      const basePrincipal = (val) => String(val || "").trim().toLowerCase().split(/[@#]/)[0];
      const isLegacyTraceRow = (row) =>
        [row?.from, row?.to, row?.resolved_to].some((val) => {
          const base = basePrincipal(val);
          return Boolean(base) && (LEGACY_CLI_AGENT_ID_SET.has(base) || prunedIds.has(base));
        });
      const hasLegacyTraces = traceRows.some(isLegacyTraceRow);

      const hasLegacySaReg =
        Array.isArray(saReg?.agents) &&
        saReg.agents.some((a) => isLegacyCliRecord(a?.sa_id, a?.cli_driver) || prunedIds.has(a?.sa_id));

      if (
        legacyDirEntries.length === 0 &&
        legacyRegIds.length === 0 &&
        legacyOverviewIds.length === 0 &&
        legacySessionIds.length === 0 &&
        !hasLegacyTriage &&
        !hasLegacyTraces &&
        !hasLegacySaReg
      ) {
        return { migrated: false, pruned_ids: [], backup_dir: null };
      }

      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const backupDir = path.join(this.agentnetHome, "backups", `legacy-cli-migration-${stamp}`);
      await ensurePrivateDir(backupDir);

      const backupFileIfPresent = async (srcPath, relDest) => {
        if (!existsSync(srcPath)) return;
        const destPath = path.join(backupDir, relDest);
        await ensurePrivateDir(path.dirname(destPath));
        await copyFile(srcPath, destPath);
        await chmod(destPath, 0o600).catch(() => {});
      };

      if (legacyRegIds.length > 0 && reg?.agents) {
        await backupFileIfPresent(this.registryPath, path.join("router", "registry.json"));
        for (const id of legacyRegIds) delete reg.agents[id];
        await writeJsonAtomic(this.registryPath, reg, { mode: 0o600 });
      }

      if (legacyOverviewIds.length > 0 && Array.isArray(overview?.records)) {
        await backupFileIfPresent(overviewPath, path.join("router", "agent-overview.json"));
        overview.records = overview.records.filter(
          (rec) => !isLegacyCliRecord(rec?.agent_id) && !prunedIds.has(rec?.agent_id),
        );
        await writeJsonAtomic(overviewPath, overview, { mode: 0o600 });
      }

      if (legacySessionIds.length > 0 && Array.isArray(routerSessions?.sessions)) {
        await backupFileIfPresent(routerSessionsPath, path.join("router", "router-sessions.json"));
        routerSessions.sessions = routerSessions.sessions.filter(
          (s) => !isLegacyCliRecord(s?.agent_id, s?.cli_driver) && !prunedIds.has(s?.agent_id),
        );
        await writeJsonAtomic(routerSessionsPath, routerSessions, { mode: 0o600 });
      }

      if (hasLegacyTriage && Array.isArray(triage?.items)) {
        await backupFileIfPresent(this.triagePath, path.join("router", "inbox-triage.json"));
        triage.items = triage.items.filter(
          (item) =>
            !isLegacyCliRecord(item?.target_agent_id, item?.cli_driver) &&
            !(item?.target_agent_id && prunedIds.has(item.target_agent_id)),
        );
        await writeJsonAtomic(this.triagePath, triage, { mode: 0o600 });
      }

      if (hasLegacyTraces) {
        await backupFileIfPresent(this.tracesPath, path.join("router", "traces.jsonl"));
        const keptRows = traceRows.filter((row) => !isLegacyTraceRow(row));
        const body = keptRows.map((r) => JSON.stringify(r)).join("\n");
        await writeFileAtomic(this.tracesPath, body ? `${body}\n` : "", { mode: 0o600 });
      }

      if (hasLegacySaReg && Array.isArray(saReg?.agents)) {
        await backupFileIfPresent(saRegistryPath, "agents-registry.json");
        saReg.agents = saReg.agents.filter(
          (a) => !isLegacyCliRecord(a?.sa_id, a?.cli_driver) && !prunedIds.has(a?.sa_id),
        );
        if (saReg.threadBindings && typeof saReg.threadBindings === "object") {
          for (const [tid, saId] of Object.entries(saReg.threadBindings)) {
            if (isLegacyCliRecord(saId) || prunedIds.has(saId)) {
              delete saReg.threadBindings[tid];
            }
          }
        }
        if (saReg.primarySaId && (isLegacyCliRecord(saReg.primarySaId) || prunedIds.has(saReg.primarySaId))) {
          saReg.primarySaId = saReg.agents[0]?.sa_id || "xiaoyu";
        }
        await writeJsonAtomic(saRegistryPath, saReg, { mode: 0o600 });
      }

      for (const dirName of legacyDirEntries) {
        const srcAgentDir = path.join(this.agentsDir, dirName);
        for (const docFile of SAFE_AGENT_BACKUP_FILES) {
          await backupFileIfPresent(path.join(srcAgentDir, docFile), path.join("agents", dirName, docFile));
        }
        await rm(srcAgentDir, { recursive: true, force: true });
      }

      const prunedList = Array.from(prunedIds).sort();
      await appendJsonl(
        this.auditPath,
        {
          ts: new Date().toISOString(),
          event: "migration.legacy_cli_pruned",
          pruned_ids: prunedList,
          backup_dir: backupDir,
        },
        { mode: 0o600 },
      );

      return {
        migrated: true,
        pruned_ids: prunedList,
        backup_dir: backupDir,
      };
    });
  }
}
