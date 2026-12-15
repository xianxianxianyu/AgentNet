import path from "node:path";
import {
  ACTIVITY_STATES,
  AVATAR_ARCHETYPES,
  CANONICAL_TOOL_SLOTS,
  defaultArchetypeForAgent,
  generateApprovalId,
} from "../../../protocol/src/index.mjs";
import { createHttpError, isValidAgentId, readJsonIfExists, writeJsonAtomic } from "../router/router-store.mjs";

const VALID_TOOL_IDS = new Set(CANONICAL_TOOL_SLOTS.map((t) => t.id));

function makeInitialToolsState() {
  const counts = {};
  const states = {};
  for (const slot of CANONICAL_TOOL_SLOTS) {
    counts[slot.id] = 0;
    states[slot.id] = "IDLE";
  }
  return { actions_today: 0, counts, states };
}

function makeDefaultRecord(agentId, archetype = null) {
  const chosenArchetype = AVATAR_ARCHETYPES.includes(archetype)
    ? archetype
    : defaultArchetypeForAgent(agentId);
  return {
    agent_id: agentId,
    avatar_archetype: chosenArchetype,
    activity_state: "IDLE",
    paused: false,
    _resume_state: "IDLE",
    current_task: {
      title: "Choosing the next task",
      subtitle: "Listening for triggers across subscribed Threads",
      step_index: 0,
      step_total: 4,
      queued_steps: 0,
      elapsed_sec: 0,
      progress_ratio: 0,
      tokens_used: 0,
      started_at: null,
    },
    tools: makeInitialToolsState(),
    pending_approval: null,
    updated_at: new Date().toISOString(),
  };
}

export class AgentOverviewManager {
  constructor({ store, supervisor = null, broadcast = null } = {}) {
    this.store = store;
    this.supervisor = supervisor;
    this.broadcast = typeof broadcast === "function" ? broadcast : () => {};
    this.overviewPath = path.join(store.routerDir, "agent-overview.json");
    this.records = new Map();
  }

  async init() {
    const saved = await readJsonIfExists(this.overviewPath);
    this.records.clear();
    if (saved && Array.isArray(saved.records)) {
      for (const rec of saved.records) {
        if (rec && rec.agent_id) {
          this.records.set(rec.agent_id, rec);
        }
      }
    }
  }

  async _persist() {
    await writeJsonAtomic(
      this.overviewPath,
      { v: 1, records: Array.from(this.records.values()) },
      { mode: 0o600 },
    );
  }

  _ensureRecord(agentId, preferredArchetype = null) {
    const id = String(agentId || "").trim();
    if (!id) throw createHttpError(400, "Invalid agent_id.", { code: "InvalidAgentId" });
    if (!this.records.has(id)) {
      this.records.set(id, makeDefaultRecord(id, preferredArchetype));
    } else if (preferredArchetype && AVATAR_ARCHETYPES.includes(preferredArchetype)) {
      this.records.get(id).avatar_archetype = preferredArchetype;
    }
    return this.records.get(id);
  }

  getOverview(agentId, manifest = null) {
    const id = String(agentId || "").trim();
    const rec = this._ensureRecord(id, manifest?.avatar_archetype || null);
    const nowMs = Date.now();
    const startedMs = rec.current_task?.started_at ? Date.parse(rec.current_task.started_at) : NaN;
    const elapsedSec =
      rec.activity_state === "WORKING" && Number.isFinite(startedMs)
        ? Math.max(Number(rec.current_task.elapsed_sec || 0), Math.round((nowMs - startedMs) / 1000))
        : Number(rec.current_task?.elapsed_sec || 0);

    const tools = CANONICAL_TOOL_SLOTS.map((slot) => ({
      ...slot,
      uses_today: Number(rec.tools?.counts?.[slot.id] || 0),
      state: rec.paused
        ? "PAUSED"
        : rec.pending_approval?.tool === slot.id
        ? "WAITING"
        : rec.tools?.states?.[slot.id] || "IDLE",
    }));

    return {
      agent_id: id,
      avatar_archetype: rec.avatar_archetype || defaultArchetypeForAgent(id),
      activity_state: rec.activity_state || "IDLE",
      paused: Boolean(rec.paused),
      current_task: {
        ...rec.current_task,
        elapsed_sec: elapsedSec,
      },
      tools_telemetry: {
        actions_today: Number(rec.tools?.actions_today || 0),
        tools,
      },
      pending_approval: rec.pending_approval ? { ...rec.pending_approval } : null,
      updated_at: rec.updated_at,
    };
  }

