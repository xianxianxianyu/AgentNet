import { execFile } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  DEFAULT_MODEL_ROUTES,
  DEFAULT_URL,
  DSH_ROLE_PRESETS,
  ENV_VARS,
  buildInlinePreview,
  createWorkerSessionRecord,
  generateWorkerId,
} from "../../../protocol/src/index.mjs";
import { createHttpError, ensurePrivateDir, readJsonIfExists, writeJsonAtomic } from "../router/router-store.mjs";
import { DshHandLayerFsManager } from "./dsh-hand-layerfs.mjs";
import { scrubBrainCredentialsEnv } from "./dsh-oauth-bridge.mjs";
import { parseModelRoute, runCliTurn } from "./dsh-runtime.mjs";
import { GitWorktreeSandboxDriver, LayerFsSandboxDriver } from "./sandbox-driver.mjs";

const DEFAULT_MAX_CONCURRENT_WORKERS = 4;

export class WorkerPool {
  constructor({
    store,
    authGate = null,
    supervisor = null,
    threadStore = null,
    refGraph = null,
    overviewManager = null,
    dshKernel = null,
    handManager = null,
    maxConcurrentPerAgent = DEFAULT_MAX_CONCURRENT_WORKERS,
    broadcast = null,
  } = {}) {
    this.store = store;
    this.authGate = authGate;
    this.supervisor = supervisor;
    this.threadStore = threadStore;
    this.refGraph = refGraph;
    this.overviewManager = overviewManager;
    this.dshKernel = dshKernel;
    this.handManager =
      handManager ||
      new DshHandLayerFsManager({
        store,
        broadcast,
      });
    this.maxConcurrentPerAgent = Math.max(1, Number(maxConcurrentPerAgent) || DEFAULT_MAX_CONCURRENT_WORKERS);
    this.broadcast = typeof broadcast === "function" ? broadcast : () => {};
    this.workersPath = path.join(store.routerDir, "workers.json");
    this.workers = new Map();
    this.activePromises = new Map();
    this.bgTruth = null;
  }

  setBgTruth(bgTruth) {
    this.bgTruth = bgTruth;
  }

  async init() {
    if (this.handManager) await this.handManager.init();
    const saved = await readJsonIfExists(this.workersPath);
    this.workers.clear();
    if (saved && Array.isArray(saved.workers)) {
      for (const raw of saved.workers) {
        if (raw && raw.worker_id) {
          this.workers.set(raw.worker_id, raw);
        }
      }
    }
  }

  async _persist() {
    const compact = Array.from(this.workers.values()).slice(-200);
    await writeJsonAtomic(this.workersPath, { v: 1, workers: compact }, { mode: 0o600 });
  }

  getWorker(workerId) {
    const w = this.workers.get(String(workerId || "").trim());
    return w ? { ...w } : null;
  }

  listWorkers({ agentId = null, status = null, threadId = null } = {}) {
    const out = [];
    for (const w of this.workers.values()) {
      if (agentId && w.agent_id !== agentId) continue;
      if (status && w.status !== status) continue;
      if (threadId && w.thread_id !== threadId) continue;
      out.push({ ...w });
    }
    out.sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")));
    return out;
  }

  getStats() {
    const all = Array.from(this.workers.values());
    return {
      total: all.length,
      running: all.filter((w) => w.status === "running" || w.status === "starting").length,
      idle: all.filter((w) => w.status === "idle").length,
      speculative_promoted: all.filter((w) => w.speculative && w.status === "succeeded").length,
      speculative_discarded: all.filter((w) => w.speculative && w.status === "discarded").length,
      stopped: all.filter((w) => w.status === "stopped" || w.status === "taken_over").length,
    };
  }

  _buildCleanWorkerEnv(agentId, workerId, threadId) {
    const clean = scrubBrainCredentialsEnv(process.env, { preserveAgentToken: false });
    clean[ENV_VARS.HOME] = this.store.agentnetHome;
    clean[ENV_VARS.AGENT_ID] = agentId;
    clean[ENV_VARS.ROLE] = "worker";
    clean[ENV_VARS.URL] = this.supervisor?.routerUrl || DEFAULT_URL;
    clean.AGENTNET_WORKER_ID = workerId;
    if (threadId) clean[ENV_VARS.THREAD_ID] = threadId;
    return clean;
  }

