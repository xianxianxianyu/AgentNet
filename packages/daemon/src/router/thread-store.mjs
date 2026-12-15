import path from "node:path";
import { createThread } from "../../../protocol/src/index.mjs";
import { createHttpError, readJsonIfExists, writeJsonAtomic } from "./router-store.mjs";

export class ThreadStore {
  constructor({ store, broadcast = null } = {}) {
    this.store = store;
    this.broadcast = typeof broadcast === "function" ? broadcast : () => {};
    this.threadsPath = path.join(store.routerDir, "threads.json");
    this.threads = new Map();
    this.stats = {
      fast_path_bypasses: 0,
      takeover_holds: 0,
    };
  }

  async init() {
    const saved = await readJsonIfExists(this.threadsPath);
    this.threads.clear();
    if (saved && Array.isArray(saved.threads)) {
      for (const raw of saved.threads) {
        if (raw && raw.thread_id) {
          this.threads.set(raw.thread_id, createThread(raw));
        }
      }
    }
    if (saved?.stats && typeof saved.stats === "object") {
      this.stats.fast_path_bypasses = Number(saved.stats.fast_path_bypasses || 0);
      this.stats.takeover_holds = Number(saved.stats.takeover_holds || 0);
    }
  }

  async _persist() {
    await writeJsonAtomic(
      this.threadsPath,
      {
        v: 1,
        stats: { ...this.stats },
        threads: Array.from(this.threads.values()),
      },
      { mode: 0o600 },
    );
  }

  get(threadId) {
    const t = this.threads.get(String(threadId || "").trim());
    return t ? { ...t, subscriber_worker_ids: [...t.subscriber_worker_ids], latest_trigger_ids: [...t.latest_trigger_ids] } : null;
  }

  list({ agentId = null, status = null } = {}) {
    const out = [];
    for (const th of this.threads.values()) {
      if (agentId && th.target_agent_id !== agentId) continue;
      if (status && th.status !== status) continue;
      out.push({
        ...th,
        subscriber_worker_ids: [...th.subscriber_worker_ids],
        latest_trigger_ids: [...th.latest_trigger_ids],
      });
    }
    out.sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")));
    return out;
  }

  getStats() {
    const all = Array.from(this.threads.values());
    return {
      total_threads: all.length,
      active_threads: all.filter((t) => t.status === "active" || t.status === "open").length,
      paused_takeover: all.filter((t) => t.takeover_by_human).length,
      fast_path_bypasses: this.stats.fast_path_bypasses,
      takeover_holds: this.stats.takeover_holds,
    };
  }

  async ensureThread({
    thread_id,
    kind = "cli",
    target_agent_id = "",
    sa_id = "",
    lead_session_id = "",
    partner_wid = "",
    route_mode = "",
    title = "",
  } = {}) {
    const id = String(thread_id || "").trim();
    const resolvedSa = String(sa_id || target_agent_id || "").trim();
    const existing = id ? this.threads.get(id) : null;
    if (existing) {
      let changed = false;
      if (target_agent_id && !existing.target_agent_id) {
        existing.target_agent_id = target_agent_id;
        changed = true;
      }
      if (resolvedSa && !existing.sa_id) {
        existing.sa_id = resolvedSa;
        changed = true;
      }
      if (lead_session_id && !existing.lead_session_id) {
        existing.lead_session_id = lead_session_id;
        changed = true;
      }
      if (partner_wid && existing.partner_wid !== partner_wid) {
        existing.partner_wid = partner_wid;
        changed = true;
      }
      if (route_mode && existing.route_mode !== route_mode) {
        existing.route_mode = route_mode;
        changed = true;
      }
      if (title && existing.title === existing.thread_id) {
        existing.title = title;
        changed = true;
      }
      if (changed) {
        existing.updated_at = new Date().toISOString();
        await this._persist();
      }
      return this.get(existing.thread_id);
    }

    const thread = createThread({
      ...(id ? { thread_id: id } : {}),
      kind,
      target_agent_id: target_agent_id || resolvedSa,
      ...(resolvedSa ? { sa_id: resolvedSa } : {}),
      ...(lead_session_id ? { lead_session_id } : {}),
      ...(partner_wid ? { partner_wid } : {}),
      ...(route_mode ? { route_mode } : {}),
      title: title || id || "Conversation Thread",
    });
    this.threads.set(thread.thread_id, thread);
    await this._persist();
    this.broadcast({
      type: "thread.created",
      thread_id: thread.thread_id,
      target_agent_id: thread.target_agent_id,
      ...(thread.sa_id ? { sa_id: thread.sa_id } : {}),
      kind: thread.kind,
      timestamp: thread.updated_at,
    });
    return this.get(thread.thread_id);
  }

  async setPartnerWid(threadId, partnerWid) {
    const th = this.threads.get(String(threadId || "").trim());
    if (!th || !partnerWid) return null;
    th.partner_wid = String(partnerWid).trim();
    th.updated_at = new Date().toISOString();
    await this._persist();
    return this.get(th.thread_id);
  }

  async attachTrigger(threadId, triggerId) {
    const th = this.threads.get(String(threadId || "").trim());
    if (!th || !triggerId) return null;
    if (!th.latest_trigger_ids.includes(triggerId)) {
      th.latest_trigger_ids.push(triggerId);
      if (th.latest_trigger_ids.length > 50) th.latest_trigger_ids.shift();
    }
    th.updated_at = new Date().toISOString();
    await this._persist();
    return this.get(th.thread_id);
  }

