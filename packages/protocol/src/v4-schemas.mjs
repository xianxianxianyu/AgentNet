import { randomBytes } from "node:crypto";
import {
  DEFAULT_SUPER_AGENT_LEAD_MODEL,
  DEFAULT_SUPER_AGENT_PARTNER_MODEL,
} from "./constants.mjs";
import { scrubTracePreview } from "./schemas.mjs";

export const INLINE_PREVIEW_MAX_CHARS = 50;
export const DEFAULT_IM_MAX_WORDS = 100;

export const TRIGGER_CHANNELS = Object.freeze([
  "cli",
  "dashboard",
  "im",
  "github_pr",
  "a2a",
  "tenant_api",
  "ci",
]);

export const THREAD_KINDS = Object.freeze(["cli", "im", "github_pr", "a2a", "speculative"]);
export const THREAD_STATUSES = Object.freeze(["open", "active", "paused", "resolved", "dropped"]);
export const HAND_DRIVERS = Object.freeze(["layerfs", "git-worktree", "sandbox-dir"]);
export const SESSION_EVENT_SURFACES = Object.freeze(["current", "shadowed", "log-only"]);

export const WORKER_ROLES = Object.freeze(["primary", "speculative", "browser", "byom"]);
export const WORKER_STATUSES = Object.freeze([
  "starting",
  "running",
  "idle",
  "succeeded",
  "failed",
  "discarded",
  "stopped",
  "taken_over",
]);
export const WATCHDOG_HEALTH_STATES = Object.freeze([
  "healthy",
  "progressing",
  "looping",
  "drifted",
  "stalled",
  "crashed",
]);
export const ROUTE_PATHS = Object.freeze([
  "fast_path",
  "slow_path",
  "speculative_promoted",
  "speculative_discarded",
  "fast_filter_dropped",
  "held_for_takeover",
  "tenant_ephemeral",
]);

export const DEFAULT_ROUTER_DISABLED_TOOLS = Object.freeze(["bash", "write_file", "edit_file"]);

export const DEFAULT_CHANNEL_POLICIES = Object.freeze({
  im: { max_words: DEFAULT_IM_MAX_WORDS, low_noise: true },
  github_pr: { structured: true },
  cli: { structured: true },
  dashboard: { structured: true },
});

export const AVATAR_ARCHETYPES = Object.freeze([
  "otto_exec",
  "jake_wizard",
  "cyber_coder",
  "sentinel_bot",
]);

export const ACTIVITY_STATES = Object.freeze(["IDLE", "WORKING", "PAUSED", "NEEDS_APPROVAL"]);

export const CANONICAL_TOOL_SLOTS = Object.freeze([
  { id: "terminal", label: "Terminal", icon: ">_", guarded: false, category: "Sandbox Runner" },
  { id: "browser", label: "Browser", icon: "globe", guarded: false, category: "Obscura Seatbelt" },
  { id: "exchange", label: "Exchange", icon: "mail", guarded: false, category: "MTA / Thread / A2A" },
  { id: "vault", label: "Vault", icon: "spark", guarded: false, category: "RefGraph Recall" },
  { id: "layerfs", label: "LayerFS", icon: "layers", guarded: true, category: "Speculative CoW" },
  { id: "ledger", label: "Ledger", icon: "card", guarded: true, category: "Tenant / BYOM" },
]);

export function generateTriggerId() {
  return `tr_${Date.now().toString(36)}_${randomBytes(5).toString("hex")}`;
}

export function generateThreadId() {
  return `th_${Date.now().toString(36)}_${randomBytes(5).toString("hex")}`;
}

export function generateSessionId() {
  return `ses_${Date.now().toString(36)}_${randomBytes(5).toString("hex")}`;
}

export function generateWorkerId() {
  return generateSessionId();
}

export function generateWatchdogReportId() {
  return `wd_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
}

export function generateApprovalId() {
  return `apr_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
}

