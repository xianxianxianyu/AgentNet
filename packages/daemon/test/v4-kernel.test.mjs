import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { createDaemonServer } from "../src/server.mjs";

function makeTmpBase() {
  return existsSync("/private/tmp") ? "/private/tmp" : os.tmpdir();
}

async function apiJson(url, { method = "GET", token = "", body = undefined } = {}) {
  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(url, { method, headers, body: payload });
  const raw = await res.text();
  let data = {};
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    data = { raw };
  }
  return { status: res.status, headers: res.headers, data };
}

describe("AgentNet v4 DSH Two-Tier Kernel", () => {
  it("runs FastFilter 0-token drops, Prefill Batching, Heavy-Tool Ban, Channel Egress, Thread Fast-Path, Takeover, RefGraph Recall", async (t) => {
    const tmp = await mkdtemp(path.join(makeTmpBase(), "an-v4-a-"));
    const home = path.join(tmp, "home");
    const daemon = await createDaemonServer({ agentnetHome: home, port: 0, noUi: true });

    t.after(async () => {
      await daemon.close();
      await rm(tmp, { recursive: true, force: true });
    });

    const token = daemon.adminToken;
    const createRes = await apiJson(`${daemon.url}/api/agents`, {
      method: "POST",
      token,
      body: {
        agent_id: "coder",
        name: "Jake Coder",
        role: "Senior Systems Agent",
        avatar_archetype: "jake_wizard",
        cli_driver: "mock",
        mode: "on_demand",
        max_concurrent_workers: 4,
      },
    });
    assert.equal(createRes.status, 201);
    assert.equal(createRes.data.overview.avatar_archetype, "jake_wizard");

    // Configure compact batch window (120ms, max 8) for deterministic batching test
    const rsCfg = await apiJson(`${daemon.url}/api/agents/coder/router-session`, {
      method: "POST",
      token,
      body: { batch_window_ms: 120, max_batch_size: 8 },
    });
    assert.equal(rsCfg.status, 200);
    assert.equal(rsCfg.data.router_session.batch_window_ms, 120);

    // 1. Physical heavy-tool ban in RouterSession vs coordination tools
    for (const badTool of ["bash", "write_file", "edit_file"]) {
      const checkBad = await apiJson(`${daemon.url}/api/agents/coder/router-session/tool-check`, {
        method: "POST",
        token,
        body: { tool: badTool },
      });
      assert.equal(checkBad.status, 403);
      assert.equal(checkBad.data.code, "RouterHeavyToolForbidden");
    }
    const checkGood = await apiJson(`${daemon.url}/api/agents/coder/router-session/tool-check`, {
      method: "POST",
      token,
      body: { tool: "worker.start" },
    });
    assert.equal(checkGood.status, 200);
    assert.equal(checkGood.data.allowed, true);

    // 2. Plane 1 FastFilter 0-token noise drops & defect clue tagging
    const dropNoise = await apiJson(`${daemon.url}/api/agents/coder/trigger`, {
      method: "POST",
      token,
      body: { from: "owner", source_channel: "im", text: "ok" },
    });
    assert.equal(dropNoise.status, 200);
    assert.equal(dropNoise.data.dropped, true);
    assert.equal(dropNoise.data.route_path, "fast_filter_dropped");
    assert.equal(dropNoise.data.router_batches_used, 0);

    const dropBot = await apiJson(`${daemon.url}/api/agents/coder/trigger`, {
      method: "POST",
      token,
      body: { from: "noise-bot", source_channel: "ci", text: "build green" },
    });
    assert.equal(dropBot.data.dropped, true);
    assert.equal(dropBot.data.router_batches_used, 0);

    const dropQuietCi = await apiJson(`${daemon.url}/api/agents/coder/trigger`, {
      method: "POST",
      token,
      body: { from: "github-ci", source_channel: "ci", text: "all checks pass cleanly" },
    });
    assert.equal(dropQuietCi.data.dropped, true);
    assert.equal(dropQuietCi.data.reason, "quiet_ci_pass");

    const rulesGet = await apiJson(`${daemon.url}/api/router/filter-rules`, { token });
    assert.equal(rulesGet.status, 200);
    assert.equal(rulesGet.data.stats.dropped, 3);

    const rulesPost = await apiJson(`${daemon.url}/api/router/filter-rules`, {
      method: "POST",
      token,
      body: { mute_patterns: [...rulesGet.data.rules.mute_patterns, "^noop$"] },
    });
    assert.equal(rulesPost.status, 200);
    assert.ok(rulesPost.data.rules.mute_patterns.includes("^noop$"));

    // 3. RouterSession Prefill Batching (3 concurrent triggers coalesced into 1 batch)
    const longTaskText =
      "Refactor the token scheduler and fix flaky lock contention inside workspace queue runner with comprehensive diagnostic details across multiple modules";
    assert.ok(longTaskText.length > 50);

    const [t1, t2, t3] = await Promise.all([
      apiJson(`${daemon.url}/api/agents/coder/trigger`, {
        method: "POST",
        token,
        body: {
          from: "owner",
          source_channel: "github_pr",
          thread_id: "pr:agentnet#114",
          text: `${longTaskText} [part 1 with regression clue]`,
        },
      }),
      apiJson(`${daemon.url}/api/agents/coder/trigger`, {
        method: "POST",
        token,
        body: {
          from: "owner",
          source_channel: "cli",
          thread_id: "cli:task-b",
          text: "Verify CLI task B compilation",
        },
      }),
      apiJson(`${daemon.url}/api/agents/coder/trigger`, {
        method: "POST",
        token,
        body: {
          from: "owner",
          source_channel: "cli",
          thread_id: "cli:task-c",
          text: "Verify CLI task C telemetry",
          wait_reply: false, // also prove async fire-and-forget start returns immediately!
        },
      }),
    ]);
    assert.equal(t1.status, 200);
    assert.equal(t2.status, 200);
    assert.equal(t3.status, 200);
    assert.equal(t1.data.route_path, "slow_path");
    assert.equal(t1.data.batch_size, 3);
    assert.equal(t3.data.status, "started");
    assert.equal(t1.data.trigger.inline_preview.length <= 50, true);
    assert.ok(t1.data.trigger.cas_blob_ref?.startsWith("cas://"));
    assert.equal(t1.data.trigger.speculative_hint, true);

    const rsAfterBatch = await apiJson(`${daemon.url}/api/agents/coder/router-session`, { token });
    assert.equal(rsAfterBatch.data.router_session.stats.batches_processed, 1);
    assert.ok(rsAfterBatch.data.router_session.stats.avg_batch_size >= 3);

    // Wait briefly so fire-and-forget worker from t3 settles to idle
    await new Promise((r) => setTimeout(r, 80));

    // 4. Thread Multi-to-Multi Subscription & Fast-Path Bypass (0 Router batches!)
    const workerFromThreadC = t3.data.worker_id;
    const subRes = await apiJson(`${daemon.url}/api/threads/pr:agentnet%23114/subscribe`, {
      method: "POST",
      token,
      body: { worker_id: workerFromThreadC, agent_id: "coder" },
    });
    assert.equal(subRes.status, 200);
    assert.equal(subRes.data.thread.subscriber_worker_ids.length, 2);

    const fastTurn = await apiJson(`${daemon.url}/api/agents/coder/trigger`, {
      method: "POST",
      token,
      body: {
        from: "owner",
        source_channel: "github_pr",
        thread_id: "pr:agentnet#114",
        text: "Follow up on PR review comment #2",
      },
    });
    assert.equal(fastTurn.status, 200);
    assert.equal(fastTurn.data.route_path, "fast_path");
    assert.equal(fastTurn.data.bypassed_router, true);
    assert.equal(fastTurn.data.router_batches_used, 0);
    assert.equal(fastTurn.data.delivered_worker_ids.length, 2);

    const rsAfterFast = await apiJson(`${daemon.url}/api/agents/coder/router-session`, { token });
    assert.equal(rsAfterFast.data.router_session.stats.batches_processed, 1);
    assert.equal(rsAfterFast.data.router_session.stats.fast_path_bypasses, 1);

    // 5. Channel bandwidth shaping: IM <= 100 units (English + CJK) + cas:// spill vs full github_pr
    const verboseText = `${Array.from({ length: 140 }, (_, i) => `word${i}`).join(" ")} 额外补充中文说明超过预算并触发截断落盘`;
    const imTurn = await apiJson(`${daemon.url}/api/agents/coder/trigger`, {
      method: "POST",
      token,
      body: {
        from: "owner",
        source_channel: "im",
        thread_id: "pr:agentnet#114",
        text: "Summarize status for IM",
        payload: { reply_text: verboseText },
      },
    });
    assert.equal(imTurn.status, 200);
    assert.equal(imTurn.data.route_path, "fast_path");
    assert.equal(imTurn.data.egress.channel, "im");
    assert.equal(imTurn.data.egress.truncated, true);
    assert.ok(imTurn.data.egress.unit_count <= 100);
    assert.ok(imTurn.data.egress.cas_ref?.startsWith("cas://"));

    const prTurn = await apiJson(`${daemon.url}/api/agents/coder/trigger`, {
      method: "POST",
      token,
      body: {
        from: "owner",
        source_channel: "github_pr",
        thread_id: "pr:agentnet#114",
        text: "Post full PR details",
        payload: { reply_text: verboseText },
      },
    });
    assert.equal(prTurn.data.egress.channel, "github_pr");
    assert.equal(prTurn.data.egress.truncated, false);
    assert.equal(prTurn.data.egress.text, verboseText);

    // 6. Thread Human Takeover holds dispatch, Resume re-enables Fast-Path
    const takeoverRes = await apiJson(`${daemon.url}/api/threads/pr:agentnet%23114/takeover`, {
      method: "POST",
      token,
      body: { reason: "human reviewing inline diff" },
    });
    assert.equal(takeoverRes.status, 200);
    assert.equal(takeoverRes.data.thread.takeover_by_human, true);

    const heldTurn = await apiJson(`${daemon.url}/api/agents/coder/trigger`, {
      method: "POST",
      token,
      body: {
        from: "owner",
        source_channel: "github_pr",
        thread_id: "pr:agentnet#114",
        text: "Should be held during takeover",
      },
    });
    assert.equal(heldTurn.status, 200);
    assert.equal(heldTurn.data.held, true);
    assert.equal(heldTurn.data.route_path, "held_for_takeover");

    const resumeRes = await apiJson(`${daemon.url}/api/threads/pr:agentnet%23114/resume`, {
      method: "POST",
      token,
      body: {},
    });
    assert.equal(resumeRes.status, 200);
    assert.equal(resumeRes.data.thread.takeover_by_human, false);

    // 7. RefGraph multi-hop recall with CAS hydration
    const recallRes = await apiJson(
      `${daemon.url}/api/refgraph/recall?id=${encodeURIComponent(t1.data.trigger.trigger_id)}&hops=2&expand_cas=1`,
      { token },
    );
    assert.equal(recallRes.status, 200);
    assert.equal(recallRes.data.ok, true);
    assert.ok(recallRes.data.nodes.some((n) => n.kind === "thread" && n.id === "pr:agentnet#114"));
    assert.ok(recallRes.data.nodes.some((n) => n.kind === "worker"));
    const hydratedValues = Object.values(recallRes.data.hydrated_blobs || {});
    assert.ok(hydratedValues.some((b) => b.text.includes(longTaskText)));
  });

  it("proves Concurrent WorkerPool, LayerFS Speculative Discard/Promote, Semantic Watchdog, BYOM Clean Env & Overview/Approvals", async (t) => {
    const tmp = await mkdtemp(path.join(makeTmpBase(), "an-v4-b-"));
    const home = path.join(tmp, "home");
    const repoDir = path.join(tmp, "sample-repo");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(path.join(repoDir, "app.txt"), "status=broken\n", "utf8");

    const prevSecret = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "sk-test-super-secret-value-123456";

    const daemon = await createDaemonServer({ agentnetHome: home, port: 0, noUi: true });

    t.after(async () => {
      if (prevSecret === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevSecret;
      await daemon.close();
      await rm(tmp, { recursive: true, force: true });
    });

    const token = daemon.adminToken;
    assert.equal(
      (
        await apiJson(`${daemon.url}/api/agents`, {
          method: "POST",
          token,
          body: {
            agent_id: "sentinel",
            name: "Otto Exec",
            role: "Verification Specialist",
            cli_driver: "mock",
            mode: "on_demand",
            max_concurrent_workers: 4,
          },
        })
      ).status,
      201,
    );

    // 1. Concurrent WorkerPool execution (>= 2 concurrent workers running in parallel!)
    await apiJson(`${daemon.url}/api/agents/sentinel/router-session`, {
      method: "POST",
      token,
      body: { batch_window_ms: 40, max_batch_size: 4 },
    });

    const pA = apiJson(`${daemon.url}/api/agents/sentinel/trigger`, {
      method: "POST",
      token,
      body: {
        thread_id: "conc-a",
        text: "Parallel task A",
        wait_reply: false,
        payload: { delay_ms: 180 },
      },
    });
    const pB = apiJson(`${daemon.url}/api/agents/sentinel/trigger`, {
      method: "POST",
      token,
      body: {
        thread_id: "conc-b",
        text: "Parallel task B",
        wait_reply: false,
        payload: { delay_ms: 180 },
      },
    });
    const [rA, rB] = await Promise.all([pA, pB]);
    assert.equal(rA.data.status, "started");
    assert.equal(rB.data.status, "started");
    assert.notEqual(rA.data.worker_id, rB.data.worker_id);

    const workersDuring = await apiJson(`${daemon.url}/api/workers?agent_id=sentinel&status=running`, {
      token,
    });
    assert.equal(workersDuring.status, 200);
    assert.ok(workersDuring.data.workers.length >= 2);
    await new Promise((r) => setTimeout(r, 230));

    // 2. LayerFS Speculative Execution: failing trial discards CoW upper layer with 0 external reply
    const specFail = await apiJson(`${daemon.url}/api/agents/sentinel/speculative`, {
      method: "POST",
      token,
      body: {
        clue: "Try speculative patch that fails tests",
        repo_path: repoDir,
        patch_files: { "app.txt": "status=still_broken\n" },
        verify_cmd: "grep -q status=fixed app.txt",
      },
    });
    assert.equal(specFail.status, 200);
    assert.equal(specFail.data.promoted, false);
    assert.equal(specFail.data.status, "discarded");
    assert.equal(specFail.data.route_path, "speculative_discarded");
    assert.equal(specFail.data.external_reply, null);
    assert.equal(existsSync(path.join(home, "agents", "sentinel", "workers", specFail.data.worker_id, "cow-upper")), false);
    assert.equal(readFileSync(path.join(repoDir, "app.txt"), "utf8"), "status=broken\n");

    // Failing exception trial also records discarded cleanly
    const specThrow = await apiJson(`${daemon.url}/api/agents/sentinel/speculative`, {
      method: "POST",
      token,
      body: {
        clue: "Try crashing patch",
        repo_path: repoDir,
        payload: { mock_action: "fail", fail_message: "boom" },
      },
    });
    assert.equal(specThrow.data.status, "discarded");
    assert.equal(specThrow.data.external_reply, null);

    // Passing speculative trial promotes cleanly while keeping original repo untouched
    const specPass = await apiJson(`${daemon.url}/api/agents/sentinel/speculative`, {
      method: "POST",
      token,
      body: {
        clue: "Apply fixed config",
        repo_path: repoDir,
        patch_files: { "app.txt": "status=fixed\n", "NEW_FIX.md": "verified\n" },
        verify_cmd: "grep -q status=fixed app.txt",
      },
    });
    assert.equal(specPass.status, 200);
    assert.equal(specPass.data.promoted, true);
    assert.equal(specPass.data.status, "succeeded");
    assert.equal(specPass.data.route_path, "speculative_promoted");
    assert.ok(specPass.data.diff_summary.some((d) => d.path === "app.txt" && d.change === "modified"));
    assert.equal(readFileSync(path.join(repoDir, "app.txt"), "utf8"), "status=broken\n");

    // 3. External Semantic Watchdog: loop detection + tick intervention + /ask live policy patch
    const loopTurn = await apiJson(`${daemon.url}/api/agents/sentinel/trigger`, {
      method: "POST",
      token,
      body: {
        thread_id: "loop-th",
        text: "Trigger error loop",
        wait_reply: true,
        payload: { mock_action: "error_loop", repeats: 4, error_message: "ECONNREFUSED 127.0.0.1:9999" },
      },
    }).catch((err) => ({ status: 500, data: { error: err.message } }));
    // slow_path waitReply rejects with 500 on error_loop, worker now has loop_error_count=4
    assert.ok(loopTurn.status >= 400);

    const wdTick = await apiJson(`${daemon.url}/api/watchdog/tick`, {
      method: "POST",
      token,
      body: {},
    });
    assert.equal(wdTick.status, 200);
    assert.ok(wdTick.data.interventions >= 1);
    assert.ok(wdTick.data.reports.some((r) => r.health_state === "looping" && r.action_taken === "stop_and_escalate"));

    const wdAsk = await apiJson(`${daemon.url}/api/watchdog/ask`, {
      method: "POST",
      token,
      body: {
        question: "Why did the worker loop and stop?",
        policy_patch: { max_loop_repeats: 5, stall_timeout_ms: 45_000 },
      },
    });
    assert.equal(wdAsk.status, 200);
    assert.equal(wdAsk.data.policy_updated, true);
    assert.equal(wdAsk.data.policy.max_loop_repeats, 5);
    assert.equal(wdAsk.data.policy.stall_timeout_ms, 45_000);
    assert.match(wdAsk.data.answer, /looping/i);

    // 4. BYOM Zero-Secret Clean Env & TraceScrubber redaction
    const byomReg = await apiJson(`${daemon.url}/api/byom/nodes`, {
      method: "POST",
      token,
      body: {
        node_id: "dev-node-runner",
        label: "Mac Mini Worker",
        workspace_dir: repoDir,
        capabilities: ["test", "build"],
      },
    });
    assert.equal(byomReg.status, 201);

    const byomExec = await apiJson(`${daemon.url}/api/byom/nodes/dev-node-runner/exec`, {
      method: "POST",
      token,
      body: {
        command: process.execPath,
        args: [
          "-e",
          `console.log(JSON.stringify({ isolated: process.env.AGENTNET_BYOM_ISOLATED, openai: process.env.OPENAI_API_KEY || null, leaked_probe: ${JSON.stringify("sk-test-super-secret-value-123456")} }))`,
        ],
      },
    });
    assert.equal(byomExec.status, 200);
    assert.equal(byomExec.data.clean_env_isolated, true);
    assert.equal(byomExec.data.scrubbed, true);
    assert.ok(!byomExec.data.stdout.includes("sk-test-super-secret-value-123456"));
    assert.match(byomExec.data.stdout, /"openai":null/);
    assert.match(byomExec.data.stdout, /\[REDACTED:CREDENTIAL\]/);

    // 5. AgentOverviewManager telemetry, archetype cycle, PAUSE/WAKE & Approvals gate
    const patchRes = await apiJson(`${daemon.url}/api/agents/sentinel`, {
      method: "PATCH",
      token,
      body: { avatar_archetype: "cyber_coder" },
    });
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.data.overview.avatar_archetype, "cyber_coder");

    const toolRes = await apiJson(`${daemon.url}/api/agents/sentinel/tool-activity`, {
      method: "POST",
      token,
      body: {
        tool: "browser",
        active: true,
        title: "Scanning Obscura DOM",
        subtitle: "Collecting console audit",
        step_index: 2,
        step_total: 4,
        tokens_delta: 420,
      },
    });
    assert.equal(toolRes.status, 200);
    assert.equal(toolRes.data.overview.activity_state, "WORKING");
    const browserTile = toolRes.data.overview.tools_telemetry.tools.find((x) => x.id === "browser");
    assert.equal(browserTile.state, "IN_USE");
    assert.ok(browserTile.uses_today >= 1);

    const pauseRes = await apiJson(`${daemon.url}/api/agents/sentinel/pause-wake`, {
      method: "POST",
      token,
      body: { paused: true },
    });
    assert.equal(pauseRes.status, 200);
    assert.equal(pauseRes.data.overview.activity_state, "PAUSED");
    assert.equal(pauseRes.data.overview.paused, true);

    const resumeAgentRes = await apiJson(`${daemon.url}/api/agents/sentinel/pause-wake`, {
      method: "POST",
      token,
      body: { paused: false },
    });
    assert.equal(resumeAgentRes.status, 200);
    assert.equal(resumeAgentRes.data.overview.paused, false);

    const reqApproval = await apiJson(`${daemon.url}/api/agents/sentinel/approvals`, {
      method: "POST",
      token,
      body: {
        tool: "layerfs",
        summary: "Promote verified CoW diff to PR #114",
        detail: "2 files modified cleanly; all checks green",
      },
    });
    assert.equal(reqApproval.status, 201);
    assert.equal(reqApproval.data.overview.activity_state, "NEEDS_APPROVAL");
    assert.equal(
      reqApproval.data.overview.tools_telemetry.tools.find((x) => x.id === "layerfs").state,
      "WAITING",
    );

    const approvalId = reqApproval.data.approval.approval_id;
    const approveRes = await apiJson(
      `${daemon.url}/api/agents/sentinel/approvals/${approvalId}/resolve`,
      {
        method: "POST",
        token,
        body: { decision: "approve" },
      },
    );
    assert.equal(approveRes.status, 200);
    assert.equal(approveRes.data.decision, "approve");
    assert.equal(approveRes.data.overview.pending_approval, null);
    assert.equal(approveRes.data.overview.activity_state, "WORKING");

    // 6. Verify snapshot & per-agent detail include full v4 overview + DSH structures
    const snap = await apiJson(`${daemon.url}/api/console/agentnet`, { token });
    assert.equal(snap.status, 200);
    const sentinelSnap = snap.data.agents.find((a) => a.agent_id === "sentinel");
    assert.ok(sentinelSnap.overview);
    assert.equal(sentinelSnap.avatar_archetype, "cyber_coder");
    assert.ok(snap.data.v4.watchdog);
    assert.ok(snap.data.v4.byom_nodes.some((n) => n.node_id === "dev-node-runner"));

    const detail = await apiJson(`${daemon.url}/api/console/agentnet/agents/sentinel`, { token });
    assert.equal(detail.status, 200);
    assert.ok(detail.data.overview);
    assert.ok(detail.data.router_session);
    assert.ok(Array.isArray(detail.data.threads));
    assert.ok(Array.isArray(detail.data.workers));
  });
});
