import path from "node:path";
import { createWatchdogReport } from "../../../protocol/src/index.mjs";
import { readJsonIfExists, writeJsonAtomic } from "../router/router-store.mjs";

const DEFAULT_POLICY = Object.freeze({
  max_loop_repeats: 3,
  stall_timeout_ms: 30_000,
  auto_intervene: true,
  speculative_enabled: true,
});

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export class SemanticWatchdog {
  constructor({
    store,
    workerPool,
    threadStore = null,
    overviewManager = null,
    broadcast = null,
  } = {}) {
    this.store = store;
    this.workerPool = workerPool;
    this.threadStore = threadStore;
    this.overviewManager = overviewManager;
    this.broadcast = typeof broadcast === "function" ? broadcast : () => {};
    this.statePath = path.join(store.routerDir, "watchdog.json");
    this.policy = { ...DEFAULT_POLICY };
    this.reports = [];
    this.lastTickAt = null;
    this._timer = null;
  }

  async init() {
    const saved = await readJsonIfExists(this.statePath);
    if (saved && typeof saved === "object") {
      if (saved.policy && typeof saved.policy === "object") {
        this._applyPolicyPatch(saved.policy);
      }
      if (Array.isArray(saved.reports)) {
        this.reports = saved.reports.slice(-100);
      }
      this.lastTickAt = saved.last_tick_at || null;
    } else {
      await this._persist();
    }
  }

  async _persist() {
    await writeJsonAtomic(
      this.statePath,
      {
        v: 1,
        policy: { ...this.policy },
        last_tick_at: this.lastTickAt,
        reports: this.reports.slice(-100),
      },
      { mode: 0o600 },
    );
  }

  _applyPolicyPatch(patch = {}) {
    if (patch.max_loop_repeats !== undefined) {
      this.policy.max_loop_repeats = Math.max(2, Math.min(20, Number(patch.max_loop_repeats) || 3));
    }
    if (patch.stall_timeout_ms !== undefined) {
      this.policy.stall_timeout_ms = Math.max(1000, Math.min(3600_000, Number(patch.stall_timeout_ms) || 30_000));
    }
    if (typeof patch.auto_intervene === "boolean") {
      this.policy.auto_intervene = patch.auto_intervene;
    }
    if (typeof patch.speculative_enabled === "boolean") {
      this.policy.speculative_enabled = patch.speculative_enabled;
    }
  }

  startLoop({ intervalMs = 15_000 } = {}) {
    if (this._timer) return;
    this._timer = setInterval(() => {
      void this.tick().catch(() => {});
    }, Math.max(2000, Number(intervalMs) || 15_000));
    this._timer.unref?.();
  }

  _classifyWorkerHealth(worker, nowMs) {
    const stepLog = Array.isArray(worker.step_log) ? worker.step_log : [];
    const errorCounts = new Map();
    for (const s of stepLog) {
      if (s?.status === "error" && s?.signature) {
        errorCounts.set(s.signature, (errorCounts.get(s.signature) || 0) + 1);
      }
    }
    let maxRepeatErr = Number(worker.loop_error_count || 0);
    let loopSig = worker.last_error || "";
    for (const [sig, cnt] of errorCounts.entries()) {
      if (cnt > maxRepeatErr) {
        maxRepeatErr = cnt;
        loopSig = sig;
      }
    }

    if (maxRepeatErr >= this.policy.max_loop_repeats) {
      return {
        health_state: "looping",
        diagnosis: `Worker repeated failing signature "${loopSig}" ${maxRepeatErr} times (threshold ${this.policy.max_loop_repeats})`,
        recommended_action: worker.speculative ? "discard_speculative" : "stop_and_escalate",
      };
    }

    if (worker.goal_drift) {
      return {
        health_state: "drifted",
        diagnosis: worker.last_error || "Worker execution drifted outside Thread objective",
        recommended_action: "stop_and_escalate",
      };
    }

    if (worker.status === "running") {
      if (worker.pid && !isPidAlive(worker.pid)) {
        return {
          health_state: "crashed",
          diagnosis: `Worker PID ${worker.pid} disappeared unexpectedly while running`,
          recommended_action: "stop_and_escalate",
        };
      }
      const hbMs = worker.last_heartbeat_at ? Date.parse(worker.last_heartbeat_at) : NaN;
      if (Number.isFinite(hbMs) && nowMs - hbMs > this.policy.stall_timeout_ms) {
        return {
          health_state: "stalled",
          diagnosis: `No worker heartbeat for ${Math.round((nowMs - hbMs) / 1000)}s (limit ${Math.round(this.policy.stall_timeout_ms / 1000)}s)`,
          recommended_action: "stop_and_escalate",
        };
      }
      return {
        health_state: "progressing",
        diagnosis: `Worker advancing normally (turns=${worker.turn_count || 0})`,
        recommended_action: "none",
      };
    }

    return {
      health_state: "healthy",
      diagnosis: `Worker state "${worker.status}" nominal`,
      recommended_action: "none",
    };
  }

  async tick({ nowMs = Date.now() } = {}) {
    const workers = this.workerPool?.listWorkers?.() || [];
    const newReports = [];
    let interventions = 0;

    for (const w of workers) {
      if (["stopped", "discarded", "taken_over", "succeeded"].includes(w.status)) continue;
      // Do not repeatedly intervene on a worker already failed & handled unless it is still looping
      const hasPriorIntervention = this.reports.some(
        (r) => r.worker_id === w.worker_id && r.action_taken !== "none" && w.status === "failed",
      );
      if (hasPriorIntervention) continue;

      const assessment = this._classifyWorkerHealth(w, nowMs);
      let actionTaken = "none";

      if (assessment.recommended_action !== "none" && this.policy.auto_intervene) {
        if (assessment.recommended_action === "discard_speculative") {
          actionTaken = "discard_speculative";
          await this.workerPool.stopWorker(w.worker_id, {
            status: "stopped",
            reason: `watchdog_${assessment.health_state}`,
          }).catch(() => {});
        } else {
          actionTaken = "stop_and_escalate";
          await this.workerPool.stopWorker(w.worker_id, {
            status: "stopped",
            reason: `watchdog_${assessment.health_state}`,
          }).catch(() => {});
        }
        interventions += 1;

        await this.store.recordTraceHop({
          msg_id: `wd_hop_${Date.now().toString(36)}_${w.worker_id}`,
          trace_id: `trc_wd_${w.agent_id}`,
          from: "watchdog",
          to: w.agent_id,
          resolved_to: `${w.agent_id}#${w.worker_id}`,
          exchange_mode: "direct",
          route_path: "watchdog_intervention",
          thread_id: w.thread_id || null,
          worker_id: w.worker_id,
          kind: "watchdog.intervention",
          status: "failed",
          error_code: "WatchdogIntervention",
          error: assessment.diagnosis,
          text_preview: `[${assessment.health_state}] ${assessment.diagnosis}`,
        });
      }

      const report = createWatchdogReport({
        agent_id: w.agent_id,
        worker_id: w.worker_id,
        thread_id: w.thread_id,
        health_state: assessment.health_state,
        diagnosis: assessment.diagnosis,
        recommended_action: assessment.recommended_action,
        action_taken: actionTaken,
      });
      this.reports.push(report);
      if (this.reports.length > 100) this.reports.shift();
      newReports.push(report);

      this.broadcast({
        type: "watchdog.report",
        report,
        timestamp: report.checked_at,
      });
    }

    this.lastTickAt = new Date(nowMs).toISOString();
    await this._persist();

    return {
      ok: true,
      checked_at: this.lastTickAt,
      inspected_workers: workers.length,
      interventions,
      reports: newReports,
      policy: { ...this.policy },
    };
  }

  getStatus() {
    const latest = this.reports[this.reports.length - 1] || null;
    const recentInterventions = this.reports.filter((r) => r.action_taken && r.action_taken !== "none");
    const activeBad = this.reports.slice(-10).find((r) => ["looping", "drifted", "stalled", "crashed"].includes(r.health_state));
    return {
      ok: true,
      health_state: activeBad ? activeBad.health_state : "healthy",
      last_tick_at: this.lastTickAt,
      policy: { ...this.policy },
      report_count: this.reports.length,
      intervention_count: recentInterventions.length,
      latest_report: latest,
      recent_reports: this.reports.slice(-15).reverse(),
    };
  }

  async ask({ question = "", policy_patch = null } = {}) {
    const q = String(question || "").trim();
    const policyUpdated = Boolean(policy_patch && typeof policy_patch === "object" && Object.keys(policy_patch).length > 0);
    if (policyUpdated) {
      this._applyPolicyPatch(policy_patch);
      await this._persist();
      this.broadcast({
        type: "watchdog.policy.updated",
        policy: { ...this.policy },
        timestamp: new Date().toISOString(),
      });
    }

    // Run a quick non-empty diagnostic inspection if workers exist
    const workers = this.workerPool?.listWorkers?.() || [];
    const threads = this.threadStore?.list?.() || [];
    const interventions = this.reports.filter((r) => r.action_taken && r.action_taken !== "none");
    const latestBad = [...this.reports].reverse().find((r) => r.health_state !== "healthy" && r.health_state !== "progressing");

    const parts = [];
    parts.push(`Watchdog Control Loop active (${workers.length} tracked workers, ${threads.length} threads).`);
    if (latestBad) {
      parts.push(
        `Latest anomaly: [${latestBad.health_state}] on ${latestBad.agent_id}/${latestBad.worker_id || "-"} — ${latestBad.diagnosis} (action=${latestBad.action_taken}).`,
      );
    } else {
      parts.push("All inspected workers and threads are currently healthy.");
    }
    if (policyUpdated) {
      parts.push(
        `Applied live policy update without restarting daemon: max_loop_repeats=${this.policy.max_loop_repeats}, stall_timeout_ms=${this.policy.stall_timeout_ms}, speculative_enabled=${this.policy.speculative_enabled}, auto_intervene=${this.policy.auto_intervene}.`,
      );
    }
    if (/speculative|投机|loop|循环|why|原因/i.test(q)) {
      parts.push(
        `Current thresholds: max_loop_repeats=${this.policy.max_loop_repeats}, stall_timeout_ms=${this.policy.stall_timeout_ms}, speculative=${this.policy.speculative_enabled ? "enabled" : "disabled"}.`,
      );
    }

    const answer = parts.join(" ");
    this.broadcast({
      type: "watchdog.asked",
      question: q,
      answer,
      policy_updated: policyUpdated,
      timestamp: new Date().toISOString(),
    });

    return {
      ok: true,
      question: q,
      answer,
      policy_updated: policyUpdated,
      policy: { ...this.policy },
      intervention_count: interventions.length,
      recent_reports: this.reports.slice(-10).reverse(),
    };
  }

  close() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }
}