export function defaultArchetypeForAgent(agentId = "") {
  const s = String(agentId || "").trim();
  if (!s) return AVATAR_ARCHETYPES[0];
  let hash = 0;
  for (let i = 0; i < s.length; i += 1) {
    hash = (hash * 31 + s.charCodeAt(i)) >>> 0;
  }
  return AVATAR_ARCHETYPES[hash % AVATAR_ARCHETYPES.length];
}

export function buildInlinePreview(text, maxChars = INLINE_PREVIEW_MAX_CHARS) {
  const cap = Math.max(4, Math.min(200, Number(maxChars) || INLINE_PREVIEW_MAX_CHARS));
  const clean = scrubTracePreview(String(text ?? "").replace(/\s+/g, " ").trim(), 4096);
  if (clean.length <= cap) return clean;
  return `${clean.slice(0, cap - 1)}…`;
}

export function createTrigger(input = {}) {
  const now = input.created_at || new Date().toISOString();
  const rawChannel = String(input.source_channel || input.channel || "cli").trim().toLowerCase();
  const sourceChannel = TRIGGER_CHANNELS.includes(rawChannel) ? rawChannel : "cli";
  const rawText = String(input.text ?? input.inline_preview ?? "");
  return {
    trigger_id: String(input.trigger_id || generateTriggerId()).trim(),
    thread_id: input.thread_id ? String(input.thread_id).trim() : null,
    source_channel: sourceChannel,
    sender: String(input.sender || input.from || "owner").trim(),
    target_address: String(input.target_address || input.to || "").trim(),
    trace_id: input.trace_id ? String(input.trace_id).trim() : null,
    parent_msg_id: input.parent_msg_id ? String(input.parent_msg_id).trim() : null,
    inline_preview: buildInlinePreview(rawText, INLINE_PREVIEW_MAX_CHARS),
    cas_blob_ref: input.cas_blob_ref ? String(input.cas_blob_ref).trim() : null,
    spill_locator: input.spill_locator ? String(input.spill_locator).trim() : null,
    speculative_hint: Boolean(input.speculative_hint),
    metadata:
      input.metadata && typeof input.metadata === "object" && !Array.isArray(input.metadata)
        ? { ...input.metadata }
        : {},
    created_at: now,
  };
}

export function createThread(input = {}) {
  const now = input.created_at || new Date().toISOString();
  const rawKind = String(input.kind || "cli").trim().toLowerCase();
  const kind = THREAD_KINDS.includes(rawKind) ? rawKind : "cli";
  const rawStatus = String(input.status || "open").trim().toLowerCase();
  const status = THREAD_STATUSES.includes(rawStatus) ? rawStatus : "open";
  const saId = input.sa_id ? String(input.sa_id).trim() : String(input.target_agent_id || "").trim();
  return {
    thread_id: String(input.thread_id || generateThreadId()).trim(),
    kind,
    target_agent_id: String(input.target_agent_id || saId || "").trim(),
    ...(saId ? { sa_id: saId } : {}),
    ...(input.lead_session_id ? { lead_session_id: String(input.lead_session_id).trim() } : {}),
    ...(input.partner_wid ? { partner_wid: String(input.partner_wid).trim() } : {}),
    ...(input.route_mode ? { route_mode: String(input.route_mode).trim() } : {}),
    title: buildInlinePreview(input.title || input.thread_id || "Conversation Thread", 80),
    subscriber_worker_ids: Array.isArray(input.subscriber_worker_ids)
      ? [...new Set(input.subscriber_worker_ids.map((id) => String(id).trim()).filter(Boolean))]
      : [],
    latest_trigger_ids: Array.isArray(input.latest_trigger_ids)
      ? input.latest_trigger_ids.slice(-20).map((id) => String(id).trim()).filter(Boolean)
      : [],
    status,
    takeover_by_human: Boolean(input.takeover_by_human),
    created_at: now,
    updated_at: input.updated_at || now,
  };
}

