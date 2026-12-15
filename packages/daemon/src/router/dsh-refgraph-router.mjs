import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, readFile } from "node:fs/promises";
import path from "node:path";

import {
  DEFAULT_PUBLIC_DOMAIN,
  DEFAULT_SUPER_AGENT_LEAD_MODEL,
  DEFAULT_SUPER_AGENT_PARTNER_MODEL,
  INLINE_PREVIEW_MAX_CHARS,
  LEGACY_CLI_AGENT_IDS,
  LEGACY_CLI_DRIVERS,
  TOKEN_PREFIXES,
  buildInlinePreview,
  createSuperAgentRecord,
  generateSessionId,
  generateThreadId,
  isValidSuperAgentId,
  matchesTopicPattern,
  normalizeTopics,
  parseSubdomainAgent,
  shapeChannelEgress,
  slugifySuperAgentId,
} from "../../../protocol/src/index.mjs";
import { MAX_CONTROL_FRAME_BYTES, generateMsgId, generateTraceId } from "./router-engine.mjs";
import {
  createHttpError,
  ensurePrivateDir,
  isLegacyCliRecord,
  readJsonIfExists,
  writeFileAtomic,
  writeJsonAtomic,
} from "./router-store.mjs";

const MAX_ADMIN_BODY_BYTES = 256 * 1024;
const LEGACY_CLI_AGENT_ID_SET = new Set(LEGACY_CLI_AGENT_IDS);
const LEGACY_CLI_DRIVER_SET = new Set(LEGACY_CLI_DRIVERS);

const INBOX_UNCERTAIN_RE =
  /(不确定|不清楚|拍板|店主|审批|怎么选|哪个方案|预算|定价|策略决定|删库|drop\s+table|not\s+sure|unsure|ambiguous|unclear|need\s+approval|owner\s+decide|which\s+option|human\s+review)/i;

const SEEDED_SUPER_AGENTS = Object.freeze([
  Object.freeze({
    sa_id: "xiaoyu",
    subdomain: "xiaoyu",
    name: "小鱼",
    displayName: "小鱼",
    purpose: "Primary engineering, architecture, coding, and debugging Super Agent",
    capabilities: ["cap:code", "cap:arch", "cap:debug"],
    topics: ["code.*", "arch.*", "debug.*"],
    routing_keywords: [
      "代码",
      "实现",
      "重构",
      "架构",
      "设计",
      "排障",
      "单测",
      "修复",
      "code",
      "arch",
      "debug",
      "refactor",
      "test",
      "bug",
      "fix",
    ],
    avatar_archetype: "otto_exec",
    pixel_color: "#4f6ef7",
    status: "active",
    seeded: true,
    leadModel: { ...DEFAULT_SUPER_AGENT_LEAD_MODEL },
    partnerModel: { ...DEFAULT_SUPER_AGENT_PARTNER_MODEL },
  }),
  Object.freeze({
    sa_id: "researcher",
    subdomain: "researcher",
    name: "Researcher",
    displayName: "Researcher",
    purpose: "Deep literature research, benchmark survey, and citation synthesis Super Agent",
    capabilities: ["cap:research", "cap:literature"],
    topics: ["research.*", "literature.*"],
    routing_keywords: [
      "调研",
      "论文",
      "检索",
      "综述",
      "分析",
      "literature",
      "research",
      "survey",
      "paper",
      "benchmark",
    ],
    avatar_archetype: "sentinel_bot",
    pixel_color: "#06b6d4",
    status: "active",
    seeded: true,
    leadModel: { ...DEFAULT_SUPER_AGENT_LEAD_MODEL },
    partnerModel: { ...DEFAULT_SUPER_AGENT_PARTNER_MODEL },
  }),
]);

