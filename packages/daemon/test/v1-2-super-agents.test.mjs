import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  PartnerCircuitBreaker,
  normalizeToolErrorSignature,
  resolveCordisPatchPath,
  resolveDshBinary,
} from "../src/agent/dsh-runtime.mjs";
import { createDaemonServer } from "../src/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const CLI_BIN = path.join(REPO_ROOT, "packages/cli/bin/agentnet.mjs");

function makeTmpBase() {
  return existsSync("/private/tmp") ? "/private/tmp" : os.tmpdir();
}

async function apiJson(url, { method = "GET", token = "", body = null, headers = {} } = {}) {
  const payloadStr = body !== null ? JSON.stringify(body) : null;
  const reqHeaders = {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(payloadStr !== null ? { "Content-Type": "application/json" } : {}),
    ...headers,
  };
  if (reqHeaders.Host || reqHeaders.host) {
    const parsed = new URL(url);
    return new Promise((resolve, reject) => {
      const r = http.request(
        {
          hostname: parsed.hostname,
          port: parsed.port,
          path: `${parsed.pathname}${parsed.search}`,
          method,
          headers: reqHeaders,
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            let data = null;
            try {
              data = JSON.parse(raw);
            } catch {
              data = { raw };
            }
            resolve({ status: res.statusCode, data, raw });
          });
        },
      );
      r.on("error", reject);
      if (payloadStr !== null) r.write(payloadStr);
      r.end();
    });
  }

  const res = await fetch(url, {
    method,
    headers: reqHeaders,
    ...(payloadStr !== null ? { body: payloadStr } : {}),
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data, raw: text };
}

function runCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_BIN, ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`CLI failed (code=${code}): ${stdout}\n${stderr}`));
        return;
      }
      resolve(JSON.parse(stdout));
    });
  });
}