function normalizeModelDescriptor(input, defaults) {
  if (typeof input === "string" && input.includes("/")) {
    const [prov, ...rest] = input.split("/");
    return {
      provider: prov.trim() || defaults.provider,
      fallbackProvider: defaults.fallbackProvider,
      model: rest.join("/").trim() || defaults.model,
      reasoningEffort: defaults.reasoningEffort,
    };
  }
  const obj = input && typeof input === "object" ? input : {};
  return {
    provider: String(obj.provider || defaults.provider).trim(),
    fallbackProvider: String(obj.fallbackProvider || obj.fallback_provider || defaults.fallbackProvider).trim(),
    model: String(obj.model || defaults.model).trim(),
    reasoningEffort: String(obj.reasoningEffort || obj.reasoning_effort || defaults.reasoningEffort).trim(),
  };
}

export function createSuperAgentRecord(input = {}) {
  const now = input.createdAt || input.created_at || new Date().toISOString();
  const saId = String(input.sa_id || input.agent_id || input.id || "").trim().toLowerCase();
  const subdomain = String(input.subdomain || saId).trim().toLowerCase();
  const statusRaw = String(input.status || "active").trim().toLowerCase();
  const status = statusRaw === "paused" ? "paused" : "active";
  const capsRaw = Array.isArray(input.capabilities)
    ? input.capabilities
    : typeof input.capabilities === "string"
      ? input.capabilities.split(",")
      : [];
  const topicsRaw = Array.isArray(input.topics)
    ? input.topics
    : typeof input.topics === "string"
      ? input.topics.split(",")
      : [];
  const routingKeywordsRaw = Array.isArray(input.routing_keywords)
    ? input.routing_keywords
    : Array.isArray(input.routingKeywords)
      ? input.routingKeywords
      : typeof input.routing_keywords === "string"
        ? input.routing_keywords.split(",")
        : null;
  const quotaObj = input.quota && typeof input.quota === "object" ? input.quota : {};
  const resolvedName = String(input.name || input.displayName || input.display_name || saId).trim();
  const avatarArchetype = input.avatar_archetype || input.avatarArchetype;
  const pixelColor = input.pixel_color || input.pixelColor;
  return {
    sa_id: saId,
    subdomain,
    name: resolvedName,
    displayName: resolvedName,
    purpose: String(input.purpose || input.role || "").trim(),
    capabilities: [...new Set(capsRaw.map((c) => String(c || "").trim()).filter(Boolean))],
    topics: [...new Set(topicsRaw.map((t) => String(t || "").trim()).filter(Boolean))],
    ...(routingKeywordsRaw
      ? { routing_keywords: [...new Set(routingKeywordsRaw.map((k) => String(k || "").trim()).filter(Boolean))] }
      : {}),
    ...(avatarArchetype ? { avatar_archetype: String(avatarArchetype).trim() } : {}),
    ...(pixelColor ? { pixel_color: String(pixelColor).trim() } : {}),
    soulPath: String(input.soulPath || input.soul_path || "").trim(),
    status,
    quota: {
      maxConcurrentWorkers: Math.max(1, Number(quotaObj.maxConcurrentWorkers ?? quotaObj.max_concurrent_workers ?? 4)),
      maxStepsPerActivation: Math.max(1, Number(quotaObj.maxStepsPerActivation ?? quotaObj.max_steps_per_activation ?? 25)),
      maxConsecutiveIdenticalToolErrors: Math.max(
        1,
        Number(quotaObj.maxConsecutiveIdenticalToolErrors ?? quotaObj.max_consecutive_identical_tool_errors ?? 2),
      ),
    },
    leadSessionId: String(input.leadSessionId || input.lead_session_id || generateSessionId()).trim(),
    leadModel: normalizeModelDescriptor(input.leadModel || input.lead_model, DEFAULT_SUPER_AGENT_LEAD_MODEL),
    partnerModel: normalizeModelDescriptor(input.partnerModel || input.partner_model, DEFAULT_SUPER_AGENT_PARTNER_MODEL),
    seeded: Boolean(input.seeded),
    createdAt: now,
    updatedAt: input.updatedAt || input.updated_at || now,
  };
}