  async subscribe(threadId, workerId, { kind = "cli", target_agent_id = "" } = {}) {
    const wid = String(workerId || "").trim();
    if (!wid) throw createHttpError(400, "Missing worker_id.", { code: "InvalidWorkerId" });
    await this.ensureThread({ thread_id: threadId, kind, target_agent_id });
    const th = this.threads.get(String(threadId).trim());
    if (!th.subscriber_worker_ids.includes(wid)) {
      th.subscriber_worker_ids.push(wid);
    }
    if (!th.takeover_by_human && th.status === "open") {
      th.status = "active";
    }
    th.updated_at = new Date().toISOString();
    await this._persist();
    this.broadcast({
      type: "thread.subscribed",
      thread_id: th.thread_id,
      worker_id: wid,
      subscriber_worker_ids: [...th.subscriber_worker_ids],
      timestamp: th.updated_at,
    });
    return this.get(th.thread_id);
  }

  async unsubscribe(threadId, workerId) {
    const th = this.threads.get(String(threadId || "").trim());
    if (!th) throw createHttpError(404, `Thread "${threadId}" not found.`, { code: "ThreadNotFound" });
    const wid = String(workerId || "").trim();
    th.subscriber_worker_ids = th.subscriber_worker_ids.filter((id) => id !== wid);
    th.updated_at = new Date().toISOString();
    await this._persist();
    this.broadcast({
      type: "thread.unsubscribed",
      thread_id: th.thread_id,
      worker_id: wid,
      subscriber_worker_ids: [...th.subscriber_worker_ids],
      timestamp: th.updated_at,
    });
    return this.get(th.thread_id);
  }

  async unsubscribeWorkerFromAll(workerId) {
    const wid = String(workerId || "").trim();
    if (!wid) return;
    let changed = false;
    for (const th of this.threads.values()) {
      const next = th.subscriber_worker_ids.filter((id) => id !== wid);
      if (next.length !== th.subscriber_worker_ids.length) {
        th.subscriber_worker_ids = next;
        th.updated_at = new Date().toISOString();
        changed = true;
      }
    }
    if (changed) await this._persist();
  }

  async takeover(threadId, { reason = "human_takeover" } = {}) {
    const th = this.threads.get(String(threadId || "").trim());
    if (!th) throw createHttpError(404, `Thread "${threadId}" not found.`, { code: "ThreadNotFound" });
    th.takeover_by_human = true;
    th.status = "paused";
    th.updated_at = new Date().toISOString();
    await this._persist();
    this.broadcast({
      type: "thread.takeover",
      thread_id: th.thread_id,
      agent_id: th.target_agent_id,
      takeover_by_human: true,
      reason,
      timestamp: th.updated_at,
    });
    return this.get(th.thread_id);
  }

  async resume(threadId) {
    const th = this.threads.get(String(threadId || "").trim());
    if (!th) throw createHttpError(404, `Thread "${threadId}" not found.`, { code: "ThreadNotFound" });
    th.takeover_by_human = false;
    th.status = th.subscriber_worker_ids.length > 0 ? "active" : "open";
    th.updated_at = new Date().toISOString();
    await this._persist();
    this.broadcast({
      type: "thread.resumed",
      thread_id: th.thread_id,
      agent_id: th.target_agent_id,
      takeover_by_human: false,
      timestamp: th.updated_at,
    });
    return this.get(th.thread_id);
  }

  async recordFastPathBypass(threadId, workerIds = []) {
    this.stats.fast_path_bypasses += 1;
    await this._persist();
    this.broadcast({
      type: "thread.fast_path",
      thread_id: threadId,
      worker_ids: workerIds,
      timestamp: new Date().toISOString(),
    });
  }

  async recordTakeoverHold(threadId, agentId = "") {
    this.stats.takeover_holds += 1;
    await this._persist();
    this.broadcast({
      type: "thread.takeover_hold",
      thread_id: threadId,
      agent_id: agentId,
      timestamp: new Date().toISOString(),
    });
  }

  resolveFastPathTargets({ thread_id, target_agent_id = "", isExternalTenant = false, workerPool = null } = {}) {
    if (isExternalTenant) {
      return { mode: "slow_path", reason: "tenant_ephemeral", thread: null, workers: [] };
    }
    const tid = String(thread_id || "").trim();
    if (!tid) {
      return { mode: "slow_path", reason: "no_thread_id", thread: null, workers: [] };
    }
    const th = this.threads.get(tid);
    if (!th) {
      return { mode: "slow_path", reason: "thread_not_found", thread: null, workers: [] };
    }
    if (th.takeover_by_human) {
      return { mode: "held_for_takeover", reason: "human_takeover", thread: this.get(tid), workers: [] };
    }

    const activeWorkers = [];
    for (const wid of th.subscriber_worker_ids) {
      const wk = workerPool?.getWorker?.(wid);
      if (!wk) continue;
      if (target_agent_id && wk.agent_id !== target_agent_id) continue;
      if (wk.ephemeral || wk.speculative) continue;
      if (wk.status === "idle" || wk.status === "running" || wk.status === "starting") {
        activeWorkers.push(wk);
      }
    }

    if (activeWorkers.length > 0) {
      return {
        mode: "fast_path",
        reason: "subscribed_workers",
        thread: this.get(tid),
        workers: activeWorkers,
      };
    }
    return {
      mode: "slow_path",
      reason: "no_live_subscribers",
      thread: this.get(tid),
      workers: [],
    };
  }
}
