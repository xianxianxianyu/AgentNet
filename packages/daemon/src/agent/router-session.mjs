import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  DEFAULT_MODEL_ROUTES,
  DEFAULT_ROUTER_DISABLED_TOOLS,
  ENV_VARS,
  createRouterSessionState,
  generateThreadId,
  shapeChannelEgress,
} from "../../../protocol/src/index.mjs";
import { createHttpError, readJsonIfExists, writeJsonAtomic } from "../router/router-store.mjs";
import { generateMsgId, generateTraceId } from "../router/router-engine.mjs";
import { parseModelRoute } from "./dsh-runtime.mjs";

export class RouterSessionManager {
  constructor({
    store,
    threadStore,
    refGraph,
    workerPool,
    fastFilter,
    overviewManager = null,
    dshKernel = null,
    spillStore = null,
    broadcast = null,
  } = {}) {
    this.store = store;
    this.threadStore = threadStore;
    this.refGraph = refGraph;
    this.workerPool = workerPool;
    this.fastFilter = fastFilter;
    this.overviewManager = overviewManager;
    this.dshKernel = dshKernel;
    this.spillStore = spillStore || dshKernel?.spillStore || null;
    this.broadcast = typeof broadcast === "function" ? broadcast : () => {};
    this.sessionsPath = path.join(store.routerDir, "router-sessions.json");
    this.sessions = new Map();
    this.mailboxes = new Map(); // agentId -> { queue: [], timer: null }
  }

  async init() {
    const saved = await readJsonIfExists(this.sessionsPath);
    this.sessions.clear();
    if (saved && Array.isArray(saved.sessions)) {
      for (const s of saved.sessions) {
        if (s && s.agent_id) {
          this.sessions.set(s.agent_id, {
            agent_id: s.agent_id,
            ...createRouterSessionState(s),
          });
        }
      }
    }
  }

  async _persist() {
    await writeJsonAtomic(
      this.sessionsPath,
      { v: 1, sessions: Array.from(this.sessions.values()) },
      { mode: 0o600 },
    );
  }

  _ensureReadonlyRouterDir(agentId) {
    try {
      const agentDir = this.store.getAgentDir(agentId);
      if (!existsSync(agentDir)) return "";
      const roDir = path.join(agentDir, "router-ro");
      if (!existsSync(roDir)) {
        mkdirSync(roDir, { recursive: true, mode: 0o700 });
        const roFile = path.join(roDir, "ROUTER_ROLE.txt");
        writeFileSync(
          roFile,
          `Read-only Router coordinator dir for ${agentId}. Heavy execution tools (${DEFAULT_ROUTER_DISABLED_TOOLS.join(", ")}) are disabled.\n`,
          "utf8",
        );
        try {
          chmodSync(roFile, 0o444);
        } catch {}
      }
      return roDir;
    } catch {
      return "";
    }
  }

  async ensureSession(agentId) {
    const manifest = await this.store.readAgentOrSuperAgentManifest(agentId);
    if (!manifest) {
      throw createHttpError(404, `Agent "${agentId}" not found.`, { code: "AgentNotFound" });
    }
    const existing = this.sessions.get(agentId);
    const roDir = this._ensureReadonlyRouterDir(agentId);
    if (existing) {
      if (this.dshKernel && (!existing.dsh_session_id || !this.dshKernel.getSession(existing.dsh_session_id))) {
        const rootSess = await this.dshKernel.createSession({
          agentId,
          preset: "router",
          modelRoute: DEFAULT_MODEL_ROUTES.router,
          title: `Router Coordinator (${agentId})`,
          continuable: true,
        });
        existing.dsh_session_id = rootSess.wid;
        await this._persist();
      }
      return { ...existing, readonly_dir: roDir };
    }
    let rootSessionId = null;
    if (this.dshKernel) {
      const rootSess = await this.dshKernel.createSession({
        agentId,
        preset: "router",
        modelRoute: DEFAULT_MODEL_ROUTES.router,
        title: `Router Coordinator (${agentId})`,
        continuable: true,
      });
      rootSessionId = rootSess.wid;
    }
    const state = {
      agent_id: agentId,
      readonly_dir: roDir,
      dsh_session_id: rootSessionId,
      ...createRouterSessionState({
        agent_id: agentId,
        cli_driver: manifest.cli?.driver || "dsh",
        model: manifest.cli?.model || parseModelRoute(DEFAULT_MODEL_ROUTES.router).model,
        batch_window_ms: manifest.router_session?.batch_window_ms ?? 200,
        max_batch_size: manifest.router_session?.max_batch_size ?? 8,
        disabled_tools: [...DEFAULT_ROUTER_DISABLED_TOOLS],
      }),
    };
    this.sessions.set(agentId, state);
    await this._persist();
    return { ...state };
  }