function normalizeCapabilityToken(rawCap) {
  const s = String(rawCap || "").trim().toLowerCase();
  if (!s) return "";
  return s.startsWith("cap:") ? s.slice(4) : s;
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildSuperAgentSoul(record) {
  const display = record.name || record.displayName || record.sa_id;
  return `# ${display} (${record.sa_id})

- **Super Agent ID**: \`${record.sa_id}\`
- **Subdomain**: \`${record.subdomain}\`
- **Purpose**: ${record.purpose || "Autonomous Super Agent"}
- **Capabilities**: ${(record.capabilities || []).join(", ") || "general"}
- **Topics**: ${(record.topics || []).join(", ") || "*"}
- **Lead Model**: \`${record.leadModel.provider}/${record.leadModel.model}\` (effort=${record.leadModel.reasoningEffort})
- **Partner Model**: \`${record.partnerModel.provider}/${record.partnerModel.model}\` (effort=${record.partnerModel.reasoningEffort})

## Operating Contract
- Lead triages requests, defines a concrete verification gate first, and delegates execution to continuable Partner sessions.
- Preserve Background Truth prefix invariants and record YAMATO result cards on settlement.
`;
}

export class SuperAgentRegistry {
  constructor({ store, dshKernel = null, supervisor = null, broadcast = null } = {}) {
    this.store = store;
    this.dshKernel = dshKernel;
    this.supervisor = supervisor;
    this.broadcast = typeof broadcast === "function" ? broadcast : () => {};
    this.registryPath = path.join(store.agentnetHome, "agents-registry.json");
    this.primarySaId = "xiaoyu";
    this.agents = new Map();
    this.threadBindings = new Map();
    this._writeQueue = Promise.resolve();
  }

  _serialize(fn) {
    const next = this._writeQueue.then(fn, fn);
    this._writeQueue = next.catch(() => {});
    return next;
  }

  async _ensureAgentFiles(record) {
    const saDir = path.join(this.store.agentsDir, record.sa_id);
    const bgDir = path.join(saDir, "bg");
    await ensurePrivateDir(saDir);
    await ensurePrivateDir(bgDir);
    const soulPath = record.soulPath || path.join(saDir, "SOUL.md");
    record.soulPath = soulPath;
    if (!existsSync(soulPath)) {
      await writeFileAtomic(soulPath, buildSuperAgentSoul(record), { mode: 0o600 });
    }
    const metaPath = path.join(saDir, "super-agent.json");
    await writeJsonAtomic(metaPath, record, { mode: 0o600 });
  }

  async _persist() {
    return this._serialize(async () => {
      const payload = {
        v: 1,
        primarySaId: this.primarySaId,
        agents: Array.from(this.agents.values()),
        threadBindings: Object.fromEntries(this.threadBindings.entries()),
      };
      await writeJsonAtomic(this.registryPath, payload, { mode: 0o600 });
    });
  }

  async init() {
    await ensurePrivateDir(this.store.agentnetHome);
    await ensurePrivateDir(this.store.agentsDir);
    this.agents.clear();
    this.threadBindings.clear();

    const saved = await readJsonIfExists(this.registryPath);
    if (saved && Array.isArray(saved.agents) && saved.agents.length > 0) {
      let filteredLegacy = false;
      const keptRaw = saved.agents.filter((raw) => {
        if (!raw?.sa_id) return false;
        const cleanId = String(raw.sa_id).trim().toLowerCase();
        const cleanDriver = String(raw.cli_driver || raw.cli?.driver || "").trim().toLowerCase();
        if (
          raw.legacy_agent ||
          isLegacyCliRecord(cleanId, cleanDriver) ||
          LEGACY_CLI_AGENT_ID_SET.has(cleanId) ||
          LEGACY_CLI_DRIVER_SET.has(cleanDriver)
        ) {
          filteredLegacy = true;
          return false;
        }
        return true;
      });
      if (filteredLegacy) {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const backupDir = path.join(this.store.agentnetHome, "backups", `legacy-cli-migration-${stamp}`);
        await ensurePrivateDir(backupDir);
        await copyFile(this.registryPath, path.join(backupDir, "agents-registry.json")).catch(() => {});
      }
      if (saved.primarySaId && isValidSuperAgentId(saved.primarySaId) && !isLegacyCliRecord(saved.primarySaId)) {
        this.primarySaId = saved.primarySaId;
      }
      for (const raw of keptRaw) {
        const rec = createSuperAgentRecord(raw);
        if (raw?.customModels && typeof raw.customModels === "object") {
          rec.customModels = {
            lead: Boolean(raw.customModels.lead),
            partner: Boolean(raw.customModels.partner),
          };
        }
        if (!rec.soulPath) {
          rec.soulPath = path.join(this.store.agentsDir, rec.sa_id, "SOUL.md");
        }
        this.agents.set(rec.sa_id, rec);
        await this._ensureAgentFiles(rec);
      }
      if (saved.threadBindings && typeof saved.threadBindings === "object") {
        for (const [tid, saId] of Object.entries(saved.threadBindings)) {
          if (tid && saId && this.agents.has(String(saId).trim().toLowerCase())) {
            this.threadBindings.set(String(tid), String(saId));
          }
        }
      }
      if (this.agents.size > 0) {
        if (!this.agents.has(this.primarySaId)) {
          this.primarySaId = this.agents.keys().next().value;
        }
        if (filteredLegacy) {
          await this._persist();
        }
        return;
      }
    }

    for (const seed of SEEDED_SUPER_AGENTS) {
      const saDir = path.join(this.store.agentsDir, seed.sa_id);
      const rec = createSuperAgentRecord({
        ...seed,
        soulPath: path.join(saDir, "SOUL.md"),
      });
      this.agents.set(rec.sa_id, rec);
      await this._ensureAgentFiles(rec);
    }
    await this._persist();
  }

  getPrimarySaId() {
    return this.primarySaId || "xiaoyu";
  }

  listAgents({ includeLegacy = false } = {}) {
    return Array.from(this.agents.values())
      .filter((a) => includeLegacy || !a.legacy_agent)
      .map((a) => structuredClone(a));
  }

  getAgent(saIdOrSubdomain) {
    const key = String(saIdOrSubdomain || "").trim().toLowerCase();
    if (!key) return null;
    const direct = this.agents.get(key);
    if (direct) return structuredClone(direct);
    for (const rec of this.agents.values()) {
      if (rec.subdomain === key) return structuredClone(rec);
    }
    return null;
  }

  async resolveOrSyncAgent(candidateId) {
    const clean = String(candidateId || "").trim().toLowerCase();
    if (!clean) return null;
    const existing = this.getAgent(clean);
    if (existing) return existing;
    if (this.supervisor) {
      try {
        const legacy = await this.supervisor.inspectAgent(clean);
        if (legacy) {
          return await this.syncFromSupervisor(legacy);
        }
      } catch {}
    }
    return null;
  }

  async syncFromSupervisor(agentSummary) {
    if (!agentSummary?.agent_id) return null;
    const saId = String(agentSummary.agent_id).trim().toLowerCase();
    if (isLegacyCliRecord(saId, agentSummary.cli_driver)) return null;
    const existing = this.agents.get(saId);
    if (existing) return structuredClone(existing);
    const saDir = path.join(this.store.agentsDir, saId);
    const resolvedName = String(agentSummary.name || agentSummary.displayName || saId).trim();
    const rec = createSuperAgentRecord({
      sa_id: saId,
      subdomain: saId,
      name: resolvedName,
      displayName: resolvedName,
      purpose: agentSummary.role || `Synced agent ${saId}`,
      capabilities: Array.isArray(agentSummary.capabilities) ? agentSummary.capabilities : [],
      topics: Array.isArray(agentSummary.topics) ? agentSummary.topics : [],
      soulPath: path.join(saDir, "SOUL.md"),
      status: "active",
      seeded: false,
    });
    rec.legacy_agent = true;
    rec.agent_preset = agentSummary.agent_preset || "coder";
    rec.model_route = agentSummary.model_route || null;
    this.agents.set(saId, rec);
    await this._ensureAgentFiles(rec);
    await this._persist();
    return structuredClone(rec);
  }

  async createAgent(input = {}) {
    const hasExplicitNameField =
      input.name !== undefined || input.displayName !== undefined || input.display_name !== undefined;
    const rawName = String(input.name ?? input.displayName ?? input.display_name ?? "").trim();
    if (hasExplicitNameField && !rawName) {
      throw createHttpError(400, "Super Agent name cannot be empty.", { code: "InvalidAgentName" });
    }
    const rawSaId = String(input.sa_id ?? input.agent_id ?? input.id ?? "").trim().toLowerCase();
    if (!rawName && !rawSaId) {
      throw createHttpError(400, "Super Agent name is required.", { code: "InvalidAgentName" });
    }
    const saId = rawSaId || slugifySuperAgentId(rawName);
    if (!saId || !isValidSuperAgentId(saId)) {
      const msg = !rawSaId && rawName
        ? `Please provide a lowercase subdomain slug sa_id ([a-z0-9-]+) for "${rawName}".`
        : `Invalid sa_id "${rawSaId || saId}". Expected lowercase slug [a-z0-9-]+ (not "owner" or "all").`;
      throw createHttpError(400, msg, { code: "InvalidAgentId" });
    }
    const resolvedName = rawName || saId;
    const existing = this.agents.get(saId);
    if (existing && !existing.legacy_agent) {
      throw createHttpError(409, `Super Agent "${saId}" already exists.`, {
        code: "AgentAlreadyExists",
      });
    }
    const subdomain = String(input.subdomain || saId).trim().toLowerCase();
    if (!isValidSuperAgentId(subdomain)) {
      throw createHttpError(400, `Invalid subdomain "${subdomain}".`, { code: "InvalidAgentId" });
    }
    for (const other of this.agents.values()) {
      if (other.sa_id !== saId && other.subdomain === subdomain) {
        throw createHttpError(409, `Subdomain "${subdomain}" is already bound to "${other.sa_id}".`, {
          code: "AgentAlreadyExists",
        });
      }
    }
    const saDir = path.join(this.store.agentsDir, saId);
    const defaultLead = this.dshKernel?.getRoleSelection?.("lead") || DEFAULT_SUPER_AGENT_LEAD_MODEL;
    const defaultPartner = this.dshKernel?.getRoleSelection?.("partner") || DEFAULT_SUPER_AGENT_PARTNER_MODEL;
    const hasCustomLead = Boolean(input.leadModel || input.lead_model);
    const hasCustomPartner = Boolean(input.partnerModel || input.partner_model);
    const rec = createSuperAgentRecord({
      ...input,
      name: resolvedName,
      displayName: resolvedName,
      leadModel: input.leadModel || input.lead_model || {
        provider: defaultLead.provider,
        fallbackProvider: defaultLead.provider === "deepseek-account" ? "deepseek-official" : "",
        model: defaultLead.model,
        reasoningEffort: defaultLead.reasoningEffort || DEFAULT_SUPER_AGENT_LEAD_MODEL.reasoningEffort,
      },
      partnerModel: input.partnerModel || input.partner_model || {
        provider: defaultPartner.provider,
        fallbackProvider: defaultPartner.provider === "deepseek-account" ? "deepseek-official" : "",
        model: defaultPartner.model,
        reasoningEffort: defaultPartner.reasoningEffort || DEFAULT_SUPER_AGENT_PARTNER_MODEL.reasoningEffort,
      },
      sa_id: saId,
      subdomain,
      soulPath: input.soulPath || input.soul_path || path.join(saDir, "SOUL.md"),
      seeded: false,
    });
    rec.customModels = { lead: hasCustomLead, partner: hasCustomPartner };
    this.agents.set(saId, rec);
    await this._ensureAgentFiles(rec);
    await this.ensureLeadSession(saId).catch(() => null);
    await this._persist();
    this.broadcast({
      type: "super_agent.created",
      sa_id: rec.sa_id,
      name: rec.name,
      displayName: rec.displayName,
      subdomain: rec.subdomain,
      leadSessionId: rec.leadSessionId,
      timestamp: rec.createdAt,
    });
    return structuredClone(rec);
  }

  async updateAgent(saId, patch = {}) {
    const cleanId = String(saId || "").trim().toLowerCase();
    const rec = this.agents.get(cleanId);
    if (!rec) return null;
    if (patch.name !== undefined || patch.displayName !== undefined || patch.display_name !== undefined) {
      const nextName = String(patch.name ?? patch.displayName ?? patch.display_name ?? "").trim();
      if (!nextName) {
        throw createHttpError(400, "Super Agent name cannot be empty.", { code: "InvalidAgentName" });
      }
      rec.name = nextName;
      rec.displayName = nextName;
    }
    if (typeof patch.purpose === "string") rec.purpose = patch.purpose.trim();
    else if (typeof patch.role === "string") rec.purpose = patch.role.trim();
    if (patch.capabilities !== undefined) {
      const caps = Array.isArray(patch.capabilities)
        ? patch.capabilities
        : typeof patch.capabilities === "string"
          ? patch.capabilities.split(",")
          : [];
      rec.capabilities = [...new Set(caps.map((c) => String(c || "").trim()).filter(Boolean))];
    }
    if (patch.topics !== undefined) {
      rec.topics = normalizeTopics(patch.topics);
    }
    if (typeof patch.avatar_archetype === "string" && patch.avatar_archetype.trim()) {
      rec.avatar_archetype = patch.avatar_archetype.trim();
    }
    if (typeof patch.pixel_color === "string" && patch.pixel_color.trim()) {
      rec.pixel_color = patch.pixel_color.trim();
    }
    if (patch.status === "paused" || patch.status === "active") {
      rec.status = patch.status;
    }
    rec.updatedAt = new Date().toISOString();
    await this._ensureAgentFiles(rec);
    await writeFileAtomic(rec.soulPath, buildSuperAgentSoul(rec), { mode: 0o600 }).catch(() => {});
    await this._persist();
    return structuredClone(rec);
  }

  async setAgentStatus(saId, status) {
    return this.updateAgent(saId, { status: status === "paused" ? "paused" : "active" });
  }

  async syncSwitchboardRoles(roles, { changedRoles = ["lead", "partner"] } = {}) {
    if (!roles || typeof roles !== "object") return [];
    const roleSet = new Set(Array.isArray(changedRoles) ? changedRoles : ["lead", "partner"]);
    const updatedIds = [];
    const now = new Date().toISOString();

    for (const sa of this.agents.values()) {
      if (!sa || sa.legacy_agent) continue;
      let changed = false;
      if (roleSet.has("lead") && roles.lead?.provider && roles.lead?.model && !sa.customModels?.lead) {
        const nextLead = {
          provider: String(roles.lead.provider).trim(),
          fallbackProvider: roles.lead.provider === "deepseek-account" ? "deepseek-official" : null,
          model: String(roles.lead.model).trim(),
          reasoningEffort: roles.lead.reasoningEffort || DEFAULT_SUPER_AGENT_LEAD_MODEL.reasoningEffort,
        };
        if (
          sa.leadModel?.provider !== nextLead.provider ||
          sa.leadModel?.model !== nextLead.model ||
          (sa.leadModel?.reasoningEffort || null) !== (nextLead.reasoningEffort || null)
        ) {
          sa.leadModel = nextLead;
          changed = true;
        }
      }
      if (roleSet.has("partner") && roles.partner?.provider && roles.partner?.model && !sa.customModels?.partner) {
        const nextPartner = {
          provider: String(roles.partner.provider).trim(),
          fallbackProvider: roles.partner.provider === "deepseek-account" ? "deepseek-official" : null,
          model: String(roles.partner.model).trim(),
          reasoningEffort: roles.partner.reasoningEffort || DEFAULT_SUPER_AGENT_PARTNER_MODEL.reasoningEffort,
        };
        if (
          sa.partnerModel?.provider !== nextPartner.provider ||
          sa.partnerModel?.model !== nextPartner.model ||
          (sa.partnerModel?.reasoningEffort || null) !== (nextPartner.reasoningEffort || null)
        ) {
          sa.partnerModel = nextPartner;
          changed = true;
        }
      }
      if (changed) {
        sa.updatedAt = now;
        updatedIds.push(sa.sa_id);
      }
    }

    if (updatedIds.length > 0) {
      await this._persist();
      for (const saId of updatedIds) {
        const sa = this.agents.get(saId);
        if (sa) {
          await writeFileAtomic(sa.soulPath, buildSuperAgentSoul(sa), { mode: 0o600 }).catch(() => {});
        }
      }
    }
    return updatedIds;
  }

  async ensureLeadSession(saId) {
    const sa = this.agents.get(String(saId || "").trim().toLowerCase());
    if (!sa) {
      throw createHttpError(404, `Unknown Super Agent "${saId}".`, { code: "UnknownSuperAgent" });
    }
    if (!sa.leadSessionId) {
      sa.leadSessionId = generateSessionId();
      await this._persist();
    }
    if (!this.dshKernel) {
      return {
        wid: sa.leadSessionId,
        session_id: sa.leadSessionId,
        sa_id: sa.sa_id,
        agent_id: sa.sa_id,
        preset: "lead",
        model_route: `${sa.leadModel.provider}/${sa.leadModel.model}`,
      };
    }
    let existing = this.dshKernel.getSession(sa.leadSessionId);
    if (!existing) {
      existing = await this.dshKernel.createSession({
        wid: sa.leadSessionId,
        agentId: sa.sa_id,
        preset: "lead",
        modelRoute: `${sa.leadModel.provider}/${sa.leadModel.model}`,
        title: `Lead (${sa.name || sa.displayName || sa.sa_id})`,
        continuable: true,
      });
    }
    return existing;
  }

  getThreadBinding(threadId) {
    const tid = String(threadId || "").trim();
    if (!tid) return null;
    return this.threadBindings.get(tid) || null;
  }

  async bindThread(threadId, saId) {
    const tid = String(threadId || "").trim();
    const cleanSa = String(saId || "").trim().toLowerCase();
    if (!tid || !cleanSa) return null;
    const prev = this.threadBindings.get(tid);
    if (prev === cleanSa) return cleanSa;
    this.threadBindings.set(tid, cleanSa);
    await this._persist();
    return cleanSa;
  }

  matchDeterministicInbox({
    target = "",
    capability = "",
    capabilities = [],
    topic = "",
    topics = [],
    text = "",
    subject = "",
  } = {}) {
    const activeAgents = Array.from(this.agents.values()).filter((a) => a.status !== "paused" && !a.legacy_agent);
    const haystack = `${subject}\n${text}`;
    const rawTarget = String(target || "").trim();

    if (rawTarget.startsWith("@")) {
      const targetId = rawTarget.slice(1).trim().toLowerCase();
      const found = activeAgents.find((a) => a.sa_id === targetId || a.subdomain === targetId);
      if (found) {
        return { matched: [structuredClone(found)], signals: [`@${found.sa_id}`], reason: `explicit_mention:@${found.sa_id}` };
      }
      return { matched: [], signals: [rawTarget], reason: `unknown_mention:${rawTarget}` };
    }

    const reqCaps = new Set();
    const addCap = (c) => {
      const norm = normalizeCapabilityToken(c);
      if (norm) reqCaps.add(norm);
    };
    if (rawTarget.startsWith("cap:")) addCap(rawTarget);
    if (capability) addCap(capability);
    if (Array.isArray(capabilities)) capabilities.forEach(addCap);
    for (const m of haystack.matchAll(/\bcap:([a-z0-9_.-]+)\b/gi)) {
      addCap(m[1]);
    }

    const reqTopics = new Set();
    const addTopic = (t) => {
      const clean = String(t || "").trim().replace(/^topic:/i, "").toLowerCase();
      if (clean) reqTopics.add(clean);
    };
    if (rawTarget.startsWith("topic:")) addTopic(rawTarget);
    if (topic) addTopic(topic);
    if (Array.isArray(topics)) topics.forEach(addTopic);
    for (const m of haystack.matchAll(/\btopic:([a-z0-9_.*-]+)\b/gi)) {
      addTopic(m[1]);
    }

    // Check explicit @sa_id mention in text/subject when no cap/topic was explicitly targeted
    if (reqCaps.size === 0 && reqTopics.size === 0) {
      if (rawTarget && !rawTarget.includes(":")) {
        const direct = activeAgents.find((a) => a.sa_id === rawTarget.toLowerCase() || a.subdomain === rawTarget.toLowerCase());
        if (direct) {
          return { matched: [structuredClone(direct)], signals: [`@${direct.sa_id}`], reason: `direct_target:${direct.sa_id}` };
        }
      }
      const mentionHits = [];
      for (const a of activeAgents) {
        const re = new RegExp(`(?:^|[^a-z0-9_-])@${escapeRegex(a.sa_id)}(?=$|[^a-z0-9_-])`, "i");
        if (re.test(haystack)) mentionHits.push(a);
      }
      if (mentionHits.length === 1) {
        return {
          matched: [structuredClone(mentionHits[0])],
          signals: [`@${mentionHits[0].sa_id}`],
          reason: `mention:@${mentionHits[0].sa_id}`,
        };
      }
    }

    if (reqCaps.size > 0 || reqTopics.size > 0) {
      const candidates = [];
      const signals = [];
      for (const a of activeAgents) {
        const agentCaps = new Set((a.capabilities || []).map(normalizeCapabilityToken));
        const agentTopics = a.topics || [];
        let capOk = true;
        for (const rc of reqCaps) {
          if (!agentCaps.has(rc)) {
            capOk = false;
            break;
          }
        }
        let topicOk = true;
        for (const rt of reqTopics) {
          if (!agentTopics.some((pat) => matchesTopicPattern(pat, rt))) {
            topicOk = false;
            break;
          }
        }
        if (capOk && topicOk) {
          candidates.push(structuredClone(a));
        }
      }
      for (const rc of reqCaps) signals.push(`cap:${rc}`);
      for (const rt of reqTopics) signals.push(`topic:${rt}`);
      return {
        matched: candidates,
        signals,
        reason: candidates.length === 1 ? `rule_match:[${signals.join(",")}]` : `ambiguous_rule_candidates:${candidates.length}`,
      };
    }

    return { matched: [], signals: [], reason: "no_explicit_rule" };
  }

  async triageAmbiguousInbox({ candidates = null, text = "", subject = "" } = {}) {
    const pool =
      Array.isArray(candidates) && candidates.length > 0
        ? candidates
        : Array.from(this.agents.values()).filter((a) => a.status !== "paused" && !a.legacy_agent);
    const haystack = `${subject}\n${text}`;
    if (INBOX_UNCERTAIN_RE.test(haystack) || pool.length === 0) {
      return {
        uncertain: true,
        winner: null,
        reason: "needs_human_escalation",
        routerLlmCalls: 1,
        triageModel: { provider: "deepseek-account", model: "deepseek-flash", reasoningEffort: "low" },
      };
    }

    const lower = haystack.toLowerCase();
    const scored = [];
    for (const a of pool) {
      let score = 0;
      const hits = [];
      for (const c of a.capabilities || []) {
        const norm = normalizeCapabilityToken(c);
        if (norm && lower.includes(norm)) {
          score += 2;
          hits.push(`cap:${norm}`);
        }
      }
      for (const t of a.topics || []) {
        const stem = String(t || "").replace(/\.\*$/, "").toLowerCase();
        if (stem.length >= 3 && lower.includes(stem)) {
          score += 1.5;
          hits.push(`topic:${t}`);
        }
      }
      const words = `${a.purpose || ""} ${a.name || ""} ${a.displayName || ""} ${a.sa_id}`
        .toLowerCase()
        .split(/[^a-z0-9\u4e00-\u9fff]+/)
        .filter((w) => {
          const isCjk = /[\u4e00-\u9fff]/.test(w);
          return (isCjk ? w.length >= 2 : w.length >= 3) && !["super", "agent", "and", "for", "the"].includes(w);
        });
      for (const w of new Set(words)) {
        if (lower.includes(w)) {
          score += 1;
          if (hits.length < 4) hits.push(w);
        }
      }
      if (score > 0) scored.push({ agent: a, score, hits });
    }
    scored.sort((x, y) => y.score - x.score);
    const top = scored[0] || null;
    const second = scored[1] || null;
    const margin = top && second ? top.score - second.score : top ? top.score : 0;

    if (!top || top.score < 1.5 || (second && margin < 0.8)) {
      return {
        uncertain: true,
        winner: null,
        reason: top && second ? `ambiguous_tie:${top.agent.sa_id}_vs_${second.agent.sa_id}` : "low_confidence_triage",
        routerLlmCalls: 1,
        triageModel: { provider: "deepseek-account", model: "deepseek-flash", reasoningEffort: "low" },
      };
    }

    return {
      uncertain: false,
      winner: structuredClone(top.agent),
      reason: `flash_triage:[${top.hits.join(",")}]`,
      routerLlmCalls: 1,
      triageModel: { provider: "deepseek-account", model: "deepseek-flash", reasoningEffort: "low" },
    };
  }
}

function extractBearer(req) {
  const raw = String(req?.headers?.authorization || "").trim();
  if (!raw) return "";
  const m = raw.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : "";
}

export function isDshRefGraphPath(pathname) {
  return (
    pathname === "/profile" ||
    pathname === "/api/profile" ||
    pathname === "/node/agents" ||
    pathname.startsWith("/node/agents/") ||
    pathname === "/api/node/agents" ||
    pathname.startsWith("/api/node/agents/") ||
    pathname.startsWith("/agents/") ||
    /^\/api\/agents\/[^/]+\/bg(?:\/compact)?$/.test(pathname) ||
    pathname.startsWith("/v1/") ||
    pathname.startsWith("/api/v1/") ||
    pathname === "/auth/flows" ||
    pathname.startsWith("/auth/flows/") ||
    pathname === "/api/auth/flows" ||
    pathname.startsWith("/api/auth/flows/") ||
    pathname === "/workers" ||
    pathname.startsWith("/workers/") ||
    pathname.startsWith("/spills/") ||
    pathname.startsWith("/api/spills/") ||
    pathname === "/sessions/search" ||
    pathname === "/api/sessions/search"
  );
}

async function resolveTargetAgent({ req, parsedUrl, body, supervisor, superAgentRegistry }) {
  if (req?.saScopeExplicit && req.saId) {
    return {
      agentId: req.saId,
      subdomain: req.saSubdomain || { agentId: req.saId, isSubdomain: true },
      explicit: true,
    };
  }
  const hostHeader = String(req.headers["x-forwarded-host"] || req.headers.host || "")
    .split(",")[0]
    .trim();
  const sub = parseSubdomainAgent(hostHeader, process.env.AGENTNET_PUBLIC_DOMAIN || DEFAULT_PUBLIC_DOMAIN);
  const explicitAgent =
    sub?.agentId ||
    parsedUrl.searchParams.get("agent") ||
    parsedUrl.searchParams.get("agent_id") ||
    body?.agent_id ||
    body?.sa_id ||
    body?.to ||
    "";
  const candidate = String(explicitAgent || "").trim();
  if (candidate) {
    return { agentId: candidate, subdomain: sub, explicit: true };
  }
  if (superAgentRegistry) {
    const primary = superAgentRegistry.getPrimarySaId();
    if (primary) {
      return { agentId: primary, subdomain: sub, explicit: false };
    }
  }
  const agents = await supervisor.listAgents();
  const preferred =
    agents.find((a) => a.agent_id === "router") ||
    agents.find((a) => a.agent_id === "coder") ||
    agents[0] ||
    null;
  return {
    agentId: preferred?.agent_id || null,
    subdomain: sub,
    explicit: false,
  };
}

async function authenticateExternalOrInternal({
  req,
  authCtx,
  authGate,
  tenantLedger,
  slugHint = null,
}) {
  const bearer = extractBearer(req);
  if (bearer.startsWith(TOKEN_PREFIXES.TENANT) || bearer.startsWith("moyu_pub_")) {
    const tenantPrincipal = tenantLedger.authenticateToken(bearer, slugHint || undefined);
    return {
      isTenant: true,
      isAdmin: false,
      tenantId: tenantPrincipal.tenantId,
      allowedSlugs: tenantPrincipal.allowedSlugs,
      bearer,
    };
  }
  const principal = await authGate.authenticate(req, { authCtx });
  return {
    isTenant: false,
    isAdmin: Boolean(principal.isAdmin),
    agentId: principal.agentId,
    principal,
    bearer,
  };
}

function sendPulseJsonLimited(res, pulseObj) {
  const payload = JSON.stringify(pulseObj);
  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Inline-Bytes": String(Buffer.byteLength(payload, "utf8")),
  });
  res.end(payload);
}