  async setProfile(agentId, { avatar_archetype } = {}) {
    if (!isValidAgentId(agentId)) {
      throw createHttpError(400, `Invalid agent_id "${agentId}".`, { code: "InvalidAgentId" });
    }
    const rec = this._ensureRecord(agentId);
    if (avatar_archetype !== undefined) {
      const clean = String(avatar_archetype).trim();
      if (!AVATAR_ARCHETYPES.includes(clean)) {
        throw createHttpError(
          400,
          `Invalid avatar_archetype "${clean}". Expected one of: ${AVATAR_ARCHETYPES.join(", ")}.`,
          { code: "InvalidAvatarArchetype" },
        );
      }
      rec.avatar_archetype = clean;
    }
    rec.updated_at = new Date().toISOString();
    await this._persist();
    const overview = this.getOverview(agentId);
    this.broadcast({
      type: "agent.overview.updated",
      agent_id: agentId,
      overview,
      timestamp: rec.updated_at,
    });
    return overview;
  }

  async recordToolActivity(
    agentId,
    {
      tool = "terminal",
      active = true,
      title = null,
      subtitle = null,
      step_index = null,
      step_total = null,
      queued_steps = null,
      tokens_delta = 0,
      tokens_used = null,
      increment = true,
      activity_state = null,
    } = {},
  ) {
    if (!agentId) return null;
    const rec = this._ensureRecord(agentId);
    const toolId = VALID_TOOL_IDS.has(String(tool).trim()) ? String(tool).trim() : "terminal";

    if (increment) {
      rec.tools.actions_today = Number(rec.tools.actions_today || 0) + 1;
      rec.tools.counts[toolId] = Number(rec.tools.counts[toolId] || 0) + 1;
    }

    if (!rec.paused && rec.activity_state !== "NEEDS_APPROVAL") {
      for (const slot of CANONICAL_TOOL_SLOTS) {
        rec.tools.states[slot.id] = "IDLE";
      }
      if (active) {
        rec.tools.states[toolId] = "IN_USE";
      }
      if (activity_state && ACTIVITY_STATES.includes(activity_state)) {
        rec.activity_state = activity_state;
      } else {
        rec.activity_state = active ? "WORKING" : "IDLE";
      }
      rec._resume_state = rec.activity_state;
    }

    const ct = rec.current_task;
    if (title !== null) ct.title = String(title);
    else if (active && ct.title === "Choosing the next task") {
      const slotMeta = CANONICAL_TOOL_SLOTS.find((s) => s.id === toolId);
      ct.title = `Executing via ${slotMeta?.label || toolId}`;
    }
    if (subtitle !== null) ct.subtitle = String(subtitle);
    if (step_total !== null && Number.isFinite(Number(step_total))) {
      ct.step_total = Math.max(1, Number(step_total));
    }
    if (step_index !== null && Number.isFinite(Number(step_index))) {
      ct.step_index = Math.max(0, Number(step_index));
    } else if (active) {
      ct.step_index = Math.min(ct.step_total, Number(ct.step_index || 0) + 1);
    }
    if (queued_steps !== null && Number.isFinite(Number(queued_steps))) {
      ct.queued_steps = Math.max(0, Number(queued_steps));
    }
    if (tokens_used !== null && Number.isFinite(Number(tokens_used))) {
      ct.tokens_used = Math.max(0, Number(tokens_used));
    } else if (Number.isFinite(Number(tokens_delta)) && Number(tokens_delta) > 0) {
      ct.tokens_used = Number(ct.tokens_used || 0) + Number(tokens_delta);
    }
    ct.progress_ratio =
      ct.step_total > 0 ? Math.min(1, Math.max(0, Number((ct.step_index / ct.step_total).toFixed(3)))) : 0;
    if (active && !ct.started_at) ct.started_at = new Date().toISOString();
    if (!active && rec.activity_state === "IDLE") {
      ct.started_at = null;
      if (title === null) ct.title = "Choosing the next task";
    }

    rec.updated_at = new Date().toISOString();
    await this._persist();

    const overview = this.getOverview(agentId);
    this.broadcast({
      type: "agent.tool_activity",
      agent_id: agentId,
      tool: toolId,
      active: Boolean(active),
      overview,
      timestamp: rec.updated_at,
    });
    return overview;
  }

  async completeTask(agentId, { title = "Choosing the next task", subtitle = "Waiting for next Trigger", queued_steps = 0, tokens_delta = 180 } = {}) {
    return this.recordToolActivity(agentId, {
      tool: "terminal",
      active: false,
      increment: false,
      title,
      subtitle,
      step_index: 0,
      queued_steps,
      tokens_delta,
      activity_state: "IDLE",
    });
  }