  async _executeTurnInWorker({ worker, manifest, promptText, payload = {}, workspaceDir }) {
    const delayMs = Number(payload?.delay_ms || 0);
    if (delayMs > 0) {
      await new Promise((r) => setTimeout(r, Math.min(delayMs, 10_000)));
    }

    if (worker.status === "stopped" || worker.status === "taken_over" || worker.status === "discarded") {
      throw createHttpError(409, `Worker "${worker.worker_id}" was stopped before completion.`, {
        code: "WorkerStopped",
      });
    }

    worker.step_log = Array.isArray(worker.step_log) ? worker.step_log : [];

    // Mock / deterministic worker execution for test suites & offline demos
    const driver = String(manifest?.cli?.driver || worker.cli_driver || "mock").toLowerCase();
    if (driver === "mock" || payload?.mock_action || !manifest?.cli?.bin) {
      const action = String(payload?.mock_action || "").trim();

      if (action === "error_loop") {
        const repeats = Math.max(1, Number(payload?.repeats || 3));
        const msg = String(payload?.error_message || "ECONNREFUSED 127.0.0.1:9999");
        for (let i = 0; i < repeats; i += 1) {
          worker.step_log.push({ ts: new Date().toISOString(), status: "error", signature: msg });
        }
        worker.loop_error_count = repeats;
        worker.last_error = msg;
        throw new Error(msg);
      }

      if (action === "goal_drift") {
        worker.goal_drift = true;
        worker.last_error = "Worker wandered outside target scope";
        worker.step_log.push({ ts: new Date().toISOString(), status: "drifted", signature: "off_target" });
        return {
          text: `Drifted outside goal: ${promptText}`,
          tokensUsed: 95,
          toolUsed: "terminal",
        };
      }

      if (action === "stall") {
        worker.last_heartbeat_at = new Date(Date.now() - 120_000).toISOString();
        return { text: "Waiting on stalled operation", tokensUsed: 15, toolUsed: "terminal" };
      }

      // Apply file patches if supplied (used in speculative CoW tests)
      if (payload?.patch_files && typeof payload.patch_files === "object") {
        for (const [relPath, content] of Object.entries(payload.patch_files)) {
          const safeRel = String(relPath).replace(/^\/+/, "");
          const dest = path.resolve(workspaceDir, safeRel);
          if (dest !== workspaceDir && dest.startsWith(`${workspaceDir}${path.sep}`)) {
            await mkdir(path.dirname(dest), { recursive: true });
            await writeFile(dest, String(content), "utf8");
          }
        }
      }

      if (action === "fail") {
        throw new Error(String(payload?.fail_message || "Simulated worker failure"));
      }

      if (action === "sum" && Array.isArray(payload?.numbers)) {
        const total = payload.numbers.reduce((a, b) => a + Number(b || 0), 0);
        return {
          text: JSON.stringify({
            ok: true,
            worker_id: worker.worker_id,
            agent_id: worker.agent_id,
            thread_id: worker.thread_id,
            sum: total,
          }),
          tokensUsed: 42,
          toolUsed: "terminal",
        };
      }

      if (action === "echo_env") {
        const cleanEnv = this._buildCleanWorkerEnv(worker.agent_id, worker.worker_id, worker.thread_id);
        return {
          text: JSON.stringify({
            ok: true,
            worker_id: worker.worker_id,
            has_admin_token: Boolean(cleanEnv[ENV_VARS.ADMIN_TOKEN] || cleanEnv[ENV_VARS.DAEMON_TOKEN]),
            role: cleanEnv[ENV_VARS.ROLE],
          }),
          tokensUsed: 25,
          toolUsed: "terminal",
        };
      }

      const turnNum = Number(worker.turn_count || 0) + 1;
      worker.step_log.push({ ts: new Date().toISOString(), status: "ok", signature: `turn_${turnNum}` });
      return {
        text:
          typeof payload?.reply_text === "string"
            ? payload.reply_text
            : `[${worker.agent_id}/${worker.worker_id}] processed on ${worker.sandbox_driver} (thread=${worker.thread_id || "-"}, turn=${turnNum}): ${String(promptText).slice(0, 120)}`,
        tokensUsed: Math.max(30, Math.min(600, Math.round(String(promptText).length * 1.4))),
        toolUsed: payload?.tool || "terminal",
      };
    }

    // Real CLI driver invocation in isolated workspace
    const cleanEnv = this._buildCleanWorkerEnv(worker.agent_id, worker.worker_id, worker.thread_id);
    const cliRes = await runCliTurn({
      agent: manifest,
      agentDir: this.store.getAgentDir(worker.agent_id),
      sandboxPath: workspaceDir,
      envelope: { ephemeral_session: Boolean(worker.ephemeral) },
      promptText,
      sessionState: { cli_session_id: worker.cli_session_id || null },
      env: cleanEnv,
      providerPatchPath: this.dshKernel?.getProviderPatchPath?.() || null,
    });
    if (cliRes?.nextSessionId) worker.cli_session_id = cliRes.nextSessionId;
    return {
      text: cliRes?.finalText || "",
      tokensUsed: Number(cliRes?.usage?.output_tokens || 80),
      toolUsed: "terminal",
    };
  }