function normalizeScopedPath(rawPath) {
  let normPath = rawPath.startsWith("/api/") ? rawPath.slice(4) : rawPath;
  let pathSaId = null;
  const agentPrefixMatch = normPath.match(/^\/agents\/([^/]+)(\/.*)?$/);
  if (agentPrefixMatch) {
    const candidateSa = decodeURIComponent(agentPrefixMatch[1]);
    const rest = agentPrefixMatch[2] || "/";
    if (rest !== "/bg" && rest !== "/bg/compact") {
      pathSaId = candidateSa;
      normPath = rest;
    }
  }
  return { normPath, pathSaId };
}

function getWorkerOwnerSaId(wid, { workerPool, dshKernel }) {
  const rec = workerPool?.getWorker?.(wid);
  if (rec) return rec.sa_id || rec.agent_id || "";
  const sess = dshKernel?.getSession?.(wid);
  if (sess) return sess.sa_id || sess.agent_id || "";
  return null;
}

function assertScopedSaMatches(req, ownerSaId, resourceLabel = "resource") {
  if (!req?.saScopeExplicit || !req.saId) return;
  if (ownerSaId && ownerSaId !== req.saId) {
    throw createHttpError(
      403,
      `Forbidden: Super Agent "${req.saId}" cannot access ${resourceLabel} owned by "${ownerSaId}".`,
      { code: "SuperAgentScopeViolation" },
    );
  }
}

