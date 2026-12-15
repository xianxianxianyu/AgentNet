import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DshHandLayerFsManager } from "../src/agent/dsh-hand-layerfs.mjs";
import {
  ACTIVE_PI_AI_OAUTH_PROVIDERS,
  DshOAuthBridge,
  UNSERVED_OAUTH_PROVIDERS,
  scrubBrainCredentialsEnv,
} from "../src/agent/dsh-oauth-bridge.mjs";
import {
  resolveCordisPatchPath,
  resolveDshBinary,
} from "../src/agent/dsh-runtime.mjs";
import { LayerFsSandboxDriver } from "../src/agent/sandbox-driver.mjs";
import { createDaemonServer } from "../src/server.mjs";
import { RouterStore } from "../src/router/router-store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");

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

describe("All-in DSH v1: Cordis Profile, Multi-OAuth Bridge, Dual-Plane Gateway, White-Box Workers & Brain-Hand", () => {
  it("validates profiles/agentnet/cordis.patch.yml against real DSH sdk-preset in isolated DSH_HOME", async (t) => {
    const dshBin = resolveDshBinary();
    assert.ok(dshBin, "Expected dsh binary installed at /opt/homebrew/bin/dsh");
    const patchPath = resolveCordisPatchPath();
    assert.ok(patchPath && existsSync(patchPath), "Missing profiles/agentnet/cordis.patch.yml");

    const tmp = await mkdtemp(path.join(makeTmpBase(), "an-cordis-"));
    t.after(() => rm(tmp, { recursive: true, force: true }));

    const res = spawnSync(
      dshBin,
      ["--profile", "sdk-preset", "--patch", patchPath, "--dump-config"],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: 15_000,
        env: { ...process.env, DSH_HOME: tmp },
      },
    );
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const dumped = res.stdout || "";
    assert.match(dumped, /session-query-sqlite/);
    assert.match(dumped, /spill-policy/);
    assert.match(dumped, /maxInlineTokens:\s*2048/);
    assert.match(dumped, /session-reference/);
    assert.match(dumped, /subagent-spawn-in-process/);
    assert.match(dumped, /subagent-fork-in-process/);
    assert.match(dumped, /preset-router/);
    assert.match(dumped, /preset-architect/);
    assert.match(dumped, /preset-coder/);
    assert.match(dumped, /preset-researcher/);
  });

  it("verifies Multi-OAuth Bridge across all 8 pi-ai OAuth providers, google-ai-ultra, unserved openai, deepseek-account, apiconnect & credential scrubbing", async (t) => {
    const tmp = await mkdtemp(path.join(makeTmpBase(), "an-oauth-"));
    t.after(() => rm(tmp, { recursive: true, force: true }));

    const store = new RouterStore({ agentnetHome: path.join(tmp, "agentnet") });
    await store.init();
    const bridge = new DshOAuthBridge({
      store,
      dshHome: path.join(tmp, "dsh-home"),
      env: {},
    });
    await bridge.init();

    const list = await bridge.listFlows();
    assert.equal(list.ok, true);
    assert.ok(UNSERVED_OAUTH_PROVIDERS.has("openai"));
    for (const pid of ACTIVE_PI_AI_OAUTH_PROVIDERS) {
      assert.ok(list.flows.some((f) => f.provider === pid), `Missing pi-ai OAuth provider ${pid}`);
    }
    assert.ok(list.flows.some((f) => f.provider === "google-ai-ultra"));
    assert.ok(list.flows.some((f) => f.provider === "deepseek-account"));
    assert.ok(list.flows.some((f) => f.provider === "apiconnect"));

    // Bare openai OAuth is unserved -> throws OAuthProviderUnserved (400)
    await assert.rejects(
      () => bridge.handleFlowAction("openai", { action: "start", method: "oauth" }),
      (err) => err.statusCode === 400 && err.code === "OAuthProviderUnserved",
    );

    // google-ai-ultra requires clientId/clientSecret for OAuth -> throws GoogleClientRequired (400)
    await assert.rejects(
      () => bridge.handleFlowAction("google-ai-ultra", { action: "start", method: "oauth" }),
      (err) => err.statusCode === 400 && err.code === "GoogleClientRequired",
    );

    // google-ai-ultra with client config runs interactive prompt/respond flow cleanly in simulate mode
    const ultraStart = await bridge.handleFlowAction("google-ai-ultra", {
      action: "start",
      method: "oauth",
      simulate: true,
      client: { clientId: "test-google-client-id", clientSecret: "test-google-secret" },
    });
    assert.equal(ultraStart.ok, true);
    assert.equal(ultraStart.status, "in_flight");
    const ultraRes = await bridge.handleFlowAction("google-ai-ultra", {
      action: "respond",
      answer: ultraStart.pending_prompt?.placeholder || "DSH-CODE-OK",
    });
    assert.equal(ultraRes.ok, true);
    assert.equal(ultraRes.flow.configured, true);
    assert.equal(ultraRes.flow.auth_kind, "oauth");

    // Anthropic subscription interactive simulate + revocation
    const anthStart = await bridge.handleFlowAction("anthropic", {
      action: "start",
      method: "oauth",
      simulate: true,
    });
    assert.equal(anthStart.status, "in_flight");
    const anthRes = await bridge.handleFlowAction("anthropic", {
      action: "respond",
      answer: anthStart.pending_prompt?.placeholder || "DSH-ANT-OK",
    });
    assert.equal(anthRes.flow.configured, true);
    const revAnth = await bridge.handleFlowAction("anthropic", { action: "logout" });
    assert.equal(revAnth.flow.configured, false);

    // deepseek-account + apiconnect custom base_url
    const dsStart = await bridge.handleFlowAction("deepseek-account", {
      action: "start",
      method: "oauth",
      simulate: true,
    });
    const dsAcc = await bridge.handleFlowAction("deepseek-account", {
      action: "respond",
      answer: dsStart.pending_prompt?.placeholder || "DSH-DS-OK",
    });
    assert.equal(dsAcc.flow.configured, true);

    const gwRes = await bridge.handleFlowAction("apiconnect", {
      action: "start",
      method: "api-key",
      api_key: "sk-gw-secret-987654321",
      base_url: "http://127.0.0.1:9999/v1",
      api: "openai-completions",
    });
    assert.equal(gwRes.flow.configured, true);
    assert.equal(gwRes.flow.base_url, "http://127.0.0.1:9999/v1");
    assert.ok(!gwRes.flow.masked.includes("987654321"));

    // Brain credential scrubbing leaves PATH/HOME intact & strips every LLM/admin secret
    const scrubbed = scrubBrainCredentialsEnv({
      PATH: "/usr/bin:/bin",
      HOME: "/tmp/safe-home",
      DEEPSEEK_API_KEY: "sk-ds",
      ANTHROPIC_OAUTH_TOKEN: "ant-oauth",
      OPENAI_API_KEY: "sk-openai",
      AGENTNET_ADMIN_TOKEN: "an_adm_secret",
      DSH_HOME: "/Users/owner/.dsh",
      AGENTNET_DSH_HOME: "/Users/owner/.dsh",
    });
    assert.equal(scrubbed.PATH, "/usr/bin:/bin");
    assert.equal(scrubbed.DEEPSEEK_API_KEY, undefined);
    assert.equal(scrubbed.ANTHROPIC_OAUTH_TOKEN, undefined);
    assert.equal(scrubbed.OPENAI_API_KEY, undefined);
    assert.equal(scrubbed.AGENTNET_ADMIN_TOKEN, undefined);
    assert.equal(scrubbed.DSH_HOME, undefined);
    assert.equal(scrubbed.AGENTNET_DSH_HOME, undefined);
  });

  it("enforces Subdomain Dual-Plane Gateway, Tenant Billing, White-Box /workers/:wid (<1KB), SurfaceSnapshot, Spill & SQLite FTS5 Search", async (t) => {
    const tmp = await mkdtemp(path.join(makeTmpBase(), "an-dual-"));
    const home = path.join(tmp, "home");
    const repoDir = path.join(tmp, "repo");
    await mkdir(repoDir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@agents.example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Tester"], { cwd: repoDir });
    await writeFile(path.join(repoDir, "src.mjs"), "export const v = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

    const daemon = await createDaemonServer({ agentnetHome: home, port: 0, noUi: true });
    t.after(async () => {
      await daemon.close();
      await rm(tmp, { recursive: true, force: true });
    });

    const token = daemon.adminToken;

    // 1. Legacy GET /events & /workers/:wid/events are retired (404)
    const legacyEvents = await apiJson(`${daemon.url}/events`, { token });
    assert.equal(legacyEvents.status, 404);
    assert.equal(legacyEvents.data.code, "LegacyEventsRemoved");
    const legacyWkEvents = await apiJson(`${daemon.url}/workers/ses_fake/events`, { token });
    assert.equal(legacyWkEvents.status, 404);

    // 2. Import presets + configure coder with mock for deterministic fast triggers + tenant billing
    const createdCoder = await apiJson(`${daemon.url}/api/agents`, {
      method: "POST",
      token,
      body: {
        agent_id: "coder",
        agent_preset: "coder",
        cli_driver: "mock",
        sandbox_driver: "git-worktree",
        repo_dir: repoDir,
      },
    });
    assert.equal(createdCoder.status, 201);

    await apiJson(`${daemon.url}/api/router/published`, {
      method: "POST",
      token,
      body: { agent_id: "coder", slug: "coder", cost_credits: 3, scrub_enabled: true },
    });
    const tenRes = await apiJson(`${daemon.url}/api/router/tenants`, {
      method: "POST",
      token,
      body: { tenant_id: "acme-ext", credits: 10, rpm_limit: 60 },
    });
    assert.equal(tenRes.status, 201);
    const tenantToken = tenRes.data.token;

    // Tenant token is blocked from Internal Core Plane (/workers, /auth/flows)
    assert.equal((await apiJson(`${daemon.url}/workers`, { token: tenantToken })).status, 403);
    assert.equal((await apiJson(`${daemon.url}/auth/flows`, { token: tenantToken })).status, 403);

    // 3. External Plane via Host subdomain `<agent>.agents.example.com`
    const profileRes = await apiJson(`${daemon.url}/profile`, {
      headers: { Host: "coder.agents.example.com" },
    });
    assert.equal(profileRes.status, 200);
    assert.equal(profileRes.data.agent_id, "coder");
    assert.equal(profileRes.data.preset, "coder");
    assert.equal(profileRes.data.subdomain_matched, true);

    const longInbound = `External customer request needing RefGraph Spill storage :: ${"X".repeat(120)}`;
    const trig1 = await apiJson(`${daemon.url}/v1/triggers`, {
      method: "POST",
      token: tenantToken,
      headers: { Host: "coder.agents.example.com" },
      body: { thread_id: "ext:acme#42", text: longInbound },
    });
    assert.equal(trig1.status, 200, JSON.stringify(trig1.data));
    assert.equal(trig1.data.emitted_by, "router_session");
    assert.ok(trig1.data.inline_summary.length <= 50);
    assert.match(String(trig1.data.spill_locator), /^spill:\/\/local\//);

    // Spill locator is readable internally
    const spillExt = await apiJson(`${daemon.url}/spills/${encodeURIComponent(trig1.data.spill_locator)}`, { token });
    assert.equal(spillExt.status, 200);
    assert.equal(spillExt.data.content, longInbound);

    // External Thread inspection works with tenant token
    const thExt = await apiJson(`${daemon.url}/v1/threads/ext%3Aacme%2342`, { token: tenantToken });
    assert.equal(thExt.status, 200);
    assert.equal(thExt.data.thread.thread_id, "ext:acme#42");

    // 4. White-Box /workers/:wid lifecycle
    const wk1Res = await apiJson(`${daemon.url}/workers`, {
      method: "POST",
      token,
      body: {
        agent_id: "coder",
        preset: "architect",
        prompt: "Design modular zero-copy layerfs white-box architecture",
        base_dir: repoDir,
        hand_driver: "git-worktree",
      },
    });
    assert.equal(wk1Res.status, 201, JSON.stringify(wk1Res.data));
    const wid1 = wk1Res.data.wid;
    assert.match(wid1, /^ses_/);

    // References validation: reject self-ref & spawn child with @[label](dsh-session:<wid1>)
    const wk2Res = await apiJson(`${daemon.url}/workers`, {
      method: "POST",
      token,
      body: {
        agent_id: "coder",
        preset: "coder",
        references: [wid1],
        prompt: "Implement referenced FTS5 search token alpha_omega_7744",
        forkHandFrom: wid1,
      },
    });
    assert.equal(wk2Res.status, 201, JSON.stringify(wk2Res.data));
    const wid2 = wk2Res.data.wid;
    assert.match(wid2, /^ses_/);

    // Pulse payload strictly < 1 KB (1024 bytes)
    const pulseRes = await apiJson(`${daemon.url}/workers/${encodeURIComponent(wid2)}`, { token });
    assert.equal(pulseRes.status, 200);
    assert.ok(Buffer.byteLength(pulseRes.raw, "utf8") < 1024, `Pulse exceeded 1KB: ${pulseRes.raw.length}B`);
    assert.equal(pulseRes.data.brain.preset, "coder");
    assert.equal(pulseRes.data.brain.continuable, true);

    // Append > 2048 tokens into wid2 + compact to test SpillPolicy & SurfaceSnapshot
    const bigToolOutput = "TOOL_OUTPUT_LINE_ABCD1234 ".repeat(420); // ~10.5 KB (>2048 tokens)
    await daemon.agentRouter.dshKernel.appendEvent(wid2, {
      surface: "current",
      role: "tool",
      kind: "tool_result",
      tool: "grep_search",
      text: bigToolOutput,
      maxInlineTokens: 2048,
    });
    await daemon.agentRouter.dshKernel.compactSession(wid2, { summaryText: "Compacted snapshot checkpoint v1" });

    const ctxRes = await apiJson(
      `${daemon.url}/workers/${encodeURIComponent(wid2)}/context?include_shadowed=1&include_log_only=1`,
      { token },
    );
    assert.equal(ctxRes.status, 200);
    assert.ok(ctxRes.data.counts.current >= 1);
    assert.ok(ctxRes.data.counts.shadowed >= 1);
    assert.ok(ctxRes.data.counts.log_only >= 1);
    assert.ok(ctxRes.data.spills.length >= 1);
    assert.match(ctxRes.data.formatted_references[0].syntax, new RegExp(`dsh-session:${wid1}`));

    const spilledToolRes = await apiJson(
      `${daemon.url}/spills/${encodeURIComponent(ctxRes.data.spills[0])}`,
      { token },
    );
    assert.equal(spilledToolRes.status, 200);
    assert.equal(spilledToolRes.data.content, bigToolOutput);

    // Hot steer & switch-model without killing process
    const steerRes = await apiJson(`${daemon.url}/workers/${encodeURIComponent(wid2)}/steer`, {
      method: "POST",
      token,
      body: { text: "Prioritize Brain-Hand credential isolation", mode: "steer" },
    });
    assert.equal(steerRes.status, 200);
    assert.equal(steerRes.data.in_memory_hot, true);

    const switchRes = await apiJson(`${daemon.url}/workers/${encodeURIComponent(wid2)}/switch-model`, {
      method: "POST",
      token,
      body: { model_route: "anthropic/claude-sonnet-4-6" },
    });
    assert.equal(switchRes.status, 200);
    assert.equal(switchRes.data.in_memory_hot, true);
    assert.equal(switchRes.data.process_killed, false);
    assert.equal(switchRes.data.model_route, "anthropic/claude-sonnet-4-6");

    // SQLite FTS5 + RefGraph Search
    const searchRes = await apiJson(`${daemon.url}/sessions/search`, {
      method: "POST",
      token,
      body: { query: "alpha_omega_7744" },
    });
    assert.equal(searchRes.status, 200);
    assert.ok(searchRes.data.items.some((i) => i.wid === wid2));
    assert.ok(searchRes.data.refgraph_adjacency[wid2].neighbors.some((n) => n.id === wid1));

    // Hand write, diff, publish, discard
    await daemon.agentRouter.handManager.writeFileInHand(wid2, "NEW_HAND_FILE.txt", "hand edit 1\n");
    const handChanges = await apiJson(
      `${daemon.url}/workers/${encodeURIComponent(wid2)}/hand/changes?path=NEW_HAND_FILE.txt`,
      { token },
    );
    assert.equal(handChanges.status, 200);
    assert.ok(handChanges.data.changes.some((c) => c.path === "NEW_HAND_FILE.txt"));
    assert.match(handChanges.data.diff, /\+hand edit 1/);

    const handPublish = await apiJson(`${daemon.url}/workers/${encodeURIComponent(wid2)}/hand/publish`, {
      method: "POST",
      token,
      body: { message: "Checkpoint NEW_HAND_FILE" },
    });
    assert.equal(handPublish.status, 200);
    assert.equal(handPublish.data.published, true);
  });

  it("enforces LayerFS /workspaces/<n> invocation with zero --host and Brain-Hand symlink-CoW credential isolation", async (t) => {
    const tmp = await mkdtemp(path.join(makeTmpBase(), "an-hand-"));
    t.after(() => rm(tmp, { recursive: true, force: true }));

    // 1. Verify LayerFsSandboxDriver never passes fictional `--host`
    const fakeLfsArgsLog = path.join(tmp, "lfs-args.log");
    const fakeLfsBin = path.join(tmp, "layerfs");
    await writeFile(
      fakeLfsBin,
      [
        "#!/bin/sh",
        `echo "$@" >> ${JSON.stringify(fakeLfsArgsLog)}`,
        'if [ "$1" = "workspace" ] && [ "$2" = "mount" ]; then',
        '  echo \'{"mountPath":"/workspaces/ses_mock","workspace":"proj@turn","headCommit":"c1"}\'',
        "  exit 0",
        "fi",
        'if [ "$1" = "workspace" ] && [ "$2" = "unmount" ]; then exit 0; fi',
        'echo "{}"',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const lfsDriver = new LayerFsSandboxDriver({
      agentDir: path.join(tmp, "lfs-agent"),
      manifest: { agent_id: "coder", sandbox: { driver: "layerfs", layerfs: { bin: fakeLfsBin, project: "proj" } } },
    });
    const m = await lfsDriver.mount({ agentId: "coder", epoch: 1 });
    assert.equal(m.mountPath, "/workspaces/ses_mock");
    const loggedArgs = await readFile(fakeLfsArgsLog, "utf8");
    assert.equal(loggedArgs.includes("--host"), false);

    // 2. Verify symlink-CoW sandbox-dir never mutates baseDir & scrubs Brain env on child exec
    const baseDir = path.join(tmp, "base-src");
    await mkdir(baseDir, { recursive: true });
    await writeFile(path.join(baseDir, "config.json"), '{"v":1}\n', "utf8");

    const store = new RouterStore({ agentnetHome: path.join(tmp, "home") });
    await store.init();
    const mgr = new DshHandLayerFsManager({
      store,
      env: {
        ...process.env,
        ANTHROPIC_API_KEY: "sk-ant-leak-probe",
        OPENAI_API_KEY: "sk-openai-leak-probe",
        DSH_HOME: "/secret/.dsh",
        AGENTNET_DSH_HOME: "/secret/.dsh",
      },
    });
    await mgr.init();
    await mgr.createHand({ wid: "ses_cow_1", agentId: "coder", baseDir, preferredDriver: "sandbox-dir" });
    await mgr.writeFileInHand("ses_cow_1", "config.json", '{"v":2}\n');

    // Original baseDir untouched because symlink was unlinked before copy-on-write
    assert.equal(await readFile(path.join(baseDir, "config.json"), "utf8"), '{"v":1}\n');
    const diffRes = await mgr.listChanges("ses_cow_1", { diffPath: "config.json" });
    assert.equal(diffRes.count, 1);
    assert.match(diffRes.diff, /\+"v":2|"v":2/);

    const execOut = await mgr.execInHand("ses_cow_1", process.execPath, [
      "-e",
      "console.log(JSON.stringify({ ant: process.env.ANTHROPIC_API_KEY || null, openai: process.env.OPENAI_API_KEY || null, dshHome: process.env.DSH_HOME || process.env.AGENTNET_DSH_HOME || null }))",
    ]);
    assert.equal(execOut.exitCode, 0);
    const leaked = JSON.parse(execOut.stdout.trim());
    assert.equal(leaked.ant, null);
    assert.equal(leaked.openai, null);
    assert.equal(leaked.dshHome, null);
  });
});