  async createAndRunWorker({
    agentId,
    threadId = null,
    trigger = null,
    text = "",
    payload = {},
    role = "primary",
    sandboxDriver = null,
    ephemeral = false,
    speculative = false,
    onComplete = null,
  } = {}) {
    const manifest = await this.store.readAgentOrSuperAgentManifest(agentId);
    if (!manifest) {
      throw createHttpError(404, `Agent "${agentId}" not found.`, { code: "AgentNotFound" });
    }

    const activeCount = Array.from(this.workers.values()).filter(
      (w) => w.agent_id === agentId && (w.status === "running" || w.status === "starting"),
    ).length;
    const limit = Number(manifest.lifecycle?.max_concurrent_workers || this.maxConcurrentPerAgent);
    if (activeCount >= limit) {
      throw createHttpError(
        429,
        `WorkerPoolSaturated: agent "${agentId}" already has ${activeCount}/${limit} active concurrent workers.`,
        { code: "WorkerPoolSaturated" },
      );
    }

    const workerId = generateWorkerId();
    const agentDir = this.store.getAgentDir(agentId);
    const resolvedDriver = sandboxDriver || (speculative ? "layerfs" : manifest.sandbox?.driver || "dir");
    const workerRoot = path.join(agentDir, "workers", workerId);
    const workspacePath = path.join(workerRoot, "workspace");
    await ensurePrivateDir(workerRoot);
    await ensurePrivateDir(workspacePath);

    let branchRef = null;
    let gitDriver = null;
    if (resolvedDriver === "git-worktree" && manifest.sandbox?.repo_dir) {
      gitDriver = new GitWorktreeSandboxDriver({
        agentDir: workerRoot,
        manifest: {
          ...manifest,
          sandbox: { ...manifest.sandbox, worktree_root: path.join(workerRoot, "worktrees") },
        },
      });
      const m = await gitDriver.mount({ agentId: `${agentId}-${workerId}`, epoch: Date.now() });
      branchRef = m.branch;
    }

    const preset = manifest.agent_preset || (DSH_ROLE_PRESETS.includes(agentId) ? agentId : "coder");
    const modelRoute = manifest.model_route || DEFAULT_MODEL_ROUTES[preset] || DEFAULT_MODEL_ROUTES.coder;

    const record = createWorkerSessionRecord({
      worker_id: workerId,
      wid: workerId,
      session_id: workerId,
      agent_id: agentId,
      thread_id: threadId,
      preset,
      model_route: modelRoute,
      role: ephemeral ? "primary" : speculative ? "speculative" : role,
      cli_driver: manifest.cli?.driver || "dsh",
      sandbox_driver: resolvedDriver,
      hand_driver: resolvedDriver === "git-worktree" ? "git-worktree" : resolvedDriver === "layerfs" ? "layerfs" : "sandbox-dir",
      speculative,
      ephemeral,
      pid: process.pid,
      status: "running",
      workspace_path: gitDriver?.mountPath || workspacePath,
      branch_or_layer_ref: branchRef,
      intent: buildInlinePreview(text, 50),
      spill_locator: trigger?.spill_locator || null,
    });
    record.turn_count = 0;
    record.step_log = [];
    record.deliveries = 1;
    record.loop_error_count = 0;

    if (this.dshKernel && !ephemeral) {
      await this.dshKernel.createSession({
        wid: workerId,
        agentId,
        preset,
        modelRoute,
        intent: text,
        handDriver: record.hand_driver,
      });
    }

    this.workers.set(workerId, record);
    await this._persist();

    if (this.threadStore && threadId && !speculative && !ephemeral) {
      await this.threadStore.subscribe(threadId, workerId, { target_agent_id: agentId });
    }
    if (this.refGraph && threadId && !ephemeral) {
      await this.refGraph.linkThreadAndWorker({
        threadId,
        workerId,
        agentId,
        triggerId: trigger?.trigger_id || null,
      });
    }

    this.broadcast({
      type: "worker.started",
      worker_id: workerId,
      agent_id: agentId,
      thread_id: threadId,
      speculative,
      ephemeral,
      sandbox_driver: resolvedDriver,
      timestamp: record.started_at,
    });

    const runPromise = (async () => {
      try {
        if (this.overviewManager && !ephemeral) {
          await this.overviewManager.recordToolActivity(agentId, {
            tool: payload?.tool || (speculative ? "layerfs" : "terminal"),
            active: true,
            title: payload?.task_title || `Worker ${workerId} (${threadId || "task"})`,
            subtitle: buildInlinePreview(text, 64),
          });
        }

        const out = await this._executeTurnInWorker({
          worker: record,
          manifest,
          promptText: text,
          payload,
          workspaceDir: record.workspace_path,
        });

        record.turn_count = Number(record.turn_count || 0) + 1;
        record.last_heartbeat_at = new Date().toISOString();
        record.updated_at = record.last_heartbeat_at;
        record.summary = buildInlinePreview(out.text, 160);
        record.output_preview = buildInlinePreview(out.text, 120);

        if (ephemeral || speculative) {
          record.status = "succeeded";
        } else if (record.status !== "stopped" && record.status !== "taken_over") {
          record.status = "idle";
        }
        await this._persist();

        if (this.dshKernel && !ephemeral) {
          await this.dshKernel.appendEvent(workerId, {
            surface: "current",
            role: "assistant",
            kind: "message",
            text: out.text,
            extraTokens: Number(out.tokensUsed || 0),
          });
          await this.dshKernel.updateStatus(workerId, record.status);
        }

        let casRef = null;
        if (this.refGraph && !ephemeral) {
          casRef = await this.refGraph.spillOutputAndLink({
            workerId,
            threadId,
            agentId,
            text: out.text,
            triggerId: trigger?.trigger_id || null,
          });
        }

        if (this.overviewManager && !ephemeral) {
          await this.overviewManager.completeTask(agentId, {
            tokens_delta: out.tokensUsed || 60,
          });
        }

        if (ephemeral) {
          await rm(workerRoot, { recursive: true, force: true }).catch(() => {});
        } else if (gitDriver) {
          await gitDriver.unmount().catch(() => {});
        }

        const report = {
          worker: this.getWorker(workerId),
          text: out.text,
          tokensUsed: out.tokensUsed,
          casRef,
        };
        if (typeof onComplete === "function") {
          await onComplete(null, report);
        }
        return report;
      } catch (err) {
        record.updated_at = new Date().toISOString();
        if (record.status !== "stopped" && record.status !== "taken_over" && record.status !== "discarded") {
          record.status = "failed";
        }
        record.last_error = err?.message || String(err);
        record.summary = buildInlinePreview(record.last_error, 160);
        await this._persist();
        if (typeof onComplete === "function") {
          await onComplete(err, { worker: this.getWorker(workerId) });
        }
        throw err;
      } finally {
        this.activePromises.delete(workerId);
      }
    })();

    this.activePromises.set(workerId, runPromise);
    return {
      worker: this.getWorker(workerId),
      promise: runPromise,
    };
  }