  async setPaused(agentId, paused) {
    if (!isValidAgentId(agentId)) {
      throw createHttpError(400, `Invalid agent_id "${agentId}".`, { code: "InvalidAgentId" });
    }
    const rec = this._ensureRecord(agentId);
    const nextPaused = Boolean(paused);
    rec.paused = nextPaused;
    if (nextPaused) {
      if (rec.activity_state !== "PAUSED") {
        rec._resume_state = rec.activity_state;
      }
      rec.activity_state = "PAUSED";
      for (const slot of CANONICAL_TOOL_SLOTS) {
        rec.tools.states[slot.id] = "PAUSED";
      }
    } else {
      rec.activity_state = rec.pending_approval ? "NEEDS_APPROVAL" : rec._resume_state || "IDLE";
      for (const slot of CANONICAL_TOOL_SLOTS) {
        if (rec.tools.states[slot.id] === "PAUSED") {
          rec.tools.states[slot.id] =
            rec.pending_approval?.tool === slot.id ? "WAITING" : "IDLE";
        }
      }
    }
    rec.updated_at = new Date().toISOString();
    await this._persist();
    const overview = this.getOverview(agentId);
    this.broadcast({
      type: nextPaused ? "agent.paused" : "agent.resumed",
      agent_id: agentId,
      paused: nextPaused,
      overview,
      timestamp: rec.updated_at,
    });
    return overview;
  }

  async createApproval(agentId, { tool = "layerfs", summary, detail = "", meta_line = "" } = {}) {
    if (!isValidAgentId(agentId)) {
      throw createHttpError(400, `Invalid agent_id "${agentId}".`, { code: "InvalidAgentId" });
    }
    const cleanSummary = String(summary || "").trim();
    if (!cleanSummary) {
      throw createHttpError(400, "Approval summary is required.", { code: "InvalidApproval" });
    }
    const rec = this._ensureRecord(agentId);
    const toolId = VALID_TOOL_IDS.has(String(tool).trim()) ? String(tool).trim() : "layerfs";
    const now = new Date().toISOString();
    const approval = {
      approval_id: generateApprovalId(),
      tool: toolId,
      summary: cleanSummary,
      detail: String(detail || ""),
      meta_line: String(meta_line || `${toolId.toUpperCase()} GATE · REQUIRES HUMAN REVIEW`),
      created_at: now,
    };
    rec.pending_approval = approval;
    rec.activity_state = "NEEDS_APPROVAL";
    rec._resume_state = "WORKING";
    for (const slot of CANONICAL_TOOL_SLOTS) {
      if (rec.tools.states[slot.id] === "IN_USE") rec.tools.states[slot.id] = "IDLE";
    }
    rec.tools.states[toolId] = "WAITING";
    rec.updated_at = now;
    await this._persist();

    const overview = this.getOverview(agentId);
    this.broadcast({
      type: "agent.approval_needed",
      agent_id: agentId,
      approval,
      overview,
      timestamp: now,
    });
    return { approval, overview };
  }

  async resolveApproval(agentId, approvalId, { decision = "approve" } = {}) {
    if (!isValidAgentId(agentId)) {
      throw createHttpError(400, `Invalid agent_id "${agentId}".`, { code: "InvalidAgentId" });
    }
    const rec = this._ensureRecord(agentId);
    if (!rec.pending_approval || rec.pending_approval.approval_id !== String(approvalId || "").trim()) {
      throw createHttpError(404, `Pending approval "${approvalId}" not found for "${agentId}".`, {
        code: "ApprovalNotFound",
      });
    }
    const normalizedDecision = String(decision || "approve").trim().toLowerCase() === "decline" ? "decline" : "approve";
    const resolved = { ...rec.pending_approval, decision: normalizedDecision, resolved_at: new Date().toISOString() };
    rec.pending_approval = null;

    if (normalizedDecision === "approve") {
      rec.tools.actions_today = Number(rec.tools.actions_today || 0) + 1;
      rec.tools.counts[resolved.tool] = Number(rec.tools.counts[resolved.tool] || 0) + 1;
      rec.tools.states[resolved.tool] = rec.paused ? "PAUSED" : "IN_USE";
      rec.activity_state = rec.paused ? "PAUSED" : "WORKING";
      rec.current_task.title = `Approved: ${resolved.summary}`;
      rec.current_task.step_index = Math.min(rec.current_task.step_total, Number(rec.current_task.step_index || 0) + 1);
      rec.current_task.progress_ratio =
        rec.current_task.step_total > 0
          ? Math.min(1, Number((rec.current_task.step_index / rec.current_task.step_total).toFixed(3)))
          : 1;
    } else {
      rec.tools.states[resolved.tool] = rec.paused ? "PAUSED" : "IDLE";
      rec.activity_state = rec.paused ? "PAUSED" : "IDLE";
      rec.current_task.title = "Choosing the next task";
      rec.current_task.subtitle = `Declined: ${resolved.summary}`;
    }

    rec.updated_at = resolved.resolved_at;
    await this._persist();
    const overview = this.getOverview(agentId);
    this.broadcast({
      type: "agent.approval_resolved",
      agent_id: agentId,
      decision: normalizedDecision,
      approval: resolved,
      overview,
      timestamp: resolved.resolved_at,
    });
    return { ok: true, decision: normalizedDecision, approval: resolved, overview };
  }
}