  async getSession(agentId) {
    const s = await this.ensureSession(agentId);
    return {
      ...s,
      env_contract: this.getCoordinatorEnv(agentId),
    };
  }

  async updateSession(agentId, patch = {}) {
    await this.ensureSession(agentId);
    const s = this.sessions.get(agentId);
    if (patch.batch_window_ms !== undefined) {
      s.batch_window_ms = Math.max(10, Math.min(5000, Number(patch.batch_window_ms) || 200));
    }
    if (patch.max_batch_size !== undefined) {
      s.max_batch_size = Math.max(1, Math.min(64, Number(patch.max_batch_size) || 8));
    }
    if (patch.channel_policies?.im?.max_words !== undefined) {
      s.channel_policies.im.max_words = Math.max(
        10,
        Math.min(500, Number(patch.channel_policies.im.max_words) || 100),
      );
    }
    if (typeof patch.model === "string") s.model = patch.model.trim() || null;
    await this._persist();
    return this.getSession(agentId);
  }

  listSessions() {
    return Array.from(this.sessions.values()).map((s) => ({ ...s }));
  }

  getCoordinatorEnv(agentId) {
    const sess = this.sessions.get(agentId);
    return {
      [ENV_VARS.AGENT_ID]: agentId,
      [ENV_VARS.ROLE]: "router",
      [ENV_VARS.DISABLED_TOOLS]: DEFAULT_ROUTER_DISABLED_TOOLS.join(","),
      AGENTNET_ROUTER_RO_DIR: this._ensureReadonlyRouterDir(agentId),
      ...(sess?.dsh_session_id ? { AGENTNET_ROUTER_SESSION_ID: sess.dsh_session_id } : {}),
    };
  }

  async assertToolAllowed(agentId, toolName) {
    const sess = await this.ensureSession(agentId);
    const tool = String(toolName || "").trim().toLowerCase();
    if (sess.disabled_tools.includes(tool)) {
      throw createHttpError(
        403,
        `RouterHeavyToolForbidden: tool "${tool}" is physically disabled in RouterSession (role=router). Delegate execution to a Worker via WorkerPool.`,
        { code: "RouterHeavyToolForbidden", details: { agent_id: agentId, tool } },
      );
    }
    return { allowed: true, tool };
  }

  async startWorker(agentId, opts = {}) {
    await this.ensureSession(agentId);
    return this.workerPool.createAndRunWorker({ agentId, ...opts });
  }

  async stopWorker(workerId, opts = {}) {
    return this.workerPool.stopWorker(workerId, opts);
  }

  async handleWorkerReport({ agentId, rawText, channel = "cli", casRef = null } = {}) {
    const sess = await this.ensureSession(agentId);
    let finalCas = casRef;
    if (channel === "im" && !finalCas && rawText.length > 100) {
      finalCas = await this.refGraph?._spillTextToCas(rawText, [agentId, "owner"]).catch(() => null);
    }
    const shaped = shapeChannelEgress(rawText, channel, sess.channel_policies, { casRef: finalCas });
    this.broadcast({
      type: "router.egress.delivered",
      agent_id: agentId,
      channel: shaped.channel,
      truncated: shaped.truncated,
      unit_count: shaped.unit_count,
      cas_ref: shaped.cas_ref,
      emitted_by: "router_session",
      timestamp: new Date().toISOString(),
    });
    return {
      ...shaped,
      emitted_by: "router_session",
      router_session_id: sess.dsh_session_id || null,
    };
  }