  async deliverFastPath({
    workers = [],
    trigger = null,
    thread = null,
    text = "",
    payload = {},
  } = {}) {
    const results = await Promise.all(
      workers.map(async (wkMeta) => {
        const w = this.workers.get(wkMeta.worker_id);
        if (!w) return null;
        const manifest = await this.store.readAgentOrSuperAgentManifest(w.agent_id);
        if (!manifest) return null;

        w.status = "running";
        w.deliveries = Number(w.deliveries || 0) + 1;
        w.last_heartbeat_at = new Date().toISOString();
        w.updated_at = w.last_heartbeat_at;
        await this._persist();

        try {
          const out = await this._executeTurnInWorker({
            worker: w,
            manifest,
            promptText: text,
            payload,
            workspaceDir: w.workspace_path,
          });
          w.turn_count = Number(w.turn_count || 0) + 1;
          w.status = w.status === "stopped" || w.status === "taken_over" ? w.status : "idle";
          w.last_heartbeat_at = new Date().toISOString();
          w.updated_at = w.last_heartbeat_at;
          w.summary = buildInlinePreview(out.text, 160);
          w.output_preview = buildInlinePreview(out.text, 120);
          await this._persist();

          let casRef = null;
          if (this.refGraph) {
            casRef = await this.refGraph.spillOutputAndLink({
              workerId: w.worker_id,
              threadId: thread?.thread_id || w.thread_id,
              agentId: w.agent_id,
              text: out.text,
              triggerId: trigger?.trigger_id || null,
            });
          }

          return {
            worker_id: w.worker_id,
            agent_id: w.agent_id,
            text: out.text,
            casRef,
            turn_count: w.turn_count,
          };
        } catch (err) {
          w.status = "failed";
          w.last_error = err?.message || String(err);
          w.updated_at = new Date().toISOString();
          await this._persist();
          return {
            worker_id: w.worker_id,
            agent_id: w.agent_id,
            error: w.last_error,
          };
        }
      }),
    );
    return results.filter(Boolean);
  }