async function scrubExternalText({
  text,
  saId,
  store,
  traceScrubber,
  authGate,
  bearer = "",
}) {
  if (typeof text !== "string" || !traceScrubber) {
    return { delivered_text: text, scrubbed: false, redaction_count: 0 };
  }
  const agentDir = store.getAgentDir(saId);
  const manifest = await readJsonIfExists(store.getAgentManifestPath(saId)).catch(() => null);
  const workspaceDir = manifest?.sandbox?.workspace_dir || `${agentDir}/workspace`;
  let agentToken = "";
  try {
    agentToken = (await readFile(store.getAgentTokenPath(saId), "utf8")).trim();
  } catch {}
  const scrubRes = await traceScrubber.scrub({
    text,
    agentId: saId,
    agentDir,
    workspaceDir,
    knownSecrets: [
      authGate.getAdminToken(),
      authGate.getTailnetIngressSecret(),
      agentToken,
      bearer,
    ].filter(Boolean),
  });
  return {
    delivered_text: scrubRes.output,
    scrubbed: scrubRes.scrubbed,
    redaction_count: scrubRes.redaction_count,
  };
}

async function deliverToSuperAgentLead({
  sa,
  threadId,
  text,
  channel = "cli",
  from = "owner",
  payload = {},
  routeMode = "subdomain_direct",
  routerLlmCalls = 0,
  bypassFilter = false,
  ephemeral = false,
  speculativeHint = false,
  superAgentRegistry,
  fastFilter,
  spillStore,
  refGraph,
  threadStore,
  dshKernel,
  routerSessionManager,
  leadPartnerOrchestrator = null,
  store,
  traceScrubber,
  authGate,
  bearer = "",
  broadcast = () => {},
}) {
  const targetSaId = sa.sa_id;
  const msgId = generateMsgId();
  const traceId = payload?.trace_id || generateTraceId();
  const fullStr = String(text ?? "");

  if (fastFilter) {
    const filterRes = fastFilter.evaluate({
      from,
      to: targetSaId,
      source_channel: channel,
      text: fullStr,
      speculative_hint: speculativeHint,
      bypass_filter: bypassFilter,
    });
    if (!filterRes.pass) {
      await store.recordTraceHop({
        msg_id: msgId,
        trace_id: traceId,
        from,
        to: targetSaId,
        resolved_to: targetSaId,
        exchange_mode: "direct",
        route_path: "fast_filter_dropped",
        thread_id: threadId || null,
        kind: "trigger.dropped",
        status: "dropped",
        text_preview: `dropped (${filterRes.reason}): ${fullStr.slice(0, 40)}`,
      });
      return {
        ok: true,
        dropped: true,
        sa_id: targetSaId,
        agent_id: targetSaId,
        route_mode: routeMode,
        routeMode,
        route_path: "fast_filter_dropped",
        router_llm_calls: routerLlmCalls,
        routerLlmCalls,
        reason: filterRes.reason,
        matched_rule: filterRes.matched_rule,
      };
    }
  }

  let spillLocator = payload?.spill_locator || null;
  if (!spillLocator && spillStore && fullStr.length > 50) {
    const saved = await spillStore.saveText(fullStr, {
      kind: "trigger.inbound",
      agent_id: targetSaId,
      sa_id: targetSaId,
      channel,
      thread_id: threadId || null,
    });
    spillLocator = saved.locator;
  }

  const effectiveTid = threadId || generateThreadId();
  const trigger = await refGraph.ingestTrigger({
    triggerInput: {
      thread_id: effectiveTid,
      source_channel: channel,
      sender: from,
      target_address: targetSaId,
      trace_id: traceId,
      parent_msg_id: msgId,
      speculative_hint: speculativeHint,
      spill_locator: spillLocator,
      metadata: payload?.metadata || {},
    },
    text: fullStr,
    recipients: [targetSaId, from === "owner" ? "owner" : from],
  });

  const leadSession = await superAgentRegistry.ensureLeadSession(targetSaId);
  await superAgentRegistry.bindThread(effectiveTid, targetSaId);

  const threadKind =
    channel === "github_pr" || channel === "im" || channel === "a2a" ? channel : "cli";
  await threadStore.ensureThread({
    thread_id: effectiveTid,
    kind: threadKind,
    target_agent_id: targetSaId,
    sa_id: targetSaId,
    lead_session_id: leadSession.wid,
    route_mode: routeMode,
    title: payload?.thread_title || trigger.inline_preview || effectiveTid,
  });
  await threadStore.attachTrigger(effectiveTid, trigger.trigger_id);
  if (routeMode === "thread_fast_path") {
    await threadStore.recordFastPathBypass(effectiveTid, [leadSession.wid]);
  }

  if (dshKernel && !ephemeral) {
    await dshKernel
      .appendEvent(leadSession.wid, {
        surface: "current",
        role: "user",
        kind: "trigger.inbound",
        text: `${trigger.inline_preview}${spillLocator ? ` [${spillLocator}]` : ""}`,
        meta: {
          spill_locator: spillLocator,
          trigger_id: trigger.trigger_id,
          thread_id: effectiveTid,
          route_mode: routeMode,
          router_llm_calls: routerLlmCalls,
        },
        applySpill: false,
      })
      .catch(() => {});
  }

  const t0 = Date.now();
  let leadResult = null;
  let rawOutText = "";
  let casRef = trigger.cas_blob_ref || null;

  if (leadPartnerOrchestrator) {
    leadResult = await leadPartnerOrchestrator.handleLeadTurn({
      sa,
      leadSession,
      threadId: effectiveTid,
      text: fullStr,
      channel,
      from,
      payload,
      trigger,
      routeMode,
      routerLlmCalls,
      ephemeral,
    });
    rawOutText = leadResult?.text || "";
    if (leadResult?.casRef) casRef = leadResult.casRef;
  } else {
    rawOutText =
      typeof payload?.reply_text === "string"
        ? payload.reply_text
        : JSON.stringify({
            ok: true,
            sa_id: targetSaId,
            lead_session_id: leadSession.wid,
            thread_id: effectiveTid,
            route_mode: routeMode,
            model: `${sa.leadModel.provider}/${sa.leadModel.model}`,
            echo: buildInlinePreview(fullStr, 120),
          });
    if (dshKernel && !ephemeral) {
      await dshKernel
        .appendEvent(leadSession.wid, {
          surface: "current",
          role: "assistant",
          kind: "lead.reply",
          text: rawOutText,
          applySpill: true,
        })
        .catch(() => {});
    }
    leadResult = {
      ok: true,
      sa_id: targetSaId,
      lead_session_id: leadSession.wid,
      lead_model: `${sa.leadModel.provider}/${sa.leadModel.model}`,
      text: rawOutText,
    };
  }

  const rsSess = routerSessionManager?.sessions?.get?.(targetSaId);
  const policies = rsSess?.channel_policies || undefined;
  const shaped = shapeChannelEgress(rawOutText, channel, policies, { casRef });
  const scrubbed = await scrubExternalText({
    text: shaped.text,
    saId: targetSaId,
    store,
    traceScrubber,
    authGate,
    bearer,
  });

  const egress = {
    ...shaped,
    delivered_text: scrubbed.delivered_text,
    scrubbed: scrubbed.scrubbed,
    redaction_count: scrubbed.redaction_count,
    emitted_by: "router_session",
    lead_session_id: leadSession.wid,
  };

  const traceRoutePath = routeMode === "thread_fast_path" ? "fast_path" : "slow_path";
  await store.recordTraceHop({
    msg_id: msgId,
    trace_id: traceId,
    from,
    to: targetSaId,
    resolved_to: `${targetSaId}#${leadSession.wid}`,
    exchange_mode: "direct",
    route_path: traceRoutePath,
    route_mode: routeMode,
    router_llm_calls: routerLlmCalls,
    thread_id: effectiveTid,
    trigger_id: trigger.trigger_id,
    worker_id: leadResult?.partner_wid || leadSession.wid,
    channel,
    kind: routeMode === "thread_fast_path" ? "trigger.thread_fast_path" : "trigger.lead_dispatch",
    status: "replied",
    text_preview: trigger.inline_preview,
    latency_ms: Date.now() - t0,
  });

  broadcast({
    type: "lead.trigger.delivered",
    sa_id: targetSaId,
    lead_session_id: leadSession.wid,
    thread_id: effectiveTid,
    route_mode: routeMode,
    router_llm_calls: routerLlmCalls,
    partner_wid: leadResult?.partner_wid || null,
    timestamp: new Date().toISOString(),
  });

  return {
    ok: true,
    dropped: false,
    plane: "external",
    sa_id: targetSaId,
    agent_id: targetSaId,
    thread_id: effectiveTid,
    lead_session_id: leadSession.wid,
    leadSessionId: leadSession.wid,
    delivered_to: "lead",
    bypassed_lead: false,
    route_mode: routeMode,
    routeMode,
    route_path: traceRoutePath,
    router_llm_calls: routerLlmCalls,
    routerLlmCalls,
    emitted_by: "router_session",
    inline_summary: trigger.inline_preview || buildInlinePreview(fullStr, INLINE_PREVIEW_MAX_CHARS),
    spill_locator: trigger.spill_locator || null,
    trigger,
    egress,
    lead_result: leadResult,
  };
}