  async ingestTrigger({
    agentId,
    from = "owner",
    to = null,
    threadId = null,
    channel = "cli",
    text = "",
    payload = {},
    speculativeHint = false,
    ephemeral = false,
    bypassFilter = false,
    waitReply = true,
    timeoutMs = 15_000,
  } = {}) {
    const sess = await this.ensureSession(agentId);
    const targetAddr = to || agentId;
    const msgId = generateMsgId();
    const traceId = payload?.trace_id || generateTraceId();

    // 1. Plane 1 Tier-1 Programmatic FastFilter (0 LLM Token)
    const filterRes = this.fastFilter.evaluate({
      from,
      to: targetAddr,
      source_channel: channel,
      text,
      speculative_hint: speculativeHint,
      bypass_filter: bypassFilter,
    });

    if (!filterRes.pass) {
      const sObj = this.sessions.get(agentId);
      sObj.stats.fast_filter_dropped += 1;
      await this._persist();

      await this.store.recordTraceHop({
        msg_id: msgId,
        trace_id: traceId,
        from,
        to: targetAddr,
        resolved_to: agentId,
        exchange_mode: "direct",
        route_path: "fast_filter_dropped",
        thread_id: threadId || null,
        kind: "trigger.dropped",
        status: "dropped",
        text_preview: `dropped (${filterRes.reason}): ${String(text).slice(0, 40)}`,
      });
      return {
        ok: true,
        dropped: true,
        route_path: "fast_filter_dropped",
        reason: filterRes.reason,
        matched_rule: filterRes.matched_rule,
        router_batches_used: 0,
      };
    }

    const effectiveSpecHint = Boolean(filterRes.speculative_hint || speculativeHint);

    // 2. Plane 2C Inline & Spill Trigger ingestion
    const fullStr = String(text ?? "");
    let spillLocator = payload?.spill_locator || null;
    if (!spillLocator && this.spillStore && fullStr.length > 50) {
      const saved = await this.spillStore.saveText(fullStr, {
        kind: "trigger.inbound",
        agent_id: agentId,
        channel,
        thread_id: threadId || null,
      });
      spillLocator = saved.locator;
    }

    const trigger = await this.refGraph.ingestTrigger({
      triggerInput: {
        thread_id: threadId || null,
        source_channel: channel,
        sender: from,
        target_address: targetAddr,
        trace_id: traceId,
        parent_msg_id: msgId,
        speculative_hint: effectiveSpecHint,
        spill_locator: spillLocator,
        metadata: payload?.metadata || {},
      },
      text,
      recipients: [agentId, from === "owner" ? "owner" : from],
    });

    if (this.dshKernel && sess.dsh_session_id && !ephemeral) {
      await this.dshKernel.appendEvent(sess.dsh_session_id, {
        surface: "log-only",
        role: "user",
        kind: "trigger.inbound",
        text: `${trigger.inline_preview}${spillLocator ? ` [${spillLocator}]` : ""}`,
        meta: { spill_locator: spillLocator, trigger_id: trigger.trigger_id, thread_id: threadId || null },
        applySpill: false,
      }).catch(() => {});
    }

    if (threadId) {
      await this.threadStore.ensureThread({
        thread_id: threadId,
        kind: channel === "github_pr" || channel === "im" || channel === "a2a" ? channel : "cli",
        target_agent_id: agentId,
        title: payload?.thread_title || threadId,
      });
      await this.threadStore.attachTrigger(threadId, trigger.trigger_id);
    }

    // 3. Plane 2A Fast-Path Thread Subscription Bypass (0 Router Token)
    const fp = this.threadStore.resolveFastPathTargets({
      thread_id: threadId,
      target_agent_id: agentId,
      isExternalTenant: ephemeral,
      workerPool: this.workerPool,
    });

    if (fp.mode === "held_for_takeover") {
      await this.threadStore.recordTakeoverHold(threadId, agentId);
      await this.store.recordTraceHop({
        msg_id: msgId,
        trace_id: traceId,
        from,
        to: targetAddr,
        resolved_to: agentId,
        exchange_mode: "direct",
        route_path: "held_for_takeover",
        thread_id: threadId,
        trigger_id: trigger.trigger_id,
        kind: "trigger.held",
        status: "queued",
        text_preview: trigger.inline_preview,
      });
      return {
        ok: true,
        held: true,
        route_path: "held_for_takeover",
        thread_id: threadId,
        trigger,
        router_batches_used: 0,
      };
    }

    if (fp.mode === "fast_path" && fp.workers.length > 0) {
      const targetWorkerIds = fp.workers.map((w) => w.worker_id);
      const sObj = this.sessions.get(agentId);
      sObj.stats.fast_path_bypasses += 1;
      await this._persist();

      await this.threadStore.recordFastPathBypass(threadId, targetWorkerIds);

      if (this.overviewManager) {
        await this.overviewManager.recordToolActivity(agentId, {
          tool: "exchange",
          active: true,
          title: `Fast-Path Thread -> ${threadId}`,
          subtitle: trigger.inline_preview,
        });
      }

      const t0 = Date.now();
      const workerResults = await this.workerPool.deliverFastPath({
        workers: fp.workers,
        trigger,
        thread: fp.thread,
        text,
        payload,
      });

      const primaryOut = workerResults.find((r) => typeof r.text === "string")?.text || "";
      const primaryCas = workerResults.find((r) => r.casRef)?.casRef || null;
      const egress = await this.handleWorkerReport({
        agentId,
        rawText: primaryOut,
        channel,
        casRef: primaryCas,
      });

      if (this.overviewManager) {
        await this.overviewManager.completeTask(agentId, { tokens_delta: 0 });
      }

      await this.store.recordTraceHop({
        msg_id: msgId,
        trace_id: traceId,
        from,
        to: targetAddr,
        resolved_to: `${agentId}#${targetWorkerIds.join(",")}`,
        exchange_mode: "direct",
        route_path: "fast_path",
        thread_id: threadId,
        trigger_id: trigger.trigger_id,
        worker_id: targetWorkerIds[0],
        kind: "trigger.fast_path",
        status: "replied",
        text_preview: trigger.inline_preview,
        latency_ms: Date.now() - t0,
      });

      return {
        ok: true,
        route_path: "fast_path",
        bypassed_router: true,
        router_batches_used: 0,
        thread_id: threadId,
        trigger,
        delivered_worker_ids: targetWorkerIds,
        deliveries: workerResults,
        egress,
      };
    }

    // 4. Plane 2B Slow Path -> RouterMailbox Prefill Batching -> async startWorker
    const resolvedThreadId = threadId || generateThreadId();
    if (!threadId) {
      await this.threadStore.ensureThread({
        thread_id: resolvedThreadId,
        kind: channel === "github_pr" || channel === "im" || channel === "a2a" ? channel : "cli",
        target_agent_id: agentId,
        title: trigger.inline_preview || resolvedThreadId,
      });
      await this.threadStore.attachTrigger(resolvedThreadId, trigger.trigger_id);
      trigger.thread_id = resolvedThreadId;
    }

    return new Promise((resolve, reject) => {
      const entry = {
        agentId,
        msgId,
        traceId,
        from,
        targetAddr,
        threadId: resolvedThreadId,
        channel,
        text,
        payload,
        ephemeral,
        trigger,
        waitReply,
        timeoutMs,
        resolve,
        reject,
      };
      this._enqueueSlowPath(agentId, entry, sess.batch_window_ms, sess.max_batch_size);
    });
  }