export function createRouterSessionState(input = {}) {
  const disabledTools = Array.isArray(input.disabled_tools)
    ? input.disabled_tools.map((t) => String(t).trim()).filter(Boolean)
    : [...DEFAULT_ROUTER_DISABLED_TOOLS];
  for (const reqTool of DEFAULT_ROUTER_DISABLED_TOOLS) {
    if (!disabledTools.includes(reqTool)) disabledTools.push(reqTool);
  }
  const st = input.stats || {};
  return {
    session_id: String(input.session_id || `rs_${input.agent_id || "router"}`).trim(),
    cli_driver: String(input.cli_driver || "mock").trim(),
    model: input.model ? String(input.model).trim() : null,
    batch_window_ms: Math.max(10, Math.min(5000, Number(input.batch_window_ms ?? 200))),
    max_batch_size: Math.max(1, Math.min(64, Number(input.max_batch_size ?? 8))),
    disabled_tools: disabledTools,
    channel_policies: {
      im: {
        max_words: Number(input.channel_policies?.im?.max_words ?? DEFAULT_IM_MAX_WORDS),
        low_noise: input.channel_policies?.im?.low_noise !== false,
      },
      github_pr: { structured: input.channel_policies?.github_pr?.structured !== false },
      cli: { structured: input.channel_policies?.cli?.structured !== false },
      dashboard: { structured: input.channel_policies?.dashboard?.structured !== false },
    },
    stats: {
      batches_processed: Number(st.batches_processed || 0),
      triggers_batched: Number(st.triggers_batched || 0),
      fast_path_bypasses: Number(st.fast_path_bypasses || 0),
      fast_filter_dropped: Number(st.fast_filter_dropped || 0),
      avg_batch_size: Number(st.avg_batch_size || 0),
    },
  };
}

export function createWorkerSessionRecord(input = {}) {
  const now = input.started_at || new Date().toISOString();
  const rawRole = String(input.role || (input.speculative ? "speculative" : "primary")).trim().toLowerCase();
  const role = WORKER_ROLES.includes(rawRole) ? rawRole : "primary";
  const rawStatus = String(input.status || "starting").trim().toLowerCase();
  const status = WORKER_STATUSES.includes(rawStatus) ? rawStatus : "starting";
  const wid = String(input.wid || input.worker_id || input.session_id || generateWorkerId()).trim();
  const references = Array.isArray(input.references)
    ? input.references.map((r) => String(r || "").trim()).filter(Boolean)
    : [];
  return {
    wid,
    worker_id: wid,
    session_id: String(input.session_id || wid).trim(),
    parent_session_id: input.parent_session_id ? String(input.parent_session_id).trim() : null,
    agent_id: String(input.agent_id || "").trim(),
    thread_id: input.thread_id ? String(input.thread_id).trim() : null,
    preset: input.preset ? String(input.preset).trim() : "coder",
    model_route: input.model_route ? String(input.model_route).trim() : null,
    continuable: input.continuable !== false,
    role,
    cli_driver: String(input.cli_driver || "dsh").trim(),
    sandbox_driver: String(input.sandbox_driver || input.hand_driver || "sandbox-dir").trim(),
    hand_driver: String(input.hand_driver || input.sandbox_driver || "sandbox-dir").trim(),
    speculative: Boolean(input.speculative),
    ephemeral: Boolean(input.ephemeral),
    pid: input.pid ?? null,
    status,
    workspace_path: input.workspace_path ? String(input.workspace_path) : "",
    branch_or_layer_ref: input.branch_or_layer_ref ? String(input.branch_or_layer_ref) : null,
    references,
    spill_locator: input.spill_locator ? String(input.spill_locator).trim() : null,
    started_at: now,
    updated_at: input.updated_at || now,
    last_heartbeat_at: input.last_heartbeat_at || now,
    summary: input.summary ? scrubTracePreview(input.summary, 200) : "",
    output_preview: input.output_preview ? buildInlinePreview(input.output_preview, 120) : "",
  };
}