async function executeInboxPathB({
  body,
  caller,
  superAgentRegistry,
  fastFilter,
  spillStore,
  refGraph,
  threadStore,
  dshKernel,
  routerSessionManager,
  leadPartnerOrchestrator,
  inboxTriage,
  store,
  traceScrubber,
  authGate,
  broadcast,
}) {
  const text = String(body.text ?? body.prompt ?? body.input ?? "");
  const subject = String(body.subject ?? body.title ?? "").trim();
  const threadId = body.thread_id ? String(body.thread_id).trim() : null;
  const channel = String(body.channel || body.source_channel || (caller.isTenant ? "im" : "cli")).trim();
  const from = caller.isTenant ? `tenant:${caller.tenantId}` : String(body.from || body.sender || caller.agentId || "owner");

  if (!text.trim() && !subject) {
    throw createHttpError(400, "Inbox trigger requires non-empty text or subject.", { code: "InvalidInboxItem" });
  }

  const boundSaId = threadId && superAgentRegistry ? superAgentRegistry.getThreadBinding(threadId) : null;
  if (boundSaId) {
    const boundSa = await superAgentRegistry.resolveOrSyncAgent(boundSaId);
    if (boundSa) {
      const resPayload = await deliverToSuperAgentLead({
        sa: boundSa,
        threadId,
        text: text || subject,
        channel,
        from,
        payload: { ...(body.payload && typeof body.payload === "object" ? body.payload : {}), thread_title: subject || undefined },
        routeMode: "thread_fast_path",
        routerLlmCalls: 0,
        bypassFilter: Boolean(body.bypass_filter),
        ephemeral: Boolean(caller.isTenant || body.ephemeral),
        speculativeHint: Boolean(body.speculative_hint),
        superAgentRegistry,
        fastFilter,
        spillStore,
        refGraph,
        threadStore,
        dshKernel,
        routerSessionManager,
        leadPartnerOrchestrator,
        store,
        traceScrubber,
        authGate,
        bearer: caller.bearer,
        broadcast,
      });
      return { statusCode: 200, payload: resPayload };
    }
  }

  const ruleRes = superAgentRegistry.matchDeterministicInbox({
    target: body.to || body.target || body.target_address || "",
    capability: body.capability || "",
    capabilities: body.capabilities || [],
    topic: body.topic || "",
    topics: body.topics || [],
    text,
    subject,
  });

  let selectedSa = null;
  let routeMode = "inbox_rule";
  let routerLlmCalls = 0;
  let routeWhy = ruleRes.reason;

  if (ruleRes.matched.length === 1 && !INBOX_UNCERTAIN_RE.test(`${subject}\n${text}`)) {
    selectedSa = ruleRes.matched[0];
    routeMode = "inbox_rule";
    routerLlmCalls = 0;
  } else {
    const triage = await superAgentRegistry.triageAmbiguousInbox({
      candidates: ruleRes.matched.length > 1 ? ruleRes.matched : null,
      text,
      subject,
    });
    routerLlmCalls = triage.routerLlmCalls;
    routeWhy = triage.reason;
    if (triage.uncertain || !triage.winner) {
      const escalated = await inboxTriage.escalateFromSignal({
        title: subject || buildInlinePreview(text, 60),
        text: text || subject,
        source_channel: channel,
        sender: from,
        why: `Node Router uncertain (${triage.reason}) — requires human review in You queue`,
        thread_id: threadId,
      });
      escalated.route_mode = "needs_human";
      escalated.router_llm_calls = routerLlmCalls;
      await store.upsertInboxItem(escalated);
      return {
        statusCode: 202,
        payload: {
          ok: true,
          status: "needs_human",
          needs_human: true,
          needs_you: true,
          route_mode: "needs_human",
          routeMode: "needs_human",
          router_llm_calls: routerLlmCalls,
          routerLlmCalls,
          reason: triage.reason,
          inbox_item: escalated,
        },
      };
    }
    selectedSa = triage.winner;
    routeMode = "inbox_flash_triage";
  }

  const resPayload = await deliverToSuperAgentLead({
    sa: selectedSa,
    threadId,
    text: text || subject,
    channel,
    from,
    payload: { ...(body.payload && typeof body.payload === "object" ? body.payload : {}), thread_title: subject || undefined },
    routeMode,
    routerLlmCalls,
    bypassFilter: Boolean(body.bypass_filter),
    ephemeral: Boolean(caller.isTenant || body.ephemeral),
    speculativeHint: Boolean(body.speculative_hint),
    superAgentRegistry,
    fastFilter,
    spillStore,
    refGraph,
    threadStore,
    dshKernel,
    routerSessionManager,
    leadPartnerOrchestrator,
    store,
    traceScrubber,
    authGate,
    bearer: caller.bearer,
    broadcast,
  });

  const now = new Date().toISOString();
  const inboxItem = await store.upsertInboxItem({
    item_id: `ibx_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`,
    title: subject || buildInlinePreview(text, 60),
    text: text || subject,
    text_preview: buildInlinePreview(text || subject, 120),
    source_channel: channel,
    sender: from,
    thread_id: resPayload.thread_id,
    status: "sorted",
    target_agent_id: selectedSa.sa_id,
    route_path: routeMode,
    route_mode: routeMode,
    router_llm_calls: routerLlmCalls,
    sorted_by: routeMode === "inbox_rule" ? "Node Router · Rule Match" : "Node Router · Flash Triage",
    why: routeWhy,
    confidence: routeMode === "inbox_rule" ? 1.0 : 0.85,
    sandbox_driver: "sandbox-dir",
    worker_id: resPayload.lead_result?.partner_wid || resPayload.lead_session_id,
    trigger_id: resPayload.trigger?.trigger_id || null,
    execution_status: "replied",
    received_at: now,
    sorted_at: now,
    updated_at: now,
  });

  return {
    statusCode: 200,
    payload: {
      ...resPayload,
      inbox_item: inboxItem,
    },
  };
}