  _enqueueSlowPath(agentId, entry, batchWindowMs, maxBatchSize) {
    if (!this.mailboxes.has(agentId)) {
      this.mailboxes.set(agentId, { queue: [], timer: null });
    }
    const mb = this.mailboxes.get(agentId);
    mb.queue.push(entry);

    if (mb.queue.length >= maxBatchSize) {
      if (mb.timer) {
        clearTimeout(mb.timer);
        mb.timer = null;
      }
      void this._flushMailbox(agentId, maxBatchSize);
      return;
    }

    if (!mb.timer) {
      mb.timer = setTimeout(() => {
        mb.timer = null;
        void this._flushMailbox(agentId, maxBatchSize);
      }, batchWindowMs);
      mb.timer.unref?.();
    }
  }

  async _flushMailbox(agentId, maxBatchSize = 8) {
    const mb = this.mailboxes.get(agentId);
    if (!mb || mb.queue.length === 0) return;

    const batch = mb.queue.splice(0, maxBatchSize);
    if (mb.queue.length > 0 && !mb.timer) {
      const sess = this.sessions.get(agentId);
      mb.timer = setTimeout(() => {
        mb.timer = null;
        void this._flushMailbox(agentId, maxBatchSize);
      }, sess?.batch_window_ms || 200);
      mb.timer.unref?.();
    }

    const batchId = `bat_${Date.now().toString(36)}_${batch.length}`;
    const sess = this.sessions.get(agentId) || (await this.ensureSession(agentId));
    sess.stats.batches_processed += 1;
    sess.stats.triggers_batched += batch.length;
    sess.stats.avg_batch_size = Number(
      (sess.stats.triggers_batched / sess.stats.batches_processed).toFixed(2),
    );
    await this._persist();

    this.broadcast({
      type: "router.batch.processed",
      agent_id: agentId,
      batch_id: batchId,
      batch_size: batch.length,
      stats: { ...sess.stats },
      timestamp: new Date().toISOString(),
    });

    await Promise.all(
      batch.map(async (item) => {
        const t0 = Date.now();
        try {
          const started = await this.startWorker(agentId, {
            threadId: item.threadId,
            trigger: item.trigger,
            text: item.text,
            payload: item.payload,
            ephemeral: item.ephemeral,
          });

          await this.store.recordTraceHop({
            msg_id: item.msgId,
            trace_id: item.traceId,
            from: item.from,
            to: item.targetAddr,
            resolved_to: `${agentId}#${started.worker.worker_id}`,
            exchange_mode: "direct",
            route_path: "slow_path",
            thread_id: item.threadId,
            trigger_id: item.trigger.trigger_id,
            worker_id: started.worker.worker_id,
            batch_id: batchId,
            batch_size: batch.length,
            kind: "trigger.batch_dispatch",
            status: "queued",
            text_preview: item.trigger.inline_preview,
          });

          if (!item.waitReply) {
            // Fire-and-forget async start() immediately resolves without waiting for Worker completion!
            started.promise.catch(() => {});
            item.resolve({
              ok: true,
              status: "started",
              route_path: "slow_path",
              batch_id: batchId,
              batch_size: batch.length,
              thread_id: item.threadId,
              worker_id: started.worker.worker_id,
              trigger: item.trigger,
              router_batches_used: 1,
            });
            return;
          }

          const report = await started.promise;
          const egress = await this.handleWorkerReport({
            agentId,
            rawText: report.text,
            channel: item.channel,
            casRef: report.casRef,
          });

          await this.store.recordTraceHop({
            msg_id: item.msgId,
            trace_id: item.traceId,
            status: "replied",
            latency_ms: Date.now() - t0,
            updated_at: new Date().toISOString(),
          });

          item.resolve({
            ok: true,
            status: "completed",
            route_path: "slow_path",
            batch_id: batchId,
            batch_size: batch.length,
            thread_id: item.threadId,
            worker_id: started.worker.worker_id,
            trigger: item.trigger,
            egress,
            router_batches_used: 1,
          });
        } catch (err) {
          item.reject(err);
        }
      }),
    );
  }

  close() {
    for (const mb of this.mailboxes.values()) {
      if (mb.timer) clearTimeout(mb.timer);
      for (const item of mb.queue) {
        item.reject(createHttpError(503, "RouterSession closing.", { code: "RouterClosed" }));
      }
      mb.queue = [];
    }
    this.mailboxes.clear();
  }
}
