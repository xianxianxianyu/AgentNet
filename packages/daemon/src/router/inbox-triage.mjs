import { randomBytes } from "node:crypto";
import { buildInlinePreview } from "../../../protocol/src/index.mjs";
import { createHttpError, isValidAgentId } from "./router-store.mjs";
import { generateMsgId, generateTraceId } from "./router-engine.mjs";

const UNCERTAIN_ESCALATION_RE =
  /(不确定|不清楚|拍板|店主|审批|怎么选|哪个方案|预算|定价|策略决定|删库|drop\s+table|not\s+sure|unsure|ambiguous|unclear|need\s+approval|owner\s+decide|which\s+option)/i;

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function keywordMatches(haystackLower, rawKeyword) {
  const kw = String(rawKeyword || "").trim().toLowerCase();
  if (!kw) return false;
  const isPureAscii = /^[a-z0-9_-]+$/.test(kw);
  if (isPureAscii && kw.length <= 3) {
    const re = new RegExp(`(?<![a-z0-9])${escapeRegex(kw)}(?![a-z0-9])`, "i");
    return re.test(haystackLower);
  }
  return haystackLower.includes(kw);
}

function normalizeTriggerChannel(rawChannel) {
  const ch = String(rawChannel || "cli").trim().toLowerCase();
  if (ch === "github" || ch === "github_pr" || ch === "pr") return "github_pr";
  if (ch === "im" || ch === "slack" || ch === "wechat" || ch === "feishu") return "im";
  if (ch === "main_chat" || ch === "dashboard" || ch === "you") return "dashboard";
  if (ch === "a2a") return "a2a";
  if (ch === "ci") return "ci";
  return "cli";
}

function normalizeSourceChannelLabel(rawChannel) {
  const ch = String(rawChannel || "cli").trim().toLowerCase();
  if (ch === "github" || ch === "github_pr" || ch === "pr") return "github_pr";
  if (ch === "main_chat" || ch === "you") return "main_chat";
  if (ch === "im" || ch === "slack" || ch === "wechat" || ch === "feishu") return "im";
  if (ch === "dashboard") return "dashboard";
  if (ch === "ci") return "ci";
  if (ch === "a2a") return "a2a";
  return "cli";
}

export class InboxTriageEngine {
  constructor({
    store,
    supervisor,
    superAgentRegistry = null,
    threadStore,
    routerSessionManager,
    overviewManager = null,
    broadcast = null,
  } = {}) {
    this.store = store;
    this.supervisor = supervisor;
    this.superAgentRegistry = superAgentRegistry;
    this.threadStore = threadStore;
    this.routerSessionManager = routerSessionManager;
    this.overviewManager = overviewManager;
    this.broadcast = typeof broadcast === "function" ? broadcast : () => {};
  }

  async _listCandidateAgents() {
    const byId = new Map();
    if (this.superAgentRegistry) {
      for (const sa of this.superAgentRegistry.listAgents()) {
        if (!sa?.sa_id || sa.status === "paused") continue;
        const resolvedName = sa.name || sa.displayName || sa.sa_id;
        byId.set(sa.sa_id, {
          agent_id: sa.sa_id,
          sa_id: sa.sa_id,
          name: resolvedName,
          displayName: resolvedName,
          role: sa.purpose || "",
          capabilities: Array.isArray(sa.capabilities) ? sa.capabilities : [],
          topics: Array.isArray(sa.topics) ? sa.topics : [],
          routing_keywords: Array.isArray(sa.routing_keywords) ? sa.routing_keywords : [],
          pixel_color: sa.pixel_color || null,
          sandbox_driver: "sandbox-dir",
          cli_driver: "dsh",
        });
      }
    }
    if (this.supervisor) {
      const legacy = await this.supervisor.listAgents();
      for (const a of legacy) {
        if (!a?.agent_id) continue;
        if (!byId.has(a.agent_id)) {
          byId.set(a.agent_id, a);
        }
      }
    }
    return Array.from(byId.values());
  }