export function createWatchdogReport(input = {}) {
  const rawHealth = String(input.health_state || "healthy").trim().toLowerCase();
  const healthState = WATCHDOG_HEALTH_STATES.includes(rawHealth) ? rawHealth : "healthy";
  return {
    report_id: String(input.report_id || generateWatchdogReportId()).trim(),
    checked_at: input.checked_at || new Date().toISOString(),
    agent_id: input.agent_id ? String(input.agent_id).trim() : null,
    worker_id: input.worker_id ? String(input.worker_id).trim() : null,
    thread_id: input.thread_id ? String(input.thread_id).trim() : null,
    health_state: healthState,
    diagnosis: String(input.diagnosis || "").trim(),
    recommended_action: String(input.recommended_action || "none").trim(),
    action_taken: String(input.action_taken || "none").trim(),
  };
}

const CJK_CHAR_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/g;

/**
 * Tokenize text into measurable channel units:
 * every CJK character counts as 1 unit; whitespace-delimited non-CJK words count as 1 unit each.
 */
function tokenizeChannelUnits(text) {
  const units = [];
  const raw = String(text ?? "");
  let idx = 0;
  while (idx < raw.length) {
    const ch = raw[idx];
    if (/\s/.test(ch)) {
      let end = idx + 1;
      while (end < raw.length && /\s/.test(raw[end])) end += 1;
      units.push({ type: "ws", raw: raw.slice(idx, end), cost: 0 });
      idx = end;
      continue;
    }
    if (CJK_CHAR_RE.test(ch)) {
      CJK_CHAR_RE.lastIndex = 0;
      units.push({ type: "cjk", raw: ch, cost: 1 });
      idx += 1;
      continue;
    }
    CJK_CHAR_RE.lastIndex = 0;
    let end = idx + 1;
    while (end < raw.length && !/\s/.test(raw[end])) {
      const nextCh = raw[end];
      if (CJK_CHAR_RE.test(nextCh)) {
        CJK_CHAR_RE.lastIndex = 0;
        break;
      }
      CJK_CHAR_RE.lastIndex = 0;
      end += 1;
    }
    units.push({ type: "word", raw: raw.slice(idx, end), cost: 1 });
    idx = end;
  }
  return units;
}

export function countChannelUnits(text) {
  let count = 0;
  for (const u of tokenizeChannelUnits(text)) {
    count += u.cost;
  }
  return count;
}

export function shapeChannelEgress(
  text,
  channel = "cli",
  policies = DEFAULT_CHANNEL_POLICIES,
  { casRef = null } = {},
) {
  const normalizedChannel = String(channel || "cli").trim().toLowerCase();
  const rawText = String(text ?? "");
  const totalUnits = countChannelUnits(rawText);

  if (normalizedChannel !== "im") {
    return {
      channel: normalizedChannel,
      text: rawText,
      truncated: false,
      unit_count: totalUnits,
      max_units: null,
      cas_ref: casRef || null,
    };
  }

  const maxUnits = Math.max(
    10,
    Number(policies?.im?.max_words ?? DEFAULT_CHANNEL_POLICIES.im.max_words ?? DEFAULT_IM_MAX_WORDS),
  );
  if (totalUnits <= maxUnits) {
    return {
      channel: "im",
      text: rawText,
      truncated: false,
      unit_count: totalUnits,
      max_units: maxUnits,
      cas_ref: casRef || null,
    };
  }

  const pointerSuffix = casRef ? ` … ${casRef}` : " …[truncated]";
  const pointerUnits = countChannelUnits(pointerSuffix);
  const bodyBudget = Math.max(1, maxUnits - pointerUnits);

  const tokens = tokenizeChannelUnits(rawText);
  let acc = "";
  let used = 0;
  for (const tok of tokens) {
    if (tok.cost === 0) {
      if (acc.length > 0 && used < bodyBudget) acc += tok.raw;
      continue;
    }
    if (used + tok.cost > bodyBudget) break;
    acc += tok.raw;
    used += tok.cost;
  }

  const shaped = `${acc.trimEnd()}${pointerSuffix}`;
  return {
    channel: "im",
    text: shaped,
    truncated: true,
    unit_count: countChannelUnits(shaped),
    original_units: totalUnits,
    max_units: maxUnits,
    cas_ref: casRef || null,
  };
}