export async function handleDshRefGraphRequest({
  req,
  res,
  pathname,
  method,
  parsedUrl,
  authGate,
  authCtx,
  supervisor,
  superAgentRegistry,
  publishedRegistry,
  tenantLedger,
  traceScrubber,
  store,
  threadStore,
  refGraph,
  workerPool,
  routerSessionManager,
  oauthBridge,
  dshKernel,
  handManager,
  inboxTriage,
  leadPartnerOrchestrator = null,
  bgTruth = null,
  overviewManager = null,
  readBoundedJson,
  sendJson,
  broadcast = () => {},
}) {
  if (!isDshRefGraphPath(pathname)) return false;

  const { normPath, pathSaId } = normalizeScopedPath(pathname);
  if (pathSaId && !req.saScopeExplicit) {
    req.saId = pathSaId;
    req.saScopeExplicit = true;
  }

  // =========================================================================
  // External Delivery Plane & Unaddressed Node Inbox
  // =========================================================================

  if (method === "GET" && normPath === "/profile") {
    const target = await resolveTargetAgent({ req, parsedUrl, body: null, supervisor, superAgentRegistry });
    const allPublished = publishedRegistry.listPublic();
    const publicDomain = process.env.AGENTNET_PUBLIC_DOMAIN || DEFAULT_PUBLIC_DOMAIN;

    if (!target.agentId) {
      sendJson(res, 200, {
        ok: true,
        plane: "external",
        public_domain: publicDomain,
        subdomain: target.subdomain,
        published: allPublished,
      });
      return true;
    }

    let detail = null;
    try {
      detail = await supervisor.inspectAgent(target.agentId);
    } catch (err) {
      if (err?.code !== "AgentNotFound") throw err;
    }
    const sa = superAgentRegistry ? await superAgentRegistry.resolveOrSyncAgent(target.agentId) : null;
    const matchingPub = allPublished.filter((p) => p.agent_id === target.agentId || p.slug === target.agentId);
    if (!detail && !sa && matchingPub.length === 0) {
      throw createHttpError(404, `Public agent profile "${target.agentId}" not found.`, {
        code: "UnknownSuperAgent",
      });
    }

    sendJson(res, 200, {
      ok: true,
      plane: "external",
      public_domain: publicDomain,
      host: `${target.agentId}.${publicDomain}`,
      subdomain_matched: Boolean(target.subdomain?.isSubdomain),
      sa_id: sa?.sa_id || detail?.agent_id || target.agentId,
      agent_id: detail?.agent_id || sa?.sa_id || target.agentId,
      name: sa?.name || sa?.displayName || detail?.name || matchingPub[0]?.title || target.agentId,
      displayName: sa?.name || sa?.displayName || detail?.name || target.agentId,
      purpose: sa?.purpose || detail?.role || "",
      role: detail?.role || sa?.purpose || matchingPub[0]?.description || "",
      preset: detail?.agent_preset || (sa?.seeded === false && sa?.agent_preset) || "lead",
      model_route: detail?.model_route || (sa ? `${sa.leadModel.provider}/${sa.leadModel.model}` : null),
      leadModel: sa?.leadModel || null,
      partnerModel: sa?.partnerModel || null,
      leadSessionId: sa?.leadSessionId || null,
      capabilities: Array.isArray(detail?.capabilities)
        ? detail.capabilities
        : Array.isArray(sa?.capabilities)
          ? sa.capabilities
          : [],
      topics: Array.isArray(detail?.topics) ? detail.topics : Array.isArray(sa?.topics) ? sa.topics : [],
      state: detail?.state || sa?.status || "active",
      published: matchingPub,
    });
    return true;
  }

  if (method === "POST" && normPath === "/v1/inbox") {
    const caller = await authenticateExternalOrInternal({ req, authCtx, authGate, tenantLedger });
    const { body } = await readBoundedJson(req, MAX_CONTROL_FRAME_BYTES, {
      tooLargeCode: "ControlFrameTooLarge",
    });
    const out = await executeInboxPathB({
      body,
      caller,
      superAgentRegistry,
      fastFilter: routerSessionManager?.fastFilter || null,
      spillStore: dshKernel?.spillStore || null,
      refGraph,
      threadStore,
      dshKernel,
      routerSessionManager,
      leadPartnerOrchestrator,
      inboxTriage,
      store,
      traceScrubber,
      authGate,
      broadcast,
    });
    sendJson(res, out.statusCode, out.payload);
    return true;
  }

  if (method === "POST" && normPath === "/v1/triggers") {
    const { body } = await readBoundedJson(req, MAX_CONTROL_FRAME_BYTES, {
      tooLargeCode: "ControlFrameTooLarge",
    });
    const text = String(body.text ?? body.prompt ?? body.input ?? "");
    const threadId = body.thread_id ? String(body.thread_id).trim() : null;
    const rawTo = String(body.to || body.target || "").trim();

    // Explicit MTA cap:* / topic:* / @sa_id when not subdomain-addressed routes via Path B
    const isExplicitMta =
      !req.saScopeExplicit &&
      (rawTo.startsWith("cap:") || rawTo.startsWith("topic:") || rawTo.startsWith("@"));

    if (isExplicitMta && !(threadId && superAgentRegistry.getThreadBinding(threadId))) {
      const caller = await authenticateExternalOrInternal({ req, authCtx, authGate, tenantLedger });
      const out = await executeInboxPathB({
        body,
        caller,
        superAgentRegistry,
        fastFilter: routerSessionManager?.fastFilter || null,
        spillStore: dshKernel?.spillStore || null,
        refGraph,
        threadStore,
        dshKernel,
        routerSessionManager,
        leadPartnerOrchestrator,
        inboxTriage,
        store,
        traceScrubber,
        authGate,
        broadcast,
      });
      sendJson(res, out.payload?.dropped ? 202 : out.statusCode, out.payload);
      return true;
    }

    const boundSaId = threadId && superAgentRegistry ? superAgentRegistry.getThreadBinding(threadId) : null;
    if (boundSaId && req.saScopeExplicit && req.saId !== boundSaId) {
      throw createHttpError(
        403,
        `Forbidden: thread "${threadId}" is bound to Super Agent "${boundSaId}", not "${req.saId}".`,
        { code: "SuperAgentScopeViolation" },
      );
    }

    const target = await resolveTargetAgent({ req, parsedUrl, body, supervisor, superAgentRegistry });
    const resolvedSaId = boundSaId || target.agentId;
    if (!resolvedSaId) {
      throw createHttpError(400, "Missing target Super Agent (Host subdomain or ?agent= / agent_id).", {
        code: "InvalidTargetAgent",
      });
    }

    const matchingEndpoint =
      publishedRegistry.listAdmin().find((ep) => ep.active !== false && ep.agent_id === resolvedSaId) || null;
    const caller = await authenticateExternalOrInternal({
      req,
      authCtx,
      authGate,
      tenantLedger,
      slugHint: matchingEndpoint?.slug || resolvedSaId,
    });

    const sa = await superAgentRegistry.resolveOrSyncAgent(resolvedSaId);
    if (!sa) {
      throw createHttpError(404, `Unknown Super Agent "${resolvedSaId}".`, {
        code: "UnknownSuperAgent",
      });
    }

    const requestId = `trig_${Date.now().toString(36)}_${randomBytes(5).toString("hex")}`;
    let reservation = null;
    if (caller.isTenant) {
      const slug = matchingEndpoint?.slug || sa.sa_id;
      const costCredits = Number(matchingEndpoint?.cost_credits ?? body.cost_credits ?? 0);
      reservation = tenantLedger.reserveInvocation({
        tenantId: caller.tenantId,
        slug,
        costCredits,
        rpmOverride: matchingEndpoint?.rpm_override ?? null,
        requestId,
      });
      if (!reservation.ok) {
        sendJson(
          res,
          reservation.status || 402,
          {
            ok: false,
            code: reservation.code || "TenantRejected",
            error: reservation.error,
            credits_balance: reservation.credits_balance,
            cost_credits: reservation.cost_credits,
          },
          reservation.status === 429 && reservation.retry_after_ms
            ? { "Retry-After": String(Math.max(1, Math.ceil(reservation.retry_after_ms / 1000))) }
            : undefined,
        );
        return true;
      }
    }

    try {
      const channel = String(body.channel || body.source_channel || (caller.isTenant ? "im" : "cli")).trim();
      const from = caller.isTenant ? `tenant:${caller.tenantId}` : String(body.from || caller.agentId || "owner");
      const routeMode = boundSaId ? "thread_fast_path" : "subdomain_direct";
      const payloadObj = {
        ...(body.payload && typeof body.payload === "object" ? body.payload : {}),
        ...(body.base_dir ? { base_dir: body.base_dir } : {}),
        ...(body.baseDir ? { base_dir: body.baseDir } : {}),
        ...(body.verify_cmd ? { verify_cmd: body.verify_cmd } : {}),
        ...(body.verifyCmd ? { verify_cmd: body.verifyCmd } : {}),
        ...(body.max_steps !== undefined ? { max_steps: body.max_steps } : {}),
        ...(body.max_consecutive_tool_errors !== undefined
          ? { max_consecutive_tool_errors: body.max_consecutive_tool_errors }
          : {}),
        ...(Array.isArray(body.write_files) ? { write_files: body.write_files } : {}),
        ...(body.simulate_partner_steps !== undefined
          ? { simulate_partner_steps: body.simulate_partner_steps }
          : {}),
        ...(Array.isArray(body.constraints) ? { constraints: body.constraints } : {}),
        ...(body.force_new_worker !== undefined ? { force_new_worker: Boolean(body.force_new_worker) } : {}),
        ...(body.lead_direct !== undefined ? { lead_direct: Boolean(body.lead_direct) } : {}),
        ...(body.exception_reason ? { exception_reason: String(body.exception_reason) } : {}),
        ...(body.hand_driver ? { hand_driver: String(body.hand_driver) } : {}),
        ...(body.reply_text !== undefined ? { reply_text: body.reply_text } : {}),
        ...(body.timeout_ms !== undefined ? { timeout_ms: Number(body.timeout_ms) } : {}),
      };

      const result = await deliverToSuperAgentLead({
        sa,
        threadId,
        text,
        channel,
        from,
        payload: payloadObj,
        routeMode,
        routerLlmCalls: 0,
        bypassFilter: Boolean(body.bypass_filter),
        ephemeral: Boolean(caller.isTenant || body.ephemeral),
        speculativeHint: Boolean(body.speculative_hint),
        superAgentRegistry,
        fastFilter: routerSessionManager?.fastFilter || null,
        spillStore: dshKernel?.spillStore || null,
        refGraph,
        threadStore,
        dshKernel,
        routerSessionManager,
        leadPartnerOrchestrator,
        store,
        traceScrubber,
        authGate,
        bearer: caller.bearer,
        broadcast,
      });

      if (caller.isTenant && reservation) {
        await tenantLedger.finalizeReservation(reservation, {
          status: result.dropped ? 202 : 200,
          scrubbed: Boolean(result.egress?.scrubbed),
          redactionCount: Number(result.egress?.redaction_count || 0),
        });
      }

      sendJson(res, result.dropped ? 202 : 200, result);
      return true;
    } catch (err) {
      if (caller.isTenant && reservation) {
        await tenantLedger
          .refundReservation(reservation, {
            reason: err?.code || "TriggerExecutionFailed",
            statusCode: err?.statusCode || 500,
          })
          .catch(() => {});
      }
      throw err;
    } finally {
      if (caller.isTenant && reservation) {
        tenantLedger.releaseConcurrency(reservation);
      }
    }
  }

  const threadExtMatch = normPath.match(/^\/v1\/threads\/([^/]+)$/);
  if (method === "GET" && threadExtMatch) {
    const tid = decodeURIComponent(threadExtMatch[1]);
    await authenticateExternalOrInternal({ req, authCtx, authGate, tenantLedger });
    const thread = threadStore.get(tid);
    const boundSa = superAgentRegistry ? superAgentRegistry.getThreadBinding(tid) : null;
    if (!thread) {
      throw createHttpError(404, `Thread "${tid}" not found.`, { code: "ThreadNotFound" });
    }
    const ownerSa = thread.sa_id || boundSa || thread.target_agent_id;
    assertScopedSaMatches(req, ownerSa, `thread "${tid}"`);

    const sa = ownerSa && superAgentRegistry ? await superAgentRegistry.resolveOrSyncAgent(ownerSa) : null;
    const leadSessionId = thread.lead_session_id || sa?.leadSessionId || null;
    const linkedWorkers = workerPool.listWorkers({ threadId: tid }).map((w) => ({
      wid: w.wid || w.worker_id,
      sa_id: w.sa_id || w.agent_id,
      preset: w.preset || "partner",
      status: w.status,
      turn_count: Number(w.turn_count || 0),
      activation_count: Number(w.activation_count || 1),
    }));
    const adj = refGraph ? refGraph.getAdjacency(tid, { maxHops: 1 }) : { neighbors: [], edges: [] };
    sendJson(res, 200, {
      ok: true,
      plane: "external",
      sa_id: ownerSa || null,
      lead_session_id: leadSessionId,
      leadSessionId,
      fast_path_destination: "lead",
      thread: {
        thread_id: thread.thread_id,
        title: thread.title || tid,
        kind: thread.kind,
        sa_id: ownerSa || null,
        target_agent_id: thread.target_agent_id,
        lead_session_id: leadSessionId,
        partner_wid: thread.partner_wid || null,
        status: thread.status,
        fast_path_count: Number(thread.fast_path_count || 0),
        trigger_count: Array.isArray(thread.triggers) ? thread.triggers.length : 0,
      },
      workers: linkedWorkers,
      ref_count: adj.neighbors.length,
    });
    return true;
  }

  // =========================================================================
  // Internal Core Plane (Owner / Admin / Scoped Agent; an_pub_* rejected)
  // =========================================================================
  const principal = await authGate.authenticate(req, { authCtx });

  // --- Node Super Agent Discovery & Registration API ---
  if (normPath === "/node/agents" && method === "GET") {
    const rawAgents = superAgentRegistry.listAgents();
    const allWorkers = workerPool.listWorkers();
    const agents = await Promise.all(
      rawAgents.map(async (sa) => {
        const bgSummary = bgTruth ? await bgTruth.getSummary(sa.sa_id).catch(() => null) : null;
        const activeWorkers = allWorkers.filter(
          (w) => (w.sa_id || w.agent_id) === sa.sa_id && (w.status === "running" || w.status === "starting" || w.status === "idle"),
        ).length;
        const resolvedName = sa.name || sa.displayName || sa.sa_id;
        return {
          ...sa,
          name: resolvedName,
          displayName: resolvedName,
          activeWorkers,
          ...(bgSummary ? { bg: bgSummary } : {}),
        };
      }),
    );
    sendJson(res, 200, {
      ok: true,
      primary_sa_id: superAgentRegistry.getPrimarySaId(),
      agents,
      count: agents.length,
    });
    return true;
  }

  if (normPath === "/node/agents" && method === "POST") {
    authGate.requireAdmin(principal);
    const { body } = await readBoundedJson(req, MAX_ADMIN_BODY_BYTES);
    const created = await superAgentRegistry.createAgent(body);
    if (body.avatar_archetype && overviewManager) {
      await overviewManager.setProfile(created.sa_id, { avatar_archetype: body.avatar_archetype }).catch(() => null);
    }
    const bgSummary = bgTruth ? await bgTruth.getSummary(created.sa_id).catch(() => null) : null;
    const resolvedName = created.name || created.displayName || created.sa_id;
    sendJson(res, 201, {
      ok: true,
      agent: {
        ...created,
        name: resolvedName,
        displayName: resolvedName,
        ...(bgSummary ? { bg: bgSummary } : {}),
      },
    });
    return true;
  }

  const nodeAgentMatch = normPath.match(/^\/node\/agents\/([^/]+)$/);
  if (nodeAgentMatch && method === "GET") {
    const saId = decodeURIComponent(nodeAgentMatch[1]);
    const sa = superAgentRegistry.getAgent(saId);
    if (!sa) {
      throw createHttpError(404, `Unknown Super Agent "${saId}".`, { code: "UnknownSuperAgent" });
    }
    const resolvedName = sa.name || sa.displayName || sa.sa_id;
    const leadSession = await superAgentRegistry.ensureLeadSession(sa.sa_id).catch(() => null);
    const workers = workerPool.listWorkers({ agentId: sa.sa_id });
    const bg = bgTruth ? await bgTruth.inspectBg(sa.sa_id).catch(() => null) : null;
    sendJson(res, 200, {
      ok: true,
      agent: {
        ...sa,
        name: resolvedName,
        displayName: resolvedName,
      },
      lead_session: leadSession,
      workers,
      ...(bg ? { bg } : {}),
    });
    return true;
  }

  // --- Background Truth Engine Routes (Phase 3) ---
  const bgMatch = pathname.match(/^\/(?:api\/)?agents\/([^/]+)\/bg(?:\/(compact))?$/);
  if (bgMatch) {
    const saId = decodeURIComponent(bgMatch[1]);
    const isCompact = bgMatch[2] === "compact";
    assertScopedSaMatches(req, saId, `bg truth for "${saId}"`);
    const sa = await superAgentRegistry.resolveOrSyncAgent(saId);
    if (!sa) {
      throw createHttpError(404, `Unknown Super Agent "${saId}".`, { code: "UnknownSuperAgent" });
    }
    if (!bgTruth) {
      throw createHttpError(501, "BackgroundTruthEngine not yet active.", { code: "NotImplemented" });
    }
    if (!isCompact && method === "GET") {
      const inspect = await bgTruth.inspectBg(sa.sa_id);
      sendJson(res, 200, inspect);
      return true;
    }
    if (isCompact && method === "POST") {
      authGate.requireAdmin(principal);
      const { body } = await readBoundedJson(req, MAX_ADMIN_BODY_BYTES);
      const resCompact = await bgTruth.compactBg(sa.sa_id, {
        force: Boolean(body.force),
        eoqThresholdTokens: body.eoq_threshold_tokens ?? body.eoqThresholdTokens ?? null,
      });
      sendJson(res, 200, resCompact);
      return true;
    }
  }

  if (method === "GET" && normPath === "/auth/flows") {
    const flows = await oauthBridge.listFlows();
    sendJson(res, 200, flows);
    return true;
  }

  const authFlowMatch = normPath.match(/^\/auth\/flows\/([^/]+)$/);
  if (authFlowMatch) {
    const providerId = decodeURIComponent(authFlowMatch[1]);
    if (method === "GET") {
      const flow = await oauthBridge.getFlow(providerId);
      if (!flow) {
        throw createHttpError(404, `Unknown auth provider "${providerId}".`, { code: "NotFound" });
      }
      sendJson(res, 200, { ok: true, flow });
      return true;
    }
    if (method === "POST") {
      authGate.requireAdmin(principal);
      const { body } = await readBoundedJson(req, MAX_ADMIN_BODY_BYTES);
      const out = await oauthBridge.handleFlowAction(providerId, body);
      sendJson(res, 200, out);
      return true;
    }
  }

  if (normPath === "/workers" && method === "GET") {
    const requestedAgentId = parsedUrl.searchParams.get("agent_id") || parsedUrl.searchParams.get("agent") || null;
    if (req.saScopeExplicit && requestedAgentId && requestedAgentId !== req.saId) {
      throw createHttpError(
        403,
        `Forbidden: Super Agent "${req.saId}" cannot query workers for "${requestedAgentId}".`,
        { code: "SuperAgentScopeViolation" },
      );
    }
    const agentId = req.saScopeExplicit ? req.saId : requestedAgentId;
    const preset = parsedUrl.searchParams.get("preset") || null;
    const status = parsedUrl.searchParams.get("status") || null;
    const workers = workerPool.listWorkers({ agentId, status }).filter((w) => !preset || w.preset === preset);
    const pulses = await Promise.all(
      workers.slice(0, 50).map((w) => workerPool.getWorkerPulse(w.wid || w.worker_id).catch(() => null)),
    );
    sendJson(res, 200, {
      ok: true,
      workers,
      pulses: pulses.filter(Boolean),
      count: workers.length,
    });
    return true;
  }

  if (normPath === "/workers" && method === "POST") {
    authGate.requireAdmin(principal);
    const { body } = await readBoundedJson(req, MAX_ADMIN_BODY_BYTES);
    const requestedOwner = body.sa_id || body.agent_id || body.agentId || "";
    if (req.saScopeExplicit && requestedOwner && requestedOwner !== req.saId) {
      throw createHttpError(
        403,
        `Forbidden: Super Agent "${req.saId}" cannot spawn worker for "${requestedOwner}".`,
        { code: "SuperAgentScopeViolation" },
      );
    }
    const forkHandFrom = body.forkHandFrom || body.fork_hand_from || null;
    if (req.saScopeExplicit && forkHandFrom) {
      const forkOwner = getWorkerOwnerSaId(forkHandFrom, { workerPool, dshKernel });
      assertScopedSaMatches(req, forkOwner, `source hand "${forkHandFrom}"`);
    }
    const spawned = await workerPool.spawnWhiteBoxWorker({
      agentId: (req.saScopeExplicit ? req.saId : requestedOwner) || body.preset || "coder",
      preset: body.preset || "coder",
      modelRoute: body.model_route || body.modelRoute || null,
      prompt: body.prompt || body.text || "",
      intent: body.intent || body.title || body.prompt || "",
      threadId: body.thread_id || body.threadId || null,
      parentSessionId: body.parent_session_id || body.parentSessionId || null,
      references: Array.isArray(body.references) ? body.references : [],
      forkHandFrom,
      baseDir: body.base_dir || body.baseDir || null,
      handDriver: body.hand_driver || body.handDriver || null,
      runTurn: body.run_turn !== false,
    });
    sendJson(res, 201, spawned);
    return true;
  }

  const spillMatch = normPath.match(/^\/spills\/(.+)$/);
  if (method === "GET" && spillMatch) {
    const decoded = decodeURIComponent(spillMatch[1]);
    const rawSeg = decoded.startsWith("local/") ? `spill://${decoded}` : decoded;
    const offset = Number(parsedUrl.searchParams.get("offset") || 0);
    const limit = Number(parsedUrl.searchParams.get("limit") || 65_536);
    const out = await dshKernel.spillStore.readSpill(rawSeg, { offset, limit });
    sendJson(res, 200, out);
    return true;
  }

  if ((method === "POST" || method === "GET") && normPath === "/sessions/search") {
    const body =
      method === "POST"
        ? (await readBoundedJson(req, MAX_ADMIN_BODY_BYTES)).body
        : {
            query: parsedUrl.searchParams.get("q") || parsedUrl.searchParams.get("query") || "",
            agent_id: parsedUrl.searchParams.get("agent_id") || parsedUrl.searchParams.get("agent") || "",
            wid: parsedUrl.searchParams.get("wid") || "",
            preset: parsedUrl.searchParams.get("preset") || "",
            surface: parsedUrl.searchParams.get("surface") || "",
            limit: Number(parsedUrl.searchParams.get("limit") || 20),
            cursor: Number(parsedUrl.searchParams.get("cursor") || 0),
            include_refgraph: parsedUrl.searchParams.get("include_refgraph") !== "false",
          };
    if (req.saScopeExplicit) {
      if (body.agent_id && body.agent_id !== req.saId) {
        throw createHttpError(
          403,
          `Forbidden: Super Agent "${req.saId}" cannot search sessions for "${body.agent_id}".`,
          { code: "SuperAgentScopeViolation" },
        );
      }
      if (body.wid) {
        const widOwner = getWorkerOwnerSaId(body.wid, { workerPool, dshKernel });
        assertScopedSaMatches(req, widOwner, `session "${body.wid}"`);
      }
    }
    const effectiveAgentId = req.saScopeExplicit ? req.saId : body.agent_id || null;
    const searchRes = dshKernel.search({
      query: body.query || "",
      wid: body.wid || null,
      agentId: effectiveAgentId,
      preset: body.preset || null,
      surface: body.surface || null,
      limit: body.limit || 20,
      cursor: body.cursor || 0,
    });
    const adjacency = {};
    if (refGraph && body.include_refgraph !== false) {
      for (const item of searchRes.items) {
        if (!adjacency[item.wid]) {
          const adj = refGraph.getAdjacency(item.wid, { maxHops: 2 });
          if (req.saScopeExplicit) {
            adj.neighbors = adj.neighbors.filter((n) => !n.agent_id || n.agent_id === req.saId);
          }
          adjacency[item.wid] = adj;
        }
      }
    }
    sendJson(res, 200, {
      ...searchRes,
      refgraph_adjacency: adjacency,
    });
    return true;
  }

  const workerPulseMatch = normPath.match(/^\/workers\/([^/]+)$/);
  if (method === "GET" && workerPulseMatch) {
    const wid = decodeURIComponent(workerPulseMatch[1]);
    const ownerSa = getWorkerOwnerSaId(wid, { workerPool, dshKernel });
    if (ownerSa === null) {
      throw createHttpError(404, `Worker "${wid}" not found.`, { code: "WorkerNotFound" });
    }
    assertScopedSaMatches(req, ownerSa, `worker "${wid}"`);
    const pulse = await workerPool.getWorkerPulse(wid);
    sendPulseJsonLimited(res, pulse);
    return true;
  }

  const workerSubMatch = normPath.match(/^\/workers\/([^/]+)\/(context|steer|switch-model|hand)(?:\/(changes|fork|publish|discard))?$/);
  if (workerSubMatch) {
    const wid = decodeURIComponent(workerSubMatch[1]);
    const section = workerSubMatch[2];
    const handAction = workerSubMatch[3] || "";

    const ownerSa = getWorkerOwnerSaId(wid, { workerPool, dshKernel });
    if (ownerSa === null && section !== "hand") {
      throw createHttpError(404, `Worker "${wid}" not found.`, { code: "WorkerNotFound" });
    }
    assertScopedSaMatches(req, ownerSa, `worker "${wid}"`);

    if (section === "context" && method === "GET") {
      const includeShadowed =
        parsedUrl.searchParams.get("include_shadowed") === "1" ||
        parsedUrl.searchParams.get("include_shadowed") === "true";
      const includeLogOnly =
        parsedUrl.searchParams.get("include_log_only") === "1" ||
        parsedUrl.searchParams.get("include_log_only") === "true";
      const offset = Number(parsedUrl.searchParams.get("offset") || 0);
      const limit = Number(parsedUrl.searchParams.get("limit") || 50);

      const snapshot = dshKernel.readSurface(wid, {
        includeShadowed,
        includeLogOnly,
        offset,
        limit,
      });
      const hand = handManager.getHand(wid);
      if (hand) assertScopedSaMatches(req, hand.agent_id, `hand "${wid}"`);
      const changes = hand ? await handManager.listChanges(wid).catch(() => null) : null;
      const adj = refGraph ? refGraph.getAdjacency(wid, { maxHops: 1 }) : { neighbors: [], edges: [] };
      sendJson(res, 200, {
        ...snapshot,
        hand: hand
          ? {
              driver: hand.driver,
              branch: hand.branch,
              workspace_path: hand.workspace_path,
              changes_count: Number(changes?.count ?? changes?.change_count ?? 0),
              credential_scrubbed: true,
            }
          : null,
        refgraph_links: adj.neighbors,
      });
      return true;
    }

    if (section === "steer" && method === "POST") {
      authGate.requireAdmin(principal);
      const { body } = await readBoundedJson(req, MAX_ADMIN_BODY_BYTES);
      const out = await workerPool.steerWorker(wid, {
        text: body.text || body.message || "",
        mode: body.mode || "steer",
      });
      sendJson(res, 200, out);
      return true;
    }

    if (section === "switch-model" && method === "POST") {
      authGate.requireAdmin(principal);
      const { body } = await readBoundedJson(req, MAX_ADMIN_BODY_BYTES);
      const out = await workerPool.switchWorkerModel(wid, {
        modelRoute: body.model_route || body.modelRoute || null,
        provider: body.provider || null,
        model: body.model || null,
      });
      sendJson(res, 200, out);
      return true;
    }

    if (section === "hand") {
      const hand = handManager.getHand(wid);
      if (hand) assertScopedSaMatches(req, hand.agent_id, `hand "${wid}"`);

      if (handAction === "changes" && method === "GET") {
        const diffPath = parsedUrl.searchParams.get("path") || null;
        const out = await handManager.listChanges(wid, { diffPath });
        sendJson(res, 200, out);
        return true;
      }

      if (handAction === "fork" && method === "POST") {
        authGate.requireAdmin(principal);
        const { body } = await readBoundedJson(req, MAX_ADMIN_BODY_BYTES);
        if (body.spawn_worker !== false && !body.target_wid) {
          const parentSess = dshKernel.getSession(wid);
          const spawned = await workerPool.spawnWhiteBoxWorker({
            agentId: req.saScopeExplicit ? req.saId : body.agent_id || parentSess?.agent_id || "coder",
            preset: body.preset || parentSess?.preset || "coder",
            modelRoute: body.model_route || parentSess?.model_route || null,
            prompt: body.prompt || "",
            intent: body.intent || `Forked from ${wid}`,
            parentSessionId: wid,
            references: Array.isArray(body.references) ? body.references : [wid],
            forkHandFrom: wid,
            runTurn: Boolean(body.prompt),
          });
          sendJson(res, 201, {
            ok: true,
            source_wid: wid,
            forked_wid: spawned.wid,
            worker: spawned.worker,
            pulse: spawned.pulse,
          });
          return true;
        }
        const targetWid = String(body.target_wid || "").trim();
        const forked = await handManager.forkHand(wid, targetWid, {
          branch: body.branch || null,
          agentId: req.saScopeExplicit ? req.saId : body.agent_id || "",
        });
        sendJson(res, 201, { ok: true, source_wid: wid, forked_wid: forked.wid, hand: forked });
        return true;
      }

      if (handAction === "publish" && method === "POST") {
        authGate.requireAdmin(principal);
        const { body } = await readBoundedJson(req, MAX_ADMIN_BODY_BYTES);
        const out = await handManager.publishHand(wid, { message: body.message || "" });
        sendJson(res, 200, out);
        return true;
      }

      if (handAction === "discard" && method === "POST") {
        authGate.requireAdmin(principal);
        const out = await handManager.discardHand(wid);
        const rec = workerPool.workers.get(wid);
        if (rec) {
          rec.status = "discarded";
          rec.updated_at = new Date().toISOString();
          await workerPool._persist();
        }
        if (dshKernel?.getSession(wid)) {
          await dshKernel.updateStatus(wid, "discarded");
        }
        sendJson(res, 200, out);
        return true;
      }
    }
  }

  return false;
}