  _scoreAgents(agents, haystack) {
    const lower = haystack.toLowerCase();
    const scored = [];
    for (const agent of agents) {
      let score = 0;
      const signals = [];
      const aid = String(agent.agent_id || "").toLowerCase();
      if (aid) {
        const mentionRe = new RegExp(`(?:^|[^a-z0-9_-])@?${escapeRegex(aid)}(?=$|[^a-z0-9_-])`, "i");
        if (lower.includes(`@${aid}`) || mentionRe.test(lower)) {
          score += 3.0;
          signals.push(`@${agent.agent_id}`);
        }
      }
      const displayName = String(agent.name || agent.displayName || "").trim();
      if (displayName && displayName.toLowerCase() !== aid) {
        const nameLower = displayName.toLowerCase();
        if (lower.includes(`@${nameLower}`) || keywordMatches(lower, nameLower)) {
          score += 3.0;
          if (!signals.includes(displayName)) signals.push(displayName);
        }
      }
      for (const kw of agent.routing_keywords || []) {
        if (keywordMatches(lower, kw)) {
          score += 2.0;
          if (signals.length < 5) signals.push(kw);
        }
      }
      for (const cap of agent.capabilities || []) {
        const rawCap = String(cap || "").trim();
        const normCap = rawCap.toLowerCase().startsWith("cap:") ? rawCap.slice(4) : rawCap;
        if ((rawCap && keywordMatches(lower, rawCap)) || (normCap && keywordMatches(lower, normCap))) {
          score += 1.5;
          if (signals.length < 5) signals.push(`cap:${normCap || rawCap}`);
        }
      }
      for (const topic of agent.topics || []) {
        const cleanTopic = String(topic || "").replace(/\.\*$/, "").trim();
        if (cleanTopic.length >= 3 && keywordMatches(lower, cleanTopic)) {
          score += 1.0;
          if (signals.length < 5) signals.push(`topic:${topic}`);
        }
      }
      if (agent.role) {
        const roleWords = String(agent.role)
          .split(/[^A-Za-z0-9\u4E00-\u9FFF]+/)
          .map((w) => w.trim())
          .filter((w) => (/[\u4E00-\u9FFF]/.test(w) ? w.length >= 2 : w.length >= 3));
        for (const rw of roleWords) {
          if (keywordMatches(lower, rw)) {
            score += 0.8;
            if (signals.length < 5) signals.push(rw);
          }
        }
      }
      if (score > 0) {
        scored.push({ agent, score, signals: [...new Set(signals)] });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    return scored;
  }

  async _dispatchAsync(item) {
    try {
      const triggerChannel = normalizeTriggerChannel(item.source_channel);
      const res = await this.routerSessionManager.ingestTrigger({
        agentId: item.target_agent_id,
        from: item.sender || "owner",
        to: item.target_agent_id,
        threadId: item.thread_id || null,
        channel: triggerChannel,
        text: item.text,
        payload: {
          inbox_item_id: item.item_id,
          thread_title: item.title,
        },
        waitReply: false,
        bypassFilter: true,
      });

      const current = this.store.getInboxItem(item.item_id) || item;
      current.thread_id = res.thread_id || current.thread_id || null;
      current.trigger_id = res.trigger?.trigger_id || current.trigger_id || null;
      current.cas_blob_ref = res.trigger?.cas_blob_ref || current.cas_blob_ref || null;
      current.worker_id =
        res.worker_id ||
        (Array.isArray(res.delivered_worker_ids) ? res.delivered_worker_ids[0] : null) ||
        current.worker_id ||
        null;
      current.execution_status = res.held
        ? "held_for_takeover"
        : res.route_path === "fast_path"
          ? "replied"
          : res.status || "started";
      if (res.egress?.text) {
        current.reply_text = res.egress.text;
      }
      current.updated_at = new Date().toISOString();
      await this.store.upsertInboxItem(current);
      this.broadcast({
        type: "router.item.updated",
        item: current,
        timestamp: current.updated_at,
      });
    } catch (err) {
      const current = this.store.getInboxItem(item.item_id) || item;
      current.execution_status = "dispatch_error";
      current.error = err instanceof Error ? err.message : String(err);
      current.updated_at = new Date().toISOString();
      await this.store.upsertInboxItem(current).catch(() => {});
      this.broadcast({
        type: "router.item.updated",
        item: current,
        timestamp: current.updated_at,
      });
    }
  }

  async ingestInboxItem(input = {}) {
    const rawText = String(input.text ?? input.prompt ?? "").trim();
    const rawTitle = String(input.title ?? "").trim();
    if (!rawText && !rawTitle) {
      throw createHttpError(400, "Inbox item requires non-empty text or title.", {
        code: "InvalidInboxItem",
      });
    }

    const effectiveText = rawText || rawTitle;
    const effectiveTitle = rawTitle || buildInlinePreview(effectiveText, 60);
    const sourceChannel = normalizeSourceChannelLabel(input.source_channel || input.channel || "cli");
    const sender = String(input.sender || input.from || "owner").trim() || "owner";
    const threadId = input.thread_id ? String(input.thread_id).trim() : null;
    const targetHint = input.target_hint ? String(input.target_hint).trim() : null;
    const isDryRun =
      input.dry_run === true ||
      String(input.dispatch_mode || "").trim().toLowerCase() === "dry_run";

    const now = new Date().toISOString();
    const itemId = `ibx_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
    const item = {
      item_id: itemId,
      title: effectiveTitle,
      text: effectiveText,
      text_preview: buildInlinePreview(effectiveText, 120),
      source_channel: sourceChannel,
      sender,
      thread_id: threadId,
      status: "sorting",
      target_agent_id: null,
      route_path: null,
      sorted_by: "Router · Evaluating",
      why: "正在分析上下文与能力标签...",
      confidence: 0,
      sandbox_driver: "dir",
      cli_driver: null,
      pixel_color: null,
      worker_id: null,
      trigger_id: null,
      cas_blob_ref: null,
      trace_id: generateTraceId(),
      msg_id: generateMsgId(),
      approval_id: null,
      reply_text: null,
      execution_status: "sorting",
      received_at: now,
      sorted_at: null,
      resolved_at: null,
      updated_at: now,
    };

    await this.store.upsertInboxItem(item);
    this.broadcast({
      type: "inbox.received",
      item,
      timestamp: now,
    });

    const agents = await this._listCandidateAgents();
    const agentById = new Map(agents.map((a) => [a.agent_id, a]));
    const haystack = `${effectiveTitle}\n${effectiveText}`;

    // 1. ThreadStore Fast-Path check
    const existingThread = threadId ? this.threadStore?.get(threadId) : null;
    if (existingThread) {
      if (existingThread.takeover_by_human) {
        item.status = "needs_you";
        item.route_path = "needs_you";
        item.sorted_by = "Router · Escalated to You";
        item.why = `Thread ${threadId} 处于人工接管状态，转交 You (主 Chat)`;
        item.confidence = 0;
        item.execution_status = "waiting_you";
        item.sorted_at = new Date().toISOString();
        item.updated_at = item.sorted_at;
        await this.store.upsertInboxItem(item);
        this.broadcast({ type: "router.escalated_to_you", item, timestamp: item.updated_at });
        return { ok: true, item, routed_to: "you", needs_you: true };
      }
      const threadAgent = agentById.get(existingThread.target_agent_id);
      if (threadAgent) {
        item.status = "sorted";
        item.target_agent_id = threadAgent.agent_id;
        item.route_path = "fast_path";
        item.sorted_by = "Router · Fast-Path ⚡";
        item.why = `命中 ThreadStore 已有订阅线程 ${threadId} → 0-Token Fast-Path 直通`;
        item.confidence = 1.0;
        item.sandbox_driver = threadAgent.sandbox?.driver || threadAgent.manifest?.sandbox?.driver || "dir";
        item.cli_driver = threadAgent.cli_driver || null;
        item.pixel_color = threadAgent.pixel_color || null;
      }
    }

    // 2. Explicit target_hint if registered
    if (item.status === "sorting" && targetHint && agentById.has(targetHint)) {
      const hintedAgent = agentById.get(targetHint);
      item.status = "sorted";
      item.target_agent_id = hintedAgent.agent_id;
      item.route_path = "capability_triage";
      item.sorted_by = "Router · Capability Triage";
      item.why = `命中显式目标提示 @${hintedAgent.agent_id}`;
      item.confidence = 0.98;
      item.sandbox_driver = hintedAgent.sandbox?.driver || hintedAgent.manifest?.sandbox?.driver || "dir";
      item.cli_driver = hintedAgent.cli_driver || null;
      item.pixel_color = hintedAgent.pixel_color || null;
    }

    // 3. Explicit uncertainty / approval / owner decision check
    if (item.status === "sorting" && UNCERTAIN_ESCALATION_RE.test(haystack)) {
      item.status = "needs_you";
      item.route_path = "needs_you";
      item.sorted_by = "Router · Escalated to You";
      item.why = "路由目标不确定或需店主拍板";
      item.confidence = 0.25;
      item.execution_status = "waiting_you";
      item.sorted_at = new Date().toISOString();
      item.updated_at = item.sorted_at;
      await this.store.upsertInboxItem(item);
      this.broadcast({ type: "router.escalated_to_you", item, timestamp: item.updated_at });
      return { ok: true, item, routed_to: "you", needs_you: true };
    }

    // 4. Deterministic capability & keyword triage
    if (item.status === "sorting") {
      const scored = this._scoreAgents(agents, haystack);
      const top = scored[0] || null;
      const second = scored[1] || null;
      const margin = top && second ? top.score - second.score : top ? top.score : 0;

      if (top && top.score >= 2.0 && (!second || margin >= 1.0)) {
        item.status = "sorted";
        item.target_agent_id = top.agent.agent_id;
        item.route_path = "capability_triage";
        item.sorted_by = "Router · Capability Triage";
        item.why = `匹配信号 [${top.signals.join(", ")}] → 分拣至 ${top.agent.name || top.agent.agent_id}`;
        item.confidence = Number(Math.min(0.99, 0.65 + top.score * 0.06).toFixed(2));
        item.sandbox_driver = top.agent.sandbox?.driver || top.agent.manifest?.sandbox?.driver || "dir";
        item.cli_driver = top.agent.cli_driver || null;
        item.pixel_color = top.agent.pixel_color || null;
      } else {
        item.status = "needs_you";
        item.route_path = "needs_you";
        item.sorted_by = "Router · Escalated to You";
        item.why =
          top && second && margin < 1.0
            ? `路由目标不确定或需店主拍板（${top.agent.agent_id} 与 ${second.agent.agent_id} 置信度接近）`
            : "路由目标不确定或需店主拍板";
        item.confidence = top ? Number(Math.min(0.49, top.score * 0.1).toFixed(2)) : 0;
        item.execution_status = "waiting_you";
        item.sorted_at = new Date().toISOString();
        item.updated_at = item.sorted_at;
        await this.store.upsertInboxItem(item);
        this.broadcast({ type: "router.escalated_to_you", item, timestamp: item.updated_at });
        return { ok: true, item, routed_to: "you", needs_you: true };
      }
    }

    // 5. Persist sorted item, record trace hop, emit SSE & optionally dispatch asynchronously
    const sortedAt = new Date().toISOString();
    item.sorted_at = sortedAt;
    item.updated_at = sortedAt;
    item.execution_status = isDryRun ? "dry_run" : "queued";

    await this.store.recordTraceHop({
      msg_id: item.msg_id,
      trace_id: item.trace_id,
      from: "inbox",
      to: item.target_agent_id,
      resolved_to: item.target_agent_id,
      exchange_mode: "direct",
      route_path: item.route_path === "fast_path" ? "fast_path" : "slow_path",
      thread_id: item.thread_id,
      channel: normalizeTriggerChannel(item.source_channel),
      kind: "inbox.sorted",
      status: isDryRun ? "replied" : "queued",
      text_preview: item.title,
    });

    await this.store.upsertInboxItem(item);
    this.broadcast({
      type: "router.sorted",
      item,
      timestamp: sortedAt,
    });

    if (!isDryRun) {
      void this._dispatchAsync(item);
    }

    return {
      ok: true,
      item,
      routed_to: item.target_agent_id,
      needs_you: false,
    };
  }

  async resolveItem(itemId, input = {}) {
    const cleanId = String(itemId || "").trim();
    const item = this.store.getInboxItem(cleanId);
    if (!item) {
      throw createHttpError(404, `Inbox item "${cleanId}" not found.`, {
        code: "InboxItemNotFound",
      });
    }

    const action = String(input.action || "assign").trim().toLowerCase();
    const targetAgentId = input.target_agent_id ? String(input.target_agent_id).trim() : null;
    const replyText = typeof input.reply_text === "string" ? input.reply_text.trim() : "";
    const isDryRun =
      input.dry_run === true ||
      String(input.dispatch_mode || "").trim().toLowerCase() === "dry_run";
    const now = new Date().toISOString();

    if (action === "assign") {
      if (!targetAgentId || !isValidAgentId(targetAgentId)) {
        throw createHttpError(400, `Invalid target_agent_id "${targetAgentId || ""}".`, {
          code: "InvalidAgentId",
        });
      }
      const sa = this.superAgentRegistry?.getAgent(targetAgentId);
      const agent = sa
        ? {
            agent_id: sa.sa_id,
            name: sa.name || sa.displayName || sa.sa_id,
            cli_driver: "dsh",
            pixel_color: sa.pixel_color || null,
            sandbox_driver: "sandbox-dir",
          }
        : await this.supervisor.inspectAgent(targetAgentId);
      item.status = "sorted";
      item.target_agent_id = agent.agent_id;
      item.route_path = "human_assigned";
      item.sorted_by = "You (主 Chat)";
      item.why = replyText || `由店主从 You (主 Chat) 指派给 ${agent.name || agent.agent_id}`;
      item.confidence = 1.0;
      item.sandbox_driver = agent.sandbox?.driver || agent.manifest?.sandbox?.driver || agent.sandbox_driver || "dir";
      item.cli_driver = agent.cli_driver || null;
      item.pixel_color = agent.pixel_color || null;
      item.execution_status = isDryRun ? "dry_run" : "queued";
      item.sorted_at = now;
      item.resolved_at = now;
      item.updated_at = now;

      await this.store.recordTraceHop({
        msg_id: generateMsgId(),
        trace_id: item.trace_id || generateTraceId(),
        from: "you",
        to: agent.agent_id,
        resolved_to: agent.agent_id,
        exchange_mode: "direct",
        route_path: "slow_path",
        thread_id: item.thread_id,
        channel: normalizeTriggerChannel(item.source_channel),
        kind: "you.assigned",
        status: isDryRun ? "replied" : "queued",
        text_preview: item.title,
      });

      await this.store.upsertInboxItem(item);
      this.broadcast({ type: "router.sorted", item, timestamp: now });
      this.broadcast({ type: "router.you.resolved", item, action: "assign", timestamp: now });
      if (!isDryRun) {
        void this._dispatchAsync(item);
      }
      return { ok: true, item, action: "assign" };
    }

    if (action === "reply") {
      item.status = "resolved";
      item.route_path = "human_replied";
      item.sorted_by = "You (主 Chat)";
      item.why = "店主已在 You (主 Chat) 直接回复结单";
      item.reply_text = replyText || "Owner resolved directly from Main Chat";
      item.execution_status = "resolved";
      item.resolved_at = now;
      item.updated_at = now;
      await this.store.upsertInboxItem(item);
      this.broadcast({ type: "router.you.resolved", item, action: "reply", timestamp: now });
      return { ok: true, item, action: "reply" };
    }

    if (action === "approve" || action === "decline") {
      if (item.approval_id && item.target_agent_id && this.overviewManager) {
        await this.overviewManager
          .resolveApproval(item.target_agent_id, item.approval_id, { decision: action })
          .catch(() => {});
      }
      item.status = action === "approve" && item.target_agent_id ? "sorted" : "resolved";
      item.sorted_by = "You (主 Chat)";
      item.route_path = action === "approve" ? "human_approved" : "human_declined";
      item.why = replyText || (action === "approve" ? "店主在 You (主 Chat) 批准执行" : "店主在 You (主 Chat) 拒绝执行");
      item.reply_text = replyText || item.reply_text;
      item.execution_status = action === "approve" ? "approved" : "declined";
      item.resolved_at = now;
      item.updated_at = now;
      await this.store.upsertInboxItem(item);
      this.broadcast({ type: "router.you.resolved", item, action, timestamp: now });
      return { ok: true, item, action };
    }

    if (action === "escalate") {
      item.status = "needs_you";
      item.route_path = "needs_you";
      item.sorted_by = "Router · Escalated to You";
      item.why = replyText || "人工转交 You (主 Chat) 拍板";
      item.execution_status = "waiting_you";
      item.updated_at = now;
      await this.store.upsertInboxItem(item);
      this.broadcast({ type: "router.escalated_to_you", item, timestamp: now });
      return { ok: true, item, action: "escalate" };
    }

    if (action === "replay") {
      if (item.target_agent_id) {
        item.status = "sorted";
        item.execution_status = isDryRun ? "dry_run" : "queued";
        item.updated_at = now;
        await this.store.upsertInboxItem(item);
        this.broadcast({ type: "router.sorted", item, timestamp: now });
        if (!isDryRun) {
          void this._dispatchAsync(item);
        }
        return { ok: true, item, action: "replay" };
      }
      return this.ingestInboxItem({
        title: item.title,
        text: item.text,
        source_channel: item.source_channel,
        sender: item.sender,
        thread_id: item.thread_id,
        dispatch_mode: isDryRun ? "dry_run" : "async",
      });
    }

    throw createHttpError(400, `Unsupported resolve action "${action}".`, {
      code: "InvalidResolveAction",
    });
  }

  async escalateFromSignal({
    title,
    text,
    source_channel = "main_chat",
    sender = "router",
    target_agent_id = null,
    why = "路由目标不确定或需店主拍板",
    approval_id = null,
    worker_id = null,
    thread_id = null,
  } = {}) {
    const now = new Date().toISOString();
    const item = {
      item_id: `ibx_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`,
      title: String(title || buildInlinePreview(text, 60)),
      text: String(text || title || ""),
      text_preview: buildInlinePreview(text || title || "", 120),
      source_channel: normalizeSourceChannelLabel(source_channel),
      sender: String(sender || "router"),
      thread_id: thread_id || null,
      status: "needs_you",
      target_agent_id: target_agent_id || null,
      route_path: "needs_you",
      sorted_by: "Router · Escalated to You",
      why,
      confidence: 0,
      sandbox_driver: "dir",
      cli_driver: null,
      pixel_color: null,
      worker_id: worker_id || null,
      trigger_id: null,
      cas_blob_ref: null,
      trace_id: generateTraceId(),
      msg_id: generateMsgId(),
      approval_id: approval_id || null,
      reply_text: null,
      execution_status: "waiting_you",
      received_at: now,
      sorted_at: now,
      resolved_at: null,
      updated_at: now,
    };
    await this.store.upsertInboxItem(item);
    this.broadcast({ type: "router.escalated_to_you", item, timestamp: now });
    return item;
  }
}