  async spawnWhiteBoxWorker({
    agentId = "",
    preset = "coder",
    modelRoute = null,
    prompt = "",
    intent = "",
    threadId = null,
    parentSessionId = null,
    references = [],
    forkHandFrom = null,
    baseDir = null,
    handDriver = null,
    trigger = null,
    payload = {},
    runTurn = true,
  } = {}) {
    if (!this.dshKernel) {
      throw createHttpError(500, "DshSessionKernel is not initialized.", { code: "InternalError" });
    }
    const cleanPreset = String(preset || "coder").trim().toLowerCase();
    const resolvedAgentId = String(agentId || cleanPreset || "coder").trim();
    const manifest = await this.store.readAgentOrSuperAgentManifest(resolvedAgentId).catch(() => null);

    const effectiveIntent = String(intent || prompt || trigger?.inline_preview || `${cleanPreset} task`);
    const resolvedBaseDir =
      baseDir || manifest?.sandbox?.repo_dir || manifest?.sandbox?.workspace_dir || null;

    const session = await this.dshKernel.createSession({
      agentId: resolvedAgentId,
      parentSessionId: parentSessionId || null,
      preset: cleanPreset,
      modelRoute: modelRoute || manifest?.model_route || null,
      references,
      title: buildInlinePreview(effectiveIntent, 100),
      intent: effectiveIntent,
      handDriver: handDriver || (forkHandFrom ? this.handManager.getHand(forkHandFrom)?.driver : null) || "sandbox-dir",
      continuable: true,
    });

    const wid = session.wid;
    let hand = null;
    if (forkHandFrom) {
      hand = await this.handManager.forkHand(forkHandFrom, wid, { agentId: resolvedAgentId });
    } else {
      hand = await this.handManager.createHand({
        wid,
        agentId: resolvedAgentId,
        baseDir: resolvedBaseDir,
        preferredDriver: handDriver || manifest?.sandbox?.driver || null,
      });
    }

    const record = createWorkerSessionRecord({
      worker_id: wid,
      wid,
      session_id: wid,
      parent_session_id: parentSessionId || null,
      agent_id: resolvedAgentId,
      thread_id: threadId,
      preset: session.preset,
      model_route: session.model_route,
      role: cleanPreset,
      cli_driver: manifest?.cli?.driver || "dsh",
      sandbox_driver: hand.driver,
      hand_driver: hand.driver,
      continuable: true,
      references: [...(session.references || [])],
      pid: process.pid,
      status: runTurn && prompt ? "running" : "idle",
      workspace_path: hand.workspace_path,
      branch_or_layer_ref: hand.branch,
      intent: buildInlinePreview(effectiveIntent, 50),
      spill_locator: trigger?.spill_locator || session.spills?.[0] || null,
    });
    const bgPrefix = this.bgTruth ? await this.bgTruth.renderPrefix(resolvedAgentId).catch(() => null) : null;

    record.step_log = [];
    record.sa_id = resolvedAgentId;
    record.activation_count = runTurn && prompt ? 1 : 0;
    record.stop_reason = null;
    record.steps_last_activation = 0;
    record.bg_epoch = bgPrefix?.epoch ?? null;
    record.bg_prefix_sha256 = bgPrefix?.prefixSha256 ?? null;
    record.bg_prefix_bytes = bgPrefix?.prefixBytes ?? 0;
    this.workers.set(wid, record);

    if (bgPrefix?.prefixText && this.dshKernel) {
      await this.dshKernel
        .appendEvent(wid, {
          surface: "current",
          role: "system",
          kind: "bg.prefix",
          text: bgPrefix.prefixText,
          meta: {
            sa_id: resolvedAgentId,
            bg_epoch: bgPrefix.epoch,
            bg_prefix_sha256: bgPrefix.prefixSha256,
            bg_prefix_bytes: bgPrefix.prefixBytes,
            delta_count: bgPrefix.deltaCount,
            forked_from: forkHandFrom || null,
          },
          applySpill: false,
        })
        .catch(() => {});
    }

    if (this.refGraph) {
      await this.refGraph.linkWorkerReferences(wid, references, {
        agentId: resolvedAgentId,
        preset: session.preset,
        intent: effectiveIntent,
      });
      if (threadId) {
        await this.refGraph.linkThreadAndWorker({
          threadId,
          workerId: wid,
          agentId: resolvedAgentId,
          triggerId: trigger?.trigger_id || null,
        });
      }
    }

    if (runTurn && prompt) {
      await this.dshKernel.appendEvent(wid, {
        surface: "log-only",
        role: "system",
        kind: "tool.dispatch",
        tool: "subagent",
        text: `Dispatched continuable session ${wid} (${session.preset}) on ${hand.driver}`,
        applySpill: false,
      });
      const parsedRoute = parseModelRoute(session.model_route, DEFAULT_MODEL_ROUTES[session.preset] || DEFAULT_MODEL_ROUTES.coder);
      const effectiveWorkerPrompt = bgPrefix?.prefixText
        ? `${bgPrefix.prefixText}\n\n[Delegated Brief]\n${prompt}`
        : prompt;
      const out = await this._executeTurnInWorker({
        worker: record,
        manifest: manifest || {
          agent_id: resolvedAgentId,
          agent_preset: session.preset,
          model_route: parsedRoute.route,
          cli: { driver: "dsh", model: parsedRoute.model, offline: true },
        },
        promptText: effectiveWorkerPrompt,
        payload,
        workspaceDir: hand.workspace_path,
      });
      record.turn_count = Number(record.turn_count || 0) + 1;
      record.status = "idle";
      record.updated_at = new Date().toISOString();
      record.last_heartbeat_at = record.updated_at;
      record.summary = buildInlinePreview(out.text, 160);
      record.output_preview = buildInlinePreview(out.text, 120);
      await this.dshKernel.appendEvent(wid, {
        surface: "current",
        role: "assistant",
        kind: "message",
        text: out.text,
        extraTokens: Number(out.tokensUsed || 0),
      });
      await this.dshKernel.updateStatus(wid, "idle");
    }

    await this._persist();
    this.broadcast({
      type: "worker.started",
      worker_id: wid,
      wid,
      agent_id: resolvedAgentId,
      preset: session.preset,
      model_route: session.model_route,
      hand_driver: hand.driver,
      timestamp: new Date().toISOString(),
    });
    return {
      ok: true,
      wid,
      worker: this.getWorker(wid),
      pulse: await this.getWorkerPulse(wid),
    };
  }