describe("AgentNet v1.2 Super Agent Control Plane", () => {
  it("Phase 1 Gates 1.1-1.3: SuperAgentRegistry, Two-Path switching, Lead Thread Fast-Path, Tenant Isolation & CLI", async (t) => {
    const tmp = await mkdtemp(path.join(makeTmpBase(), "an-v12-p1-"));
    const home = path.join(tmp, "home");
    t.after(async () => {
      await rm(tmp, { recursive: true, force: true });
    });

    const daemon = await createDaemonServer({ agentnetHome: home, port: 0, noUi: true });
    t.after(() => daemon.close());

    const token = daemon.adminToken;
    const port = new URL(daemon.url).port;

    // Gate 1.1: Seeded SuperAgentRegistry + Subdomain Direct 0-LLM routing
    const listRes = await apiJson(`${daemon.url}/node/agents`, { token });
    assert.equal(listRes.status, 200, JSON.stringify(listRes.data));
    assert.equal(listRes.data.primary_sa_id, "xiaoyu");

    const xiaoyu = listRes.data.agents.find((a) => a.sa_id === "xiaoyu");
    const researcher = listRes.data.agents.find((a) => a.sa_id === "researcher");
    assert.ok(xiaoyu, "Expected seeded xiaoyu Super Agent");
    assert.ok(researcher, "Expected seeded researcher Super Agent");
    assert.deepEqual(xiaoyu.capabilities, ["cap:code", "cap:arch", "cap:debug"]);
    assert.deepEqual(researcher.capabilities, ["cap:research", "cap:literature"]);
    assert.equal(xiaoyu.leadModel?.model, "deepseek-v4-pro");
    assert.equal(xiaoyu.leadModel?.reasoningEffort, "high");
    assert.equal(xiaoyu.partnerModel?.model, "deepseek-flash");

    // Persistence verified without writing legacy agents/*/agent.json for seeded entries
    const regRaw = await readFile(path.join(home, "agents-registry.json"), "utf8");
    assert.ok(JSON.parse(regRaw).agents.some((a) => a.sa_id === "xiaoyu"));
    assert.equal(existsSync(path.join(home, "agents", "xiaoyu", "agent.json")), false);

    // Subdomain direct POST /v1/triggers -> Host: xiaoyu.localhost:<port>
    const g11 = await apiJson(`${daemon.url}/v1/triggers`, {
      method: "POST",
      token,
      headers: { Host: `xiaoyu.localhost:${port}` },
      body: { thread_id: "th_g11_direct", text: "Check module exports cleanly" },
    });
    assert.equal(g11.status, 200, JSON.stringify(g11.data));
    assert.equal(g11.data.routerLlmCalls, 0);
    assert.equal(g11.data.routeMode, "subdomain_direct");
    assert.equal(g11.data.sa_id, "xiaoyu");
    assert.equal(g11.data.lead_session_id, xiaoyu.leadSessionId);
    assert.equal(g11.data.delivered_to, "lead");
    assert.equal(g11.data.bypassed_lead, false);

    // Generic subdomain, path prefix, X-AgentNet-Agent, and unknown 404
    const genericSub = await apiJson(`${daemon.url}/v1/triggers`, {
      method: "POST",
      token,
      headers: { Host: "xiaoyu.agents.example.com" },
      body: { text: "Check custom domain routing" },
    });
    assert.equal(genericSub.status, 200);
    assert.equal(genericSub.data.sa_id, "xiaoyu");
    assert.equal(genericSub.data.routerLlmCalls, 0);

    const headerScoped = await apiJson(`${daemon.url}/v1/triggers`, {
      method: "POST",
      token,
      headers: { "X-AgentNet-Agent": "researcher" },
      body: { text: "Header scoped trigger" },
    });
    assert.equal(headerScoped.status, 200);
    assert.equal(headerScoped.data.sa_id, "researcher");
    assert.equal(headerScoped.data.lead_session_id, researcher.leadSessionId);

    const pathScoped = await apiJson(`${daemon.url}/agents/xiaoyu/v1/triggers`, {
      method: "POST",
      token,
      body: { text: "Path scoped trigger" },
    });
    assert.equal(pathScoped.status, 200);
    assert.equal(pathScoped.data.sa_id, "xiaoyu");

    const unknownSub = await apiJson(`${daemon.url}/v1/triggers`, {
      method: "POST",
      token,
      headers: { Host: `unknown-sa.localhost:${port}` },
      body: { text: "Should fail" },
    });
    assert.equal(unknownSub.status, 404);
    assert.equal(unknownSub.data.code, "UnknownSuperAgent");

    // Gate 1.2: POST /v1/inbox Path B deterministic rule + Lead Thread Fast-Path + Flash triage + You queue
    const g12Rule = await apiJson(`${daemon.url}/v1/inbox`, {
      method: "POST",
      token,
      body: {
        capability: "cap:research",
        thread_id: "th_inbox_1",
        text: "Find papers on sparse attention mechanisms",
      },
    });
    assert.equal(g12Rule.status, 200, JSON.stringify(g12Rule.data));
    assert.equal(g12Rule.data.routeMode, "inbox_rule");
    assert.equal(g12Rule.data.routerLlmCalls, 0);
    assert.equal(g12Rule.data.sa_id, "researcher");
    assert.equal(g12Rule.data.lead_session_id, researcher.leadSessionId);

    // Second turn on same bound tid -> thread_fast_path straight to researcher Lead Session (NEVER raw :wid)
    const g12FollowUp = await apiJson(`${daemon.url}/v1/triggers`, {
      method: "POST",
      token,
      body: {
        thread_id: "th_inbox_1",
        text: "Summarize the top 3 ablation findings on that thread",
      },
    });
    assert.equal(g12FollowUp.status, 200, JSON.stringify(g12FollowUp.data));
    assert.equal(g12FollowUp.data.routeMode, "thread_fast_path");
    assert.equal(g12FollowUp.data.routerLlmCalls, 0);
    assert.equal(g12FollowUp.data.sa_id, "researcher");
    assert.equal(g12FollowUp.data.lead_session_id, researcher.leadSessionId);
    assert.equal(g12FollowUp.data.delivered_to, "lead");
    assert.equal(g12FollowUp.data.bypassed_lead, false);

    const threadInfo = await apiJson(`${daemon.url}/v1/threads/th_inbox_1`, {
      token,
      headers: { Host: `researcher.localhost:${port}` },
    });
    assert.equal(threadInfo.status, 200);
    assert.equal(threadInfo.data.fast_path_destination, "lead");
    assert.equal(threadInfo.data.lead_session_id, researcher.leadSessionId);

    // Ambiguous keyword-clear inbox -> inbox_flash_triage (1 router LLM call)
    const g12Triage = await apiJson(`${daemon.url}/v1/inbox`, {
      method: "POST",
      token,
      body: {
        text: "Please conduct a deep literature survey and research synthesis",
      },
    });
    assert.equal(g12Triage.status, 200, JSON.stringify(g12Triage.data));
    assert.equal(g12Triage.data.routeMode, "inbox_flash_triage");
    assert.equal(g12Triage.data.routerLlmCalls, 1);
    assert.equal(g12Triage.data.sa_id, "researcher");

    // Uncertain inbox requiring human decision -> needs_human + Snapzy You queue
    const g12Human = await apiJson(`${daemon.url}/v1/inbox`, {
      method: "POST",
      token,
      body: {
        text: "Need owner approval for billing spend above budget",
      },
    });
    assert.equal(g12Human.status, 202, JSON.stringify(g12Human.data));
    assert.equal(g12Human.data.status, "needs_human");
    assert.equal(g12Human.data.routeMode, "needs_human");
    assert.equal(g12Human.data.routerLlmCalls, 1);

    const snapConsole = await apiJson(`${daemon.url}/api/console/agentnet`, { token });
    assert.equal(snapConsole.status, 200);
    assert.ok(
      (snapConsole.data.you_queue || []).some((it) => it.route_mode === "needs_human" && it.status === "needs_you"),
      "Expected uncertain inbox item parked in Snapzy You queue",
    );

    // Gate 1.3: Strict Super Agent tenant isolation across /workers*, /hand/*, /sessions/search
    const spawned = await apiJson(`${daemon.url}/workers`, {
      method: "POST",
      token,
      headers: { Host: `xiaoyu.localhost:${port}` },
      body: {
        preset: "coder",
        prompt: "Inspect workspace uniquely_tokenized_xiaoyu_phrase",
        run_turn: true,
      },
    });
    assert.equal(spawned.status, 201, JSON.stringify(spawned.data));
    const xiaoyuWid = spawned.data.wid;
    assert.ok(xiaoyuWid);

    const crossHost = { Host: `researcher.localhost:${port}` };
    const crossReads = [
      await apiJson(`${daemon.url}/workers/${encodeURIComponent(xiaoyuWid)}`, { token, headers: crossHost }),
      await apiJson(`${daemon.url}/workers/${encodeURIComponent(xiaoyuWid)}/context`, { token, headers: crossHost }),
      await apiJson(`${daemon.url}/workers/${encodeURIComponent(xiaoyuWid)}/steer`, {
        method: "POST",
        token,
        headers: crossHost,
        body: { text: "hijack" },
      }),
      await apiJson(`${daemon.url}/workers/${encodeURIComponent(xiaoyuWid)}/switch-model`, {
        method: "POST",
        token,
        headers: crossHost,
        body: { provider: "deepseek-account", model: "deepseek-flash" },
      }),
      await apiJson(`${daemon.url}/workers/${encodeURIComponent(xiaoyuWid)}/hand/changes`, {
        token,
        headers: crossHost,
      }),
      await apiJson(`${daemon.url}/sessions/search?wid=${encodeURIComponent(xiaoyuWid)}`, {
        token,
        headers: crossHost,
      }),
      await apiJson(`${daemon.url}/sessions/search`, {
        method: "POST",
        token,
        headers: crossHost,
        body: { agent_id: "xiaoyu", query: "uniquely_tokenized_xiaoyu_phrase" },
      }),
    ];
    for (const r of crossReads) {
      assert.equal(r.status, 403, `Expected 403 SuperAgentScopeViolation, got ${r.status}: ${r.raw}`);
      assert.equal(r.data.code, "SuperAgentScopeViolation");
    }

    const resWorkers = await apiJson(`${daemon.url}/workers`, { token, headers: crossHost });
    assert.equal(resWorkers.status, 200);
    assert.equal(resWorkers.data.workers.some((w) => w.wid === xiaoyuWid), false);

    // Same-tenant read succeeds
    const sameTenantPulse = await apiJson(`${daemon.url}/workers/${encodeURIComponent(xiaoyuWid)}`, {
      token,
      headers: { Host: `xiaoyu.localhost:${port}` },
    });
    assert.equal(sameTenantPulse.status, 200);
    assert.equal(sameTenantPulse.data.wid, xiaoyuWid);

    // Node Agent CLI: agentnet agent list | create | inspect
    const cliEnv = {
      AGENTNET_HOME: home,
      AGENTNET_URL: daemon.url,
      AGENTNET_ADMIN_TOKEN: token,
    };
    const cliCreated = await runCli(
      [
        "agent",
        "create",
        "reviewer",
        "--display-name",
        "Code Reviewer",
        "--purpose",
        "Security & style review",
        "--caps",
        "cap:review,cap:audit",
        "--topics",
        "pr.*",
        "--json",
      ],
      cliEnv,
    );
    assert.equal(cliCreated.ok, true);
    assert.equal(cliCreated.agent.sa_id, "reviewer");
    assert.deepEqual(cliCreated.agent.capabilities, ["cap:review", "cap:audit"]);

    const cliListed = await runCli(["agent", "list", "--json"], cliEnv);
    assert.equal(cliListed.ok, true);
    assert.ok(cliListed.agents.some((a) => a.sa_id === "reviewer"));
    assert.ok(cliListed.agents.some((a) => a.sa_id === "xiaoyu"));

    const cliInspected = await runCli(["agent", "inspect", "reviewer", "--json"], cliEnv);
    assert.equal(cliInspected.ok, true);
    assert.equal(cliInspected.agent.sa_id, "reviewer");
    assert.equal(cliInspected.agent.subdomain, "reviewer");
    assert.ok(cliInspected.lead_session?.wid);
  });

  it("Phase 2 Gates 2.1-2.2: Cordis Lead/Partner presets, continuable :wid reuse, zero-credential Hand & 25-step / 2-error Circuit Breaker", async (t) => {
    // 1. Validate profiles/agentnet/cordis.patch.yml Lead/Partner preset wiring via real DSH
    const dshBin = resolveDshBinary();
    assert.ok(dshBin, "Expected dsh binary installed");
    const patchPath = resolveCordisPatchPath();
    assert.ok(patchPath && existsSync(patchPath));

    const dumpHome = await mkdtemp(path.join(makeTmpBase(), "an-p2-dump-"));
    t.after(() => rm(dumpHome, { recursive: true, force: true }));
    const dumped = spawnSync(dshBin, ["--profile", "sdk-preset", "--patch", patchPath, "--dump-config"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 15_000,
      env: { ...process.env, DSH_HOME: dumpHome },
    });
    assert.equal(dumped.status, 0, dumped.stderr || dumped.stdout);
    assert.match(dumped.stdout, /id: preset-lead/);
    assert.match(dumped.stdout, /id: preset-partner/);
    assert.match(dumped.stdout, /deepseek-v4-pro/);
    assert.match(dumped.stdout, /deepseek-flash/);
    assert.match(dumped.stdout, /subagent-model-selection-settings/);

    // 2. Boot daemon + base repo + inject synthetic env secrets to verify Hand credential scrubbing
    const prevDsKey = process.env.DEEPSEEK_API_KEY;
    const prevAdmTok = process.env.AGENTNET_ADMIN_TOKEN;
    process.env.DEEPSEEK_API_KEY = "sk-synthetic-should-be-scrubbed";
    process.env.AGENTNET_ADMIN_TOKEN = "an_adm_synthetic_should_be_scrubbed";
    t.after(() => {
      if (prevDsKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevDsKey;
      if (prevAdmTok === undefined) delete process.env.AGENTNET_ADMIN_TOKEN;
      else process.env.AGENTNET_ADMIN_TOKEN = prevAdmTok;
    });

    const tmp = await mkdtemp(path.join(makeTmpBase(), "an-v12-p2-"));
    const home = path.join(tmp, "home");
    const baseRepo = path.join(tmp, "repo");
    await mkdir(baseRepo, { recursive: true });
    await writeFile(path.join(baseRepo, "README.md"), "AgentNet v1.2 Gate 2\n", "utf8");
    t.after(() => rm(tmp, { recursive: true, force: true }));

    const daemon = await createDaemonServer({ agentnetHome: home, port: 0, noUi: true });
    t.after(() => daemon.close());

    const token = daemon.adminToken;
    const port = new URL(daemon.url).port;
    const hostHdr = { Host: `xiaoyu.localhost:${port}` };

    // Gate 2.1 Stage 1: Lead (deepseek-v4-pro) delegates to Partner (deepseek-flash) with verification gate + zero-credential Hand
    const stage1 = await apiJson(`${daemon.url}/v1/triggers`, {
      method: "POST",
      token,
      headers: hostHdr,
      body: {
        thread_id: "th_p2_reuse",
        text: "Stage 1: create widget.mjs and verify env has zero secrets",
        base_dir: baseRepo,
        write_files: [
          {
            path: "widget.mjs",
            content:
              'export function greet() { return JSON.stringify({ ok: true, ds: process.env.DEEPSEEK_API_KEY || null, adm: process.env.AGENTNET_ADMIN_TOKEN || null }); }\n',
          },
        ],
        verify_cmd:
          'node -e "import(\'./widget.mjs\').then(m => process.stdout.write(m.greet()))"',
      },
    });
    assert.equal(stage1.status, 200, JSON.stringify(stage1.data));
    assert.match(stage1.data.lead_result?.lead_model || "", /deepseek-v4-pro/);
    assert.match(stage1.data.lead_result?.partner_model || "", /deepseek-flash/);
    assert.equal(stage1.data.lead_result?.activation_count, 1);
    assert.equal(stage1.data.lead_result?.verify_exit_code, 0);
    const envProbe = JSON.parse(stage1.data.lead_result.verify_stdout);
    assert.equal(envProbe.ok, true);
    assert.equal(envProbe.ds, null);
    assert.equal(envProbe.adm, null);

    const wid = stage1.data.lead_result.partner_wid;
    assert.ok(wid, "Expected Partner wid");

    // Gate 2.1 Stage 2 on SAME thread -> Thread Fast-Path -> Lead -> REUSES EXACT SAME :wid (activationCount === 2)
    const stage2 = await apiJson(`${daemon.url}/v1/triggers`, {
      method: "POST",
      token,
      headers: hostHdr,
      body: {
        thread_id: "th_p2_reuse",
        text: "Stage 2: extend widget.mjs with v2 suffix and re-verify",
        write_files: [{ path: "widget2.mjs", content: "export const v = 2;\n" }],
        verify_cmd: 'node -e "import(\'./widget2.mjs\').then(m => { if (m.v !== 2) process.exit(1); })"',
      },
    });
    assert.equal(stage2.status, 200, JSON.stringify(stage2.data));
    assert.equal(stage2.data.routeMode, "thread_fast_path");
    assert.equal(stage2.data.delivered_to, "lead");
    assert.equal(stage2.data.lead_result?.partner_wid, wid, "Expected exact same continuable :wid reused");
    assert.equal(stage2.data.lead_result?.reused_partner, true);
    assert.equal(stage2.data.lead_result?.activation_count, 2);
    assert.equal(stage2.data.lead_result?.verify_exit_code, 0);

    // /workers/:wid (<1KB) & SurfaceSnapshot (/workers/:wid/context)
    const pulseRes = await apiJson(`${daemon.url}/workers/${encodeURIComponent(wid)}`, { token, headers: hostHdr });
    assert.equal(pulseRes.status, 200);
    assert.ok(Buffer.byteLength(pulseRes.raw, "utf8") < 1024);
    assert.equal(pulseRes.data.activation_count, 2);
    assert.equal(pulseRes.data.brain.model, "deepseek-flash");

    const ctxRes = await apiJson(`${daemon.url}/workers/${encodeURIComponent(wid)}/context`, { token, headers: hostHdr });
    assert.equal(ctxRes.status, 200);
    assert.equal(ctxRes.data.surface, "current");
    assert.equal(ctxRes.data.hand?.credential_scrubbed, true);
    assert.ok(ctxRes.data.hand?.changes_count >= 2);

    // Gate 2.2 (a): Default 25-step hard budget trips on step 25 and escalates changed_files to Lead
    const loopDefault = await apiJson(`${daemon.url}/v1/triggers`, {
      method: "POST",
      token,
      headers: hostHdr,
      body: {
        thread_id: "th_p2_breaker_25",
        text: "Run an unbounded 30-step repair loop",
        base_dir: baseRepo,
        simulate_partner_steps: Array.from({ length: 30 }, (_, idx) => ({
          tool: "bash",
          ok: true,
          ...(idx === 0 ? { writeFile: { path: "partial-fix.txt", content: "wip\n" } } : {}),
        })),
      },
    });
    assert.equal(loopDefault.status, 200, JSON.stringify(loopDefault.data));
    assert.equal(loopDefault.data.lead_result?.stop_reason, "circuit_breaker_max_steps");
    assert.equal(loopDefault.data.lead_result?.steps, 25);
    assert.equal(loopDefault.data.lead_result?.escalation?.escalated, true);
    assert.equal(loopDefault.data.lead_result?.escalation?.recovery_owner, "lead");
    assert.equal(loopDefault.data.lead_result?.escalation?.lead_model, "deepseek-v4-pro");
    assert.ok(
      loopDefault.data.lead_result?.escalation?.changed_files?.some((c) => c.path === "partial-fix.txt"),
      "Expected escalation to carry partial changed files",
    );

    // Custom step cap (max_steps: 5) trips on step 5
    const loopCap5 = await apiJson(`${daemon.url}/v1/triggers`, {
      method: "POST",
      token,
      headers: hostHdr,
      body: {
        thread_id: "th_p2_breaker_5",
        text: "Bounded 5-step loop",
        base_dir: baseRepo,
        max_steps: 5,
        simulate_partner_steps: { repeatSteps: 10, tool: "bash", ok: true },
      },
    });
    assert.equal(loopCap5.status, 200);
    assert.equal(loopCap5.data.lead_result?.stop_reason, "circuit_breaker_max_steps");
    assert.equal(loopCap5.data.lead_result?.steps, 5);

    // Gate 2.2 (b): 2 consecutive identical tool errors trip immediately before step 3 and escalate to Lead
    const errBreaker = await apiJson(`${daemon.url}/v1/triggers`, {
      method: "POST",
      token,
      headers: hostHdr,
      body: {
        thread_id: "th_p2_err_breaker",
        text: "Run failing test command twice",
        base_dir: baseRepo,
        simulate_partner_steps: [
          { tool: "fs_write", ok: true, writeFile: { path: "broken.mjs", content: "export const bad = 1;\n" } },
          { tool: "bash", ok: false, error: "ERR_MODULE_NOT_FOUND at /tmp/a/broken.mjs line 1" },
          { tool: "bash", ok: false, error: "ERR_MODULE_NOT_FOUND at /private/tmp/b/broken.mjs line 99" },
          { tool: "bash", ok: true },
        ],
      },
    });
    assert.equal(errBreaker.status, 200, JSON.stringify(errBreaker.data));
    assert.equal(errBreaker.data.lead_result?.stop_reason, "circuit_breaker_repeated_error");
    assert.equal(errBreaker.data.lead_result?.steps, 3, "Should trip on 2nd identical error (3rd overall step) and skip 4th step");
    assert.equal(errBreaker.data.lead_result?.escalation?.escalated, true);
    assert.equal(errBreaker.data.lead_result?.escalation?.recovery_owner, "lead");
    assert.ok(errBreaker.data.lead_result?.escalation?.changed_files?.some((c) => c.path === "broken.mjs"));

    // Unit check for signature normalization
    assert.equal(
      normalizeToolErrorSignature("Bash", "Error at /tmp/x/foo.js:10:2 line 5"),
      normalizeToolErrorSignature("bash", "Error at /private/tmp/y/foo.js:88:1 line 12"),
    );
    const br = new PartnerCircuitBreaker({ maxStepsPerActivation: 25, maxConsecutiveIdenticalToolErrors: 2 });
    assert.equal(br.recordToolResult({ toolName: "bash", ok: false, errorText: "E_FAIL" }).tripped, false);
    assert.equal(br.recordToolResult({ toolName: "bash", ok: false, errorText: "E_FAIL" }).stopReason, "circuit_breaker_repeated_error");
  });

  it("Phase 3 Gates 3.1-3.3: 3-layer Cache-Invariant Background Truth, byte SHA-256 invariance, Anti-Compaction-Laundering & Idle-Only EOQ lock", async (t) => {
    const tmp = await mkdtemp(path.join(makeTmpBase(), "an-v12-p3-"));
    const home = path.join(tmp, "home");
    const baseRepo = path.join(tmp, "repo");
    await mkdir(baseRepo, { recursive: true });
    await writeFile(path.join(baseRepo, "app.mjs"), "export const ok = true;\n", "utf8");
    t.after(() => rm(tmp, { recursive: true, force: true }));

    const daemon = await createDaemonServer({ agentnetHome: home, port: 0, noUi: true });
    t.after(() => daemon.close());

    const token = daemon.adminToken;
    const port = new URL(daemon.url).port;
    const hostHdr = { Host: `xiaoyu.localhost:${port}` };

    const bgDir = path.join(home, "agents", "xiaoyu", "bg");
    const epoch1Path = path.join(bgDir, "epoch.v1.md");
    const deltas1Path = path.join(bgDir, "deltas.v1.jsonl");
    assert.equal(existsSync(epoch1Path), true);
    const epoch1InitialBuf = await readFile(epoch1Path);
    const epoch1Sha = createHash("sha256").update(epoch1InitialBuf).digest("hex");

    // Gate 3.1: 3 sequential delegations in Epoch v1 -> 100% prefix byte SHA-256 invariance
    const snapshots = [];
    const renderCurrentPrefix = async () => {
      const base = await readFile(epoch1Path);
      const delim = Buffer.from("\n\n<!-- BG-DELTA-LEDGER:v1 -->\n", "utf8");
      const deltas = existsSync(deltas1Path) ? await readFile(deltas1Path) : Buffer.alloc(0);
      const full = Buffer.concat([base, delim, deltas]);
      return {
        bytes: full.length,
        sha256: createHash("sha256").update(full).digest("hex"),
        buf: full,
      };
    };
    snapshots.push(await renderCurrentPrefix());

    const d1 = await apiJson(`${daemon.url}/v1/triggers`, {
      method: "POST",
      token,
      headers: hostHdr,
      body: {
        thread_id: "th_p3_seq",
        text: "Delegation 1: inspect migrations and legacy CLI flags",
        base_dir: baseRepo,
        write_files: [{ path: "step1.txt", content: "step1\n" }],
        verify_cmd: 'node -e "process.exit(0)"',
        constraints: [
          "do not touch db/migrations/001.sql",
          "flag --legacy fails with E_BAD_FLAG",
        ],
      },
    });
    assert.equal(d1.status, 200, JSON.stringify(d1.data));
    snapshots.push(await renderCurrentPrefix());

    const d2 = await apiJson(`${daemon.url}/v1/triggers`, {
      method: "POST",
      token,
      headers: hostHdr,
      body: {
        thread_id: "th_p3_seq",
        text: "Delegation 2: add module helper",
        write_files: [{ path: "step2.txt", content: "step2\n" }],
        verify_cmd: 'node -e "process.exit(0)"',
      },
    });
    assert.equal(d2.status, 200, JSON.stringify(d2.data));
    snapshots.push(await renderCurrentPrefix());

    const d3 = await apiJson(`${daemon.url}/v1/triggers`, {
      method: "POST",
      token,
      headers: hostHdr,
      body: {
        thread_id: "th_p3_seq",
        text: "Delegation 3: finalize module export",
        write_files: [{ path: "step3.txt", content: "step3\n" }],
        verify_cmd: 'node -e "process.exit(0)"',
      },
    });
    assert.equal(d3.status, 200, JSON.stringify(d3.data));
    snapshots.push(await renderCurrentPrefix());

    // epoch.v1.md never modified; deltas.v1.jsonl grew by 3 lines; prior slice SHA-256 matches 100% across turns
    const epoch1FinalSha = createHash("sha256").update(await readFile(epoch1Path)).digest("hex");
    assert.equal(epoch1FinalSha, epoch1Sha);
    const deltaLines = (await readFile(deltas1Path, "utf8")).trim().split(/\r?\n/);
    assert.equal(deltaLines.length, 3);
    for (let i = 1; i < snapshots.length; i += 1) {
      const prev = snapshots[i - 1];
      const curr = snapshots[i];
      assert.ok(curr.bytes > prev.bytes, `Turn ${i} prefix must strictly grow by tail append`);
      const prefixSliceSha = createHash("sha256").update(curr.buf.subarray(0, prev.bytes)).digest("hex");
      assert.equal(prefixSliceSha, prev.sha256, `100% byte invariance broken between turn ${i - 1} and turn ${i}`);
      const verified = await daemon.agentRouter.bgTruth.verifyPrefixInvariance("xiaoyu", prev.bytes, prev.sha256);
      assert.equal(verified.invariant, true);
    }

    // Gate 3.2 (Anti-Compaction-Laundering): Fork parallel worker :wid_2 with short brief omitting constraints
    const wid1 = d1.data.lead_result.partner_wid;
    const forked = await apiJson(`${daemon.url}/workers/${encodeURIComponent(wid1)}/hand/fork`, {
      method: "POST",
      token,
      headers: hostHdr,
      body: {
        preset: "partner",
        prompt: "Short parallel check with zero repeated constraints",
        intent: "Parallel branch",
      },
    });
    assert.equal(forked.status, 201, JSON.stringify(forked.data));
    const wid2 = forked.data.forked_wid;
    const wid2Ctx = await apiJson(`${daemon.url}/workers/${encodeURIComponent(wid2)}/context`, {
      token,
      headers: hostHdr,
    });
    assert.equal(wid2Ctx.status, 200);
    const bgEvent = (wid2Ctx.data.items || []).find((it) => it.kind === "bg.prefix");
    assert.ok(bgEvent, "Expected mechanical bg.prefix mounted on forked worker");
    assert.match(bgEvent.text, /do not touch db\/migrations\/001\.sql/);
    assert.match(bgEvent.text, /flag --legacy fails with E_BAD_FLAG/);

    // Gate 3.3 (Idle-Only EOQ Lock): Active worker blocks compaction cleanly; once idle, rotates to Epoch v2
    const slowRunPromise = apiJson(`${daemon.url}/v1/triggers`, {
      method: "POST",
      token,
      headers: hostHdr,
      body: {
        thread_id: "th_p3_active",
        text: "Hold active worker briefly",
        base_dir: baseRepo,
        simulate_partner_steps: [
          { tool: "bash", cmd: 'node -e "setTimeout(() => {}, 450)"' },
        ],
      },
    });
    await new Promise((r) => setTimeout(r, 120));
    const compactWhileBusy = await apiJson(`${daemon.url}/agents/xiaoyu/bg/compact`, {
      method: "POST",
      token,
      headers: hostHdr,
      body: { force: true },
    });
    assert.equal(compactWhileBusy.status, 200, JSON.stringify(compactWhileBusy.data));
    assert.equal(compactWhileBusy.data.rotated, false);
    assert.equal(compactWhileBusy.data.deferred, true);
    assert.equal(compactWhileBusy.data.reason, "active_work_in_progress");
    assert.ok(compactWhileBusy.data.activeWorkers >= 1);
    assert.equal(existsSync(path.join(bgDir, "epoch.v2.md")), false);

    const slowRes = await slowRunPromise;
    assert.equal(slowRes.status, 200);

    // Inspect + Compact via API & CLI now that workers are idle
    const cliEnv = {
      AGENTNET_HOME: home,
      AGENTNET_URL: daemon.url,
      AGENTNET_ADMIN_TOKEN: token,
    };
    const bgCliInspect = await runCli(["agent", "bg", "xiaoyu", "--json"], cliEnv);
    assert.equal(bgCliInspect.ok, true);
    assert.equal(bgCliInspect.activeEpoch, 1);
    assert.equal(bgCliInspect.deltaCount, 4);

    const bgCliCompact = await runCli(["agent", "bg", "xiaoyu", "--compact", "--force", "--json"], cliEnv);
    assert.equal(bgCliCompact.ok, true);
    assert.equal(bgCliCompact.rotated, true);
    assert.equal(bgCliCompact.deferred, false);
    assert.equal(bgCliCompact.activeEpoch, 2);
    assert.ok(bgCliCompact.preservedConstraintsCount >= 2);

    const epoch2Text = await readFile(path.join(bgDir, "epoch.v2.md"), "utf8");
    assert.match(epoch2Text, /do not touch db\/migrations\/001\.sql/);
    assert.match(epoch2Text, /flag --legacy fails with E_BAD_FLAG/);
    assert.equal(existsSync(path.join(bgDir, "archive", "v1", "epoch.v1.md")), true);
    assert.equal(existsSync(path.join(bgDir, "archive", "v1", "deltas.v1.jsonl")), true);
    assert.equal((await readFile(path.join(bgDir, "deltas.v2.jsonl"), "utf8")).trim(), "");
  });

  it("migrates legacy agy/codex/dsh/claude/omp state on startup with non-secret backup and supports first-class Super Agent name creation", async (t) => {
    const tmp = await mkdtemp(path.join(makeTmpBase(), "an-migrate-name-"));
    const home = path.join(tmp, "home");
    t.after(async () => {
      await rm(tmp, { recursive: true, force: true });
    });

    const routerDir = path.join(home, "router");
    const agentsDir = path.join(home, "agents");
    await mkdir(routerDir, { recursive: true, mode: 0o700 });
    await mkdir(agentsDir, { recursive: true, mode: 0o700 });

    const legacyIds = ["agy", "codex", "dsh", "claude", "omp"];
    const regAgents = {};
    const overviewRecords = [];
    const routerSessions = [];
    for (const id of legacyIds) {
      const dir = path.join(agentsDir, id);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(
        path.join(dir, "agent.json"),
        JSON.stringify({ v: 1, agent_id: id, name: id.toUpperCase(), cli: { driver: id === "dsh" ? "dsh" : id } }, null, 2),
        "utf8",
      );
      await writeFile(path.join(dir, "token"), `an_agt_${id}_secret_should_not_backup\n`, { mode: 0o600 });
      regAgents[id] = { agent_id: id, cli_driver: id === "dsh" ? "dsh" : id, capabilities: ["legacy"] };
      overviewRecords.push({ agent_id: id, avatar_archetype: "otto_exec", activity_state: "IDLE" });
      routerSessions.push({ agent_id: id, session_id: `rs_${id}`, cli_driver: id === "dsh" ? "dsh" : id });
    }

    await writeFile(path.join(routerDir, "registry.json"), JSON.stringify({ v: 1, agents: regAgents }, null, 2), "utf8");
    await writeFile(path.join(routerDir, "agent-overview.json"), JSON.stringify({ v: 1, records: overviewRecords }, null, 2), "utf8");
    await writeFile(path.join(routerDir, "router-sessions.json"), JSON.stringify({ v: 1, sessions: routerSessions }, null, 2), "utf8");
    await writeFile(
      path.join(routerDir, "inbox-triage.json"),
      JSON.stringify({
        v: 1,
        items: [
          { item_id: "ibx_legacy_1", title: "Old Codex task", target_agent_id: "codex", cli_driver: "codex", status: "sorted" },
          { item_id: "ibx_keep_you", title: "Needs owner decision", target_agent_id: null, status: "needs_you" },
        ],
      }),
      "utf8",
    );
    await writeFile(
      path.join(routerDir, "traces.jsonl"),
      `${JSON.stringify({ msg_id: "m_leg", trace_id: "t_leg", from: "inbox", to: "agy", resolved_to: "agy" })}\n`,
      "utf8",
    );
    await writeFile(
      path.join(home, "agents-registry.json"),
      JSON.stringify({
        v: 1,
        primarySaId: "codex",
        agents: [
          { sa_id: "codex", subdomain: "codex", name: "CODEX", displayName: "CODEX", cli_driver: "codex" },
          { sa_id: "xiaoyu", subdomain: "xiaoyu", name: "小鱼", displayName: "小鱼", status: "active" },
        ],
      }),
      "utf8",
    );

    const daemon1 = await createDaemonServer({ agentnetHome: home, port: 0, noUi: true });
    const token = daemon1.adminToken;

    // 1. Verify backup exists without any token secret files, and legacy dirs/records are pruned
    const backups = await readdir(path.join(home, "backups"));
    const migDirs = backups.filter((d) => d.startsWith("legacy-cli-migration-"));
    assert.equal(migDirs.length, 1);
    const migBackupDir = path.join(home, "backups", migDirs[0]);
    assert.equal(existsSync(path.join(migBackupDir, "router", "registry.json")), true);
    assert.equal(existsSync(path.join(migBackupDir, "agents", "agy", "agent.json")), true);
    assert.equal(existsSync(path.join(migBackupDir, "agents", "agy", "token")), false);

    for (const id of legacyIds) {
      assert.equal(existsSync(path.join(agentsDir, id)), false, `Expected legacy dir ${id} to be removed`);
    }

    const nodeList = await apiJson(`${daemon1.url}/node/agents`, { token });
    assert.equal(nodeList.status, 200);
    assert.equal(nodeList.data.agents.some((a) => legacyIds.includes(a.sa_id)), false);
    const xiaoyu = nodeList.data.agents.find((a) => a.sa_id === "xiaoyu");
    assert.equal(xiaoyu.name, "小鱼");
    assert.equal(xiaoyu.displayName, "小鱼");

    const consoleSnap = await apiJson(`${daemon1.url}/api/console/agentnet`, { token });
    assert.equal(consoleSnap.status, 200);
    assert.equal(consoleSnap.data.agents.some((a) => legacyIds.includes(a.agent_id)), false);
    assert.equal(consoleSnap.data.node_agents.some((a) => legacyIds.includes(a.sa_id)), false);
    assert.equal(consoleSnap.data.you_queue.some((i) => i.item_id === "ibx_keep_you"), true);
    assert.equal(consoleSnap.data.inbox_items.some((i) => i.item_id === "ibx_legacy_1"), false);

    // 2. First-class name creation (Chinese name + explicit sa_id, ASCII auto-slug, validation & 409)
    const createCn = await apiJson(`${daemon1.url}/node/agents`, {
      method: "POST",
      token,
      body: {
        name: "产品助手",
        sa_id: "pm-helper",
        purpose: "产品需求拆解与 PRD 评审",
        capabilities: ["cap:product", "cap:prd"],
      },
    });
    assert.equal(createCn.status, 201, JSON.stringify(createCn.data));
    assert.equal(createCn.data.agent.name, "产品助手");
    assert.equal(createCn.data.agent.displayName, "产品助手");
    assert.equal(createCn.data.agent.sa_id, "pm-helper");
    assert.equal(createCn.data.agent.subdomain, "pm-helper");
    assert.ok(createCn.data.agent.leadModel?.model);
    assert.ok(createCn.data.agent.partnerModel?.model);

    const createAscii = await apiJson(`${daemon1.url}/node/agents`, {
      method: "POST",
      token,
      body: {
        name: "Release Pilot",
        purpose: "Release checklist automation",
      },
    });
    assert.equal(createAscii.status, 201, JSON.stringify(createAscii.data));
    assert.equal(createAscii.data.agent.sa_id, "release-pilot");
    assert.equal(createAscii.data.agent.subdomain, "release-pilot");
    assert.equal(createAscii.data.agent.name, "Release Pilot");

    const dupRes = await apiJson(`${daemon1.url}/node/agents`, {
      method: "POST",
      token,
      body: { name: "Duplicate", sa_id: "pm-helper" },
    });
    assert.equal(dupRes.status, 409);

    const emptyNameRes = await apiJson(`${daemon1.url}/node/agents`, {
      method: "POST",
      token,
      body: { name: "   ", sa_id: "blank-name" },
    });
    assert.equal(emptyNameRes.status, 400);

    const cnNoSlugRes = await apiJson(`${daemon1.url}/node/agents`, {
      method: "POST",
      token,
      body: { name: "无标识助手" },
    });
    assert.equal(cnNoSlugRes.status, 400);

    const inspectPm = await apiJson(`${daemon1.url}/node/agents/pm-helper`, { token });
    assert.equal(inspectPm.status, 200);
    assert.equal(inspectPm.data.agent.name, "产品助手");
    assert.equal(inspectPm.data.agent.displayName, "产品助手");

    // 3. Restart idempotency: second boot creates no second backup dir and preserves created Super Agents
    await daemon1.close();
    const daemon2 = await createDaemonServer({ agentnetHome: home, port: 0, noUi: true });
    t.after(() => daemon2.close());
    const backupsAfter = (await readdir(path.join(home, "backups"))).filter((d) =>
      d.startsWith("legacy-cli-migration-"),
    );
    assert.equal(backupsAfter.length, 1);
    const listAfter = await apiJson(`${daemon2.url}/node/agents`, { token: daemon2.adminToken });
    assert.equal(listAfter.data.agents.find((a) => a.sa_id === "pm-helper")?.name, "产品助手");
  });
});