  async recordPartnerActivation(wid, patch = {}) {
    const cleanWid = String(wid || "").trim();
    const record = this.workers.get(cleanWid);
    const now = new Date().toISOString();
    if (record) {
      if (patch.status !== undefined) record.status = String(patch.status);
      if (patch.activation_count !== undefined) record.activation_count = Number(patch.activation_count);
      if (patch.stop_reason !== undefined) record.stop_reason = patch.stop_reason;
      if (patch.steps_last_activation !== undefined) {
        record.steps_last_activation = Number(patch.steps_last_activation || 0);
      }
      if (patch.turn_count !== undefined) record.turn_count = Number(patch.turn_count || 0);
      else if (patch.status === "idle" || patch.status === "interrupted") {
        record.turn_count = Number(record.turn_count || 0) + 1;
      }
      if (patch.model_route) record.model_route = String(patch.model_route);
      if (patch.usage !== undefined) record.usage = patch.usage;
      if (patch.summary !== undefined) record.summary = String(patch.summary);
      record.updated_at = now;
      record.last_heartbeat_at = now;
      await this._persist();
    }
    if (patch.status && this.dshKernel?.getSession(cleanWid)) {
      await this.dshKernel.updateStatus(cleanWid, String(patch.status)).catch(() => {});
    }
    return record ? { ...record } : null;
  }

  async getWorkerPulse(wid) {
    const cleanWid = String(wid || "").trim();
    const record = this.workers.get(cleanWid);
    const brain = this.dshKernel?.getBrainPulse(cleanWid) || null;
    if (!record && !brain) {
      throw createHttpError(404, `Worker "${cleanWid}" not found.`, { code: "WorkerNotFound" });
    }
    const changesInfo = await this.handManager.listChanges(cleanWid).catch(() => null);
    const handMeta = this.handManager.getHand(cleanWid);
    let intentStr = buildInlinePreview(record?.intent || brain?.wid || record?.summary || "", 50);
    const parsedRoute = parseModelRoute(
      brain?.model_route || record?.model_route,
      DEFAULT_MODEL_ROUTES[brain?.preset || record?.preset || "coder"] || DEFAULT_MODEL_ROUTES.coder,
    );
    const stopReason = record?.stop_reason || null;
    const activationCount = Number(record?.activation_count ?? (brain?.turns ? brain.turns : 0));
    const saId = record?.sa_id || record?.agent_id || brain?.agent_id || "";
    const buildPulseObj = (intentText) => ({
      ok: true,
      wid: cleanWid,
      session_id: cleanWid,
      parent_session_id: brain?.parent_session_id || record?.parent_session_id || null,
      sa_id: saId,
      agent_id: record?.agent_id || brain?.agent_id || "",
      intent: intentText,
      activation_count: activationCount,
      stop_reason: stopReason,
      brain: {
        preset: brain?.preset || record?.preset || "coder",
        model_route: parsedRoute.route,
        model: brain?.model || parsedRoute.model,
        provider: brain?.provider || parsedRoute.provider,
        status: brain?.status || record?.status || "idle",
        turns: Number(brain?.turns ?? record?.turn_count ?? 0),
        steps: Number(record?.steps_last_activation ?? brain?.steps ?? 0),
        tokens: Number(brain?.tokens ?? 0),
        continuable: true,
      },
      hand: {
        driver: handMeta?.driver || record?.hand_driver || record?.sandbox_driver || "sandbox-dir",
        changes: Number(changesInfo?.count ?? changesInfo?.change_count ?? 0),
      },
    });
    let pulse = buildPulseObj(intentStr);
    while (Buffer.byteLength(JSON.stringify(pulse), "utf8") >= 1024 && intentStr.length > 0) {
      intentStr = intentStr.slice(0, Math.max(0, intentStr.length - 8));
      pulse = buildPulseObj(intentStr);
    }
    return pulse;
  }

  async steerWorker(wid, { text = "", mode = "steer" } = {}) {
    const cleanWid = String(wid || "").trim();
    if (!this.dshKernel) {
      throw createHttpError(500, "DshSessionKernel is not initialized.", { code: "InternalError" });
    }
    const res = await this.dshKernel.steerSession(cleanWid, { text, mode });
    const record = this.workers.get(cleanWid);
    if (record) {
      record.updated_at = new Date().toISOString();
      record.summary = buildInlinePreview(`Steered: ${text}`, 120);
      await this._persist();
    }
    return res;
  }

  async switchWorkerModel(wid, { modelRoute = null, provider = null, model = null } = {}) {
    const cleanWid = String(wid || "").trim();
    if (!this.dshKernel) {
      throw createHttpError(500, "DshSessionKernel is not initialized.", { code: "InternalError" });
    }
    const res = await this.dshKernel.switchModel(cleanWid, { modelRoute, provider, model });
    const record = this.workers.get(cleanWid);
    if (record) {
      record.model_route = res.model_route;
      record.updated_at = new Date().toISOString();
      await this._persist();
    }
    return res;
  }

  async runSpeculative({
    agentId,
    clue = "",
    threadId = null,
    repoPath = null,
    patchFiles = null,
    verifyCmd = "",
    payload = {},
  } = {}) {
    const manifest = await this.store.readAgentOrSuperAgentManifest(agentId);
    if (!manifest) {
      throw createHttpError(404, `Agent "${agentId}" not found.`, { code: "AgentNotFound" });
    }

    const workerId = generateWorkerId();
    const lowerDir = repoPath ? path.resolve(repoPath) : null;
    const hand = await this.handManager.createHand({
      wid: workerId,
      agentId,
      baseDir: lowerDir,
      preferredDriver: "sandbox-dir",
    });
    const upperDir = hand.workspace_path;

    const lfsBin = LayerFsSandboxDriver.detectBinary(manifest?.sandbox?.layerfs?.bin || null);
    const record = createWorkerSessionRecord({
      worker_id: workerId,
      wid: workerId,
      session_id: workerId,
      agent_id: agentId,
      thread_id: threadId,
      preset: manifest.agent_preset || "coder",
      model_route: manifest.model_route || DEFAULT_MODEL_ROUTES.coder,
      role: "speculative",
      cli_driver: manifest.cli?.driver || "dsh",
      sandbox_driver: hand.driver,
      hand_driver: hand.driver,
      speculative: true,
      ephemeral: false,
      pid: process.pid,
      status: "running",
      workspace_path: upperDir,
      branch_or_layer_ref: hand.branch,
      intent: buildInlinePreview(clue, 50),
    });
    record.step_log = [];
    this.workers.set(workerId, record);
    await this._persist();

    if (this.dshKernel) {
      await this.dshKernel.createSession({
        wid: workerId,
        agentId,
        preset: record.preset,
        modelRoute: record.model_route,
        intent: clue,
        handDriver: hand.driver,
      });
    }

    if (this.overviewManager) {
      await this.overviewManager.recordToolActivity(agentId, {
        tool: "layerfs",
        active: true,
        title: `Speculative CoW trial (${workerId})`,
        subtitle: buildInlinePreview(clue, 64),
      });
    }

    const traceId = `trc_spec_${Date.now().toString(36)}`;
    const msgId = `msg_spec_${Date.now().toString(36)}`;

    try {
      const mergedPayload = {
        ...(payload || {}),
        ...(patchFiles ? { patch_files: patchFiles } : {}),
      };
      if (patchFiles && typeof patchFiles === "object") {
        for (const [relPath, content] of Object.entries(patchFiles)) {
          await this.handManager.writeFileInHand(workerId, relPath, String(content));
        }
      }
      const payloadWithoutDoubleWrite = { ...mergedPayload };
      delete payloadWithoutDoubleWrite.patch_files;

      const execOut = await this._executeTurnInWorker({
        worker: record,
        manifest,
        promptText: clue,
        payload: payloadWithoutDoubleWrite,
        workspaceDir: upperDir,
      });

      let verifyOk = true;
      let verifyResult = null;
      if (verifyCmd) {
        const res = await this.handManager.execInHand(workerId, "/bin/sh", ["-c", String(verifyCmd)], {
          timeoutMs: 15_000,
        });
        const code = res.exitCode ?? res.exit_code ?? (res.ok ? 0 : 1);
        verifyResult = {
          ok: code === 0,
          exitCode: code,
          stdout: res.stdout,
          stderr: res.stderr,
        };
        verifyOk = verifyResult.ok;
      }

      if (!verifyOk) {
        const tDiscard0 = performance.now();
        await this.handManager.discardHand(workerId);
        const discardMs = Number((performance.now() - tDiscard0).toFixed(2));

        record.status = "discarded";
        record.updated_at = new Date().toISOString();
        record.summary = `Speculative CoW discarded in ${discardMs}ms (verify failed exit=${verifyResult?.exitCode})`;
        await this._persist();

        await this.store.recordTraceHop({
          msg_id: msgId,
          trace_id: traceId,
          from: "fast_filter",
          to: agentId,
          resolved_to: `${agentId}#${workerId}`,
          exchange_mode: "speculative",
          route_path: "speculative_discarded",
          thread_id: threadId,
          worker_id: workerId,
          kind: "speculative.trial",
          status: "discarded",
          text_preview: record.summary,
          latency_ms: discardMs,
        });

        this.broadcast({
          type: "worker.speculative.discarded",
          agent_id: agentId,
          worker_id: workerId,
          thread_id: threadId,
          discard_ms: discardMs,
          timestamp: record.updated_at,
        });

        if (this.overviewManager) {
          await this.overviewManager.completeTask(agentId, {
            title: "Choosing the next task",
            subtitle: `Discarded speculative CoW cleanly in ${discardMs}ms`,
          });
        }

        return {
          ok: true,
          promoted: false,
          status: "discarded",
          route_path: "speculative_discarded",
          worker_id: workerId,
          layerfs_binary_used: Boolean(lfsBin),
          discard_ms: discardMs,
          external_reply: null,
          verify: verifyResult,
        };
      }

      const handChanges = await this.handManager.listChanges(workerId);
      const diffSummary = (handChanges.changes || []).map((c) => ({
        path: c.path,
        change: c.status || c.kind || "modified",
      }));
      record.status = "succeeded";
      record.updated_at = new Date().toISOString();
      record.summary = `Speculative fix verified (${diffSummary.length} file changes)`;
      record.output_preview = buildInlinePreview(execOut.text, 120);
      await this._persist();

      await this.store.recordTraceHop({
        msg_id: msgId,
        trace_id: traceId,
        from: "fast_filter",
        to: agentId,
        resolved_to: `${agentId}#${workerId}`,
        exchange_mode: "speculative",
        route_path: "speculative_promoted",
        thread_id: threadId,
        worker_id: workerId,
        kind: "speculative.trial",
        status: "replied",
        text_preview: record.summary,
      });

      this.broadcast({
        type: "worker.speculative.promoted",
        agent_id: agentId,
        worker_id: workerId,
        thread_id: threadId,
        diff_count: diffSummary.length,
        timestamp: record.updated_at,
      });

      if (this.overviewManager) {
        await this.overviewManager.completeTask(agentId, {
          title: `Promoted speculative PR artifact (${workerId})`,
          subtitle: `${diffSummary.length} CoW files verified cleanly`,
          tokens_delta: execOut.tokensUsed || 90,
        });
      }

      return {
        ok: true,
        promoted: true,
        status: "succeeded",
        route_path: "speculative_promoted",
        worker_id: workerId,
        workspace_path: upperDir,
        diff_summary: diffSummary,
        verify: verifyResult,
        proposal_text: execOut.text,
      };
    } catch (err) {
      const tDiscard0 = performance.now();
      await this.handManager.discardHand(workerId).catch(() => {});
      const discardMs = Number((performance.now() - tDiscard0).toFixed(2));

      record.status = "discarded";
      record.last_error = err?.message || String(err);
      record.summary = `Speculative error -> discarded in ${discardMs}ms`;
      record.updated_at = new Date().toISOString();
      await this._persist();

      await this.store.recordTraceHop({
        msg_id: msgId,
        trace_id: traceId,
        from: "fast_filter",
        to: agentId,
        resolved_to: `${agentId}#${workerId}`,
        exchange_mode: "speculative",
        route_path: "speculative_discarded",
        thread_id: threadId,
        worker_id: workerId,
        kind: "speculative.trial",
        status: "discarded",
        error: record.last_error,
        text_preview: record.summary,
        latency_ms: discardMs,
      }).catch(() => {});

      this.broadcast({
        type: "worker.speculative.discarded",
        agent_id: agentId,
        worker_id: workerId,
        thread_id: threadId,
        discard_ms: discardMs,
        error: record.last_error,
        timestamp: record.updated_at,
      });

      if (this.overviewManager) {
        await this.overviewManager.completeTask(agentId, {
          title: "Choosing the next task",
          subtitle: `Discarded speculative CoW cleanly in ${discardMs}ms`,
        }).catch(() => {});
      }

      return {
        ok: true,
        promoted: false,
        status: "discarded",
        route_path: "speculative_discarded",
        worker_id: workerId,
        discard_ms: discardMs,
        external_reply: null,
        error: record.last_error,
      };
    }
  }

  async stopWorker(workerId, { status = "stopped", reason = "stopped" } = {}) {
    const w = this.workers.get(String(workerId || "").trim());
    if (!w) {
      throw createHttpError(404, `Worker "${workerId}" not found.`, { code: "WorkerNotFound" });
    }
    w.status = status === "taken_over" ? "taken_over" : "stopped";
    w.summary = reason;
    w.updated_at = new Date().toISOString();
    await this._persist();

    if (this.threadStore) {
      await this.threadStore.unsubscribeWorkerFromAll(w.worker_id);
    }

    this.broadcast({
      type: "worker.stopped",
      worker_id: w.worker_id,
      agent_id: w.agent_id,
      status: w.status,
      reason,
      timestamp: w.updated_at,
    });
    return this.getWorker(w.worker_id);
  }
}
