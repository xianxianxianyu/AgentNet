import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createDaemonServer } from "../../daemon/src/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN = path.resolve(__dirname, "../bin/agentnet.mjs");

function makeTmpDir(prefix = "an-cli-") {
  const base = fs.existsSync("/private/tmp") ? "/private/tmp" : os.tmpdir();
  return fs.mkdtempSync(path.join(base, prefix));
}

function runCli(args, { env = {}, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(process.execPath, [CLI_BIN, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => {
      stdout += c;
    });
    child.stderr.on("data", (c) => {
      stderr += c;
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ code: -1, stdout, stderr: `${stderr}\nCLI timed out`, ms: Date.now() - t0 });
    }, timeoutMs);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr, ms: Date.now() - t0 });
    });
  });
}

describe("@agentnet/cli standalone client", () => {
  it("prints root help and capabilities manifest with zero deps", async () => {
    const help = await runCli(["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /Standalone AgentNet CLI/);

    const caps = await runCli(["capabilities", "--json"]);
    assert.equal(caps.code, 0);
    const parsed = JSON.parse(caps.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.default_port, 4847);
    assert.equal(parsed.service, "com.agentnet.daemon");
    assert.ok(parsed.protocol.cli_drivers.includes("dsh"));
    assert.ok(parsed.protocol.cli_drivers.includes("mock"));
    assert.deepEqual(parsed.protocol.role_presets, ["router", "watchdog", "architect", "coder", "researcher"]);
    assert.ok(parsed.protocol.oauth_providers.includes("google-ai-ultra"));
    assert.ok(parsed.protocol.sandbox_drivers.includes("layerfs"));
    assert.ok("version" in parsed.runtime.cli_drivers.mock);
  });

  it("never creates files under AGENTNET_HOME when acting as HTTP/UDS client", async (t) => {
    const tmp = makeTmpDir();
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const serverHome = path.join(tmp, "server-home");
    const nonExistentClientHome = path.join(tmp, "client-never-created");

    const daemon = await createDaemonServer({
      agentnetHome: serverHome,
      port: 0,
      noUi: true,
    });
    t.after(() => daemon.close());

    const psRes = await runCli([
      "ps",
      "--json",
      "--url",
      daemon.url,
      "--home",
      nonExistentClientHome,
      "--token",
      daemon.adminToken,
    ]);
    assert.equal(psRes.code, 0, psRes.stderr);
    assert.equal(JSON.parse(psRes.stdout).ok, true);
    assert.equal(fs.existsSync(nonExistentClientHome), false);

    const statusRes = await runCli([
      "status",
      "--json",
      "--url",
      daemon.url,
      "--home",
      nonExistentClientHome,
      "--token",
      daemon.adminToken,
    ]);
    assert.equal(statusRes.code, 0, statusRes.stderr);
    assert.equal(JSON.parse(statusRes.stdout).ok, true);
    assert.equal(fs.existsSync(nonExistentClientHome), false);
  });

  it("executes agent + router + publish + tenant workflows over HTTP and aliases", async (t) => {
    const tmp = makeTmpDir();
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const home = path.join(tmp, "home");
    const daemon = await createDaemonServer({
      agentnetHome: home,
      port: 0,
      noUi: true,
    });
    t.after(() => daemon.close());

    const env = {
      AGENTNET_HOME: home,
      AGENTNET_URL: daemon.url,
      AGENTNET_ADMIN_TOKEN: daemon.adminToken,
    };

    const createRes = await runCli(
      ["create", "coder", "--cli", "mock", "--caps", "code,review", "--json"],
      { env },
    );
    assert.equal(createRes.code, 0, `${createRes.stdout}\n${createRes.stderr}`);
    const createdData = JSON.parse(createRes.stdout);
    assert.equal(createdData.agent?.agent_id || createdData.agent_id, "coder");

    const psAlias = await runCli(["agent", "ps", "--json"], { env });
    assert.equal(psAlias.code, 0);
    assert.equal(JSON.parse(psAlias.stdout).agents.length, 1);

    const inspectRes = await runCli(["inspect", "coder"], { env });
    assert.equal(inspectRes.code, 0);
    const inspectData = JSON.parse(inspectRes.stdout);
    assert.equal(inspectData.agent?.agent_id || inspectData.agent_id, "coder");

    const sendRes = await runCli(
      ["send", "--to", "coder", "--text", "ping via cli", "--wait-reply", "--json"],
      { env },
    );
    assert.equal(sendRes.code, 0, `${sendRes.stdout}\n${sendRes.stderr}`);
    const sendData = JSON.parse(sendRes.stdout);
    assert.equal(sendData.ok, true);
    assert.match(sendData.reply?.text || "", /mock|coder/i);

    const logsRes = await runCli(["logs", "coder", "--json"], { env });
    assert.equal(logsRes.code, 0, `${logsRes.stdout}\n${logsRes.stderr}`);
    const logsData = JSON.parse(logsRes.stdout);
    assert.ok(Array.isArray(logsData.logs || logsData.entries));

    const routerStatus = await runCli(["router", "status", "--json"], { env });
    assert.equal(routerStatus.code, 0, `${routerStatus.stdout}\n${routerStatus.stderr}`);
    const peerList = await runCli(["peer", "list", "--json"], { env });
    assert.equal(peerList.code, 0, `${peerList.stdout}\n${peerList.stderr}`);
    const upstreamShow = await runCli(["upstream", "show", "--json"], { env });
    assert.equal(upstreamShow.code, 0, `${upstreamShow.stdout}\n${upstreamShow.stderr}`);
    const inboxRes = await runCli(["inbox", "--agent", "coder", "--json"], { env });
    assert.equal(inboxRes.code, 0, `${inboxRes.stdout}\n${inboxRes.stderr}`);
    const dlqList = await runCli(["dlq", "list", "--json"], { env });
    assert.equal(dlqList.code, 0, `${dlqList.stdout}\n${dlqList.stderr}`);
    const gcRes = await runCli(["gc", "--json"], { env });
    assert.equal(gcRes.code, 0, `${gcRes.stdout}\n${gcRes.stderr}`);

    const pubRes = await runCli(
      ["publish", "coder", "--slug", "coder-api", "--cost-credits", "2"],
      { env },
    );
    assert.equal(pubRes.code, 0, `${pubRes.stdout}\n${pubRes.stderr}`);

    const listPub = await runCli(["published"], { env });
    assert.equal(listPub.code, 0);
    assert.ok(JSON.parse(listPub.stdout).endpoints.some((e) => e.slug === "coder-api"));

    const tenantCreate = await runCli(["tenant", "create", "acme", "--credits", "50"], { env });
    assert.equal(tenantCreate.code, 0, `${tenantCreate.stdout}\n${tenantCreate.stderr}`);
    const tenantTopup = await runCli(["tenant", "topup", "acme", "25"], { env });
    assert.equal(tenantTopup.code, 0, `${tenantTopup.stdout}\n${tenantTopup.stderr}`);

    const unpubRes = await runCli(["unpublish", "coder-api"], { env });
    assert.equal(unpubRes.code, 0, `${unpubRes.stdout}\n${unpubRes.stderr}`);

    const ident = await runCli(["identity", "--json"], { env });
    assert.equal(ident.code, 0, `${ident.stdout}\n${ident.stderr}`);
    assert.ok(JSON.parse(ident.stdout).node_id);

    const rmRes = await runCli(["remove", "coder", "--purge", "--json"], { env });
    assert.equal(rmRes.code, 0);
  });

  it("supports v4 thread, worker, recall, speculative, watchdog, byom, trigger, overview & approve commands", async (t) => {
    const tmp = makeTmpDir("an-cli-v4-");
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const home = path.join(tmp, "home");
    const daemon = await createDaemonServer({
      agentnetHome: home,
      port: 0,
      noUi: true,
    });
    t.after(() => daemon.close());

    const env = {
      AGENTNET_HOME: home,
      AGENTNET_URL: daemon.url,
      AGENTNET_ADMIN_TOKEN: daemon.adminToken,
    };

    assert.equal((await runCli(["create", "v4bot", "--cli", "mock", "--avatar", "jake_wizard", "--json"], { env })).code, 0);

    const trig = await runCli(
      ["trigger", "v4bot", "--text", "Inspect failing tests and summarize full stack trace details beyond fifty characters", "--thread", "pr:org#99", "--channel", "github_pr", "--json"],
      { env },
    );
    assert.equal(trig.code, 0, `${trig.stdout}\n${trig.stderr}`);
    const trigData = JSON.parse(trig.stdout);
    assert.equal(trigData.route_path, "slow_path");

    const thList = await runCli(["thread", "list", "--json"], { env });
    assert.equal(thList.code, 0);
    assert.ok(JSON.parse(thList.stdout).threads.some((th) => th.thread_id === "pr:org#99"));

    const thShow = await runCli(["thread", "show", "pr:org#99", "--json"], { env });
    assert.equal(thShow.code, 0);

    const fpTrig = await runCli(
      ["trigger", "v4bot", "--text", "Follow up check", "--thread", "pr:org#99", "--json"],
      { env },
    );
    assert.equal(fpTrig.code, 0, fpTrig.stderr);
    assert.equal(JSON.parse(fpTrig.stdout).route_path, "fast_path");

    const recallRes = await runCli(["recall", trigData.trigger.trigger_id, "--hops", "2", "--expand-cas", "--json"], { env });
    assert.equal(recallRes.code, 0, `${recallRes.stdout}\n${recallRes.stderr}`);
    assert.ok(JSON.parse(recallRes.stdout).node_count >= 2);

    const thTakeover = await runCli(["thread", "takeover", "pr:org#99", "--json"], { env });
    assert.equal(thTakeover.code, 0);
    assert.equal(JSON.parse(thTakeover.stdout).thread.takeover_by_human, true);
    const thResume = await runCli(["thread", "resume", "pr:org#99", "--json"], { env });
    assert.equal(thResume.code, 0);
    assert.equal(JSON.parse(thResume.stdout).thread.takeover_by_human, false);

    const specRun = await runCli(["speculative", "run", "v4bot", "--clue", "flake test", "--verify", "exit 0", "--json"], { env });
    assert.equal(specRun.code, 0, specRun.stderr);
    assert.equal(JSON.parse(specRun.stdout).promoted, true);

    const specList = await runCli(["speculative", "list", "--json"], { env });
    assert.equal(specList.code, 0);
    assert.ok(JSON.parse(specList.stdout).count >= 1);

    const wkList = await runCli(["worker", "list", "--json"], { env });
    assert.equal(wkList.code, 0);
    assert.ok(JSON.parse(wkList.stdout).count >= 1);

    const wdTick = await runCli(["watchdog", "tick", "--json"], { env });
    assert.equal(wdTick.code, 0);
    const wdAsk = await runCli(["watchdog", "ask", "status", "--max-loops", "4", "--json"], { env });
    assert.equal(wdAsk.code, 0);
    assert.equal(JSON.parse(wdAsk.stdout).policy.max_loop_repeats, 4);

    const byomReg = await runCli(["byom", "register", "gpu-box", "--caps", "cuda", "--json"], { env });
    assert.equal(byomReg.code, 0, byomReg.stderr);
    const byomList = await runCli(["byom", "list", "--json"], { env });
    assert.equal(byomList.code, 0);
    assert.equal(JSON.parse(byomList.stdout).count, 1);
    assert.equal((await runCli(["byom", "remove", "gpu-box", "--json"], { env })).code, 0);

    const ov = await runCli(["overview", "v4bot", "--json"], { env });
    assert.equal(ov.code, 0);
    assert.equal(JSON.parse(ov.stdout).overview.agent_id, "v4bot");
  });

  it("supports direct Unix Domain Socket (--socket / AGENTNET_SOCKET) transport", async (t) => {
    const tmp = makeTmpDir("an-uds-");
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const home = path.join(tmp, "h");
    const sockPath = path.join(tmp, "tn.sock");
    const daemon = await createDaemonServer({
      agentnetHome: home,
      port: 0,
      noUi: true,
      tailnetSocketPath: sockPath,
    });
    t.after(() => daemon.close());

    const res = await runCli([
      "status",
      "--json",
      "--socket",
      sockPath,
      "--token",
      daemon.adminToken,
    ]);
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
  });

  it("supports `agentnet agent create/list/inspect` with first-class name, and auth/worker/search commands", async (t) => {
    const tmp = makeTmpDir("an-cli-import-");
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const home = path.join(tmp, "h");
    const daemon = await createDaemonServer({ agentnetHome: home, port: 0, noUi: true });
    t.after(() => daemon.close());

    const env = {
      AGENTNET_HOME: home,
      AGENTNET_URL: daemon.url,
      AGENTNET_ADMIN_TOKEN: daemon.adminToken,
    };

    const createCn = await runCli(
      [
        "agent",
        "create",
        "pm-helper",
        "--name",
        "产品助手",
        "--purpose",
        "需求拆解与 PRD 评审",
        "--capabilities",
        "cap:product,cap:prd",
      ],
      { env },
    );
    assert.equal(createCn.code, 0, `${createCn.stdout}\n${createCn.stderr}`);
    assert.match(createCn.stdout, /产品助手/);
    assert.match(createCn.stdout, /pm-helper/);

    const createAscii = await runCli(
      ["agent", "create", "--name", "Doc Writer", "--purpose", "Documentation synthesis", "--json"],
      { env },
    );
    assert.equal(createAscii.code, 0, `${createAscii.stdout}\n${createAscii.stderr}`);
    const asciiJson = JSON.parse(createAscii.stdout);
    assert.equal(asciiJson.ok, true);
    assert.equal(asciiJson.agent.sa_id, "doc-writer");
    assert.equal(asciiJson.agent.name, "Doc Writer");

    const listText = await runCli(["agent", "list"], { env });
    assert.equal(listText.code, 0, `${listText.stdout}\n${listText.stderr}`);
    assert.match(listText.stdout, /NAME/);
    assert.match(listText.stdout, /产品助手/);
    assert.match(listText.stdout, /Doc Writer/);
    assert.match(listText.stdout, /小鱼/);

    const inspectText = await runCli(["agent", "inspect", "pm-helper"], { env });
    assert.equal(inspectText.code, 0, `${inspectText.stdout}\n${inspectText.stderr}`);
    assert.match(inspectText.stdout, /Name:\s+产品助手/);
    assert.match(inspectText.stdout, /SA_ID:\s+pm-helper/);

    // Verify new auth, worker, and search CLI verbs
    const flowsRes = await runCli(["auth", "flows", "--json"], { env });
    assert.equal(flowsRes.code, 0, flowsRes.stderr);
    const flowsJson = JSON.parse(flowsRes.stdout);
    assert.equal(flowsJson.ok, true);
    assert.ok(flowsJson.flows.some((f) => f.provider === "anthropic"));
    assert.ok(flowsJson.flows.some((f) => f.provider === "google-ai-ultra"));

    const keyLogin = await runCli(["auth", "login", "apiconnect", "--api-key", "sk-cli-test-12345", "--json"], { env });
    assert.equal(keyLogin.code, 0, keyLogin.stderr);
    assert.equal(JSON.parse(keyLogin.stdout).flow.configured, true);

    const wkCreate = await runCli(
      ["worker", "create", "--preset", "coder", "--text", "CLI SQLite FTS5 search probe token xyz987", "--json"],
      { env },
    );
    assert.equal(wkCreate.code, 0, wkCreate.stderr);
    const createdWid = JSON.parse(wkCreate.stdout).wid;
    assert.match(createdWid, /^ses_/);

    const wkInspect = await runCli(["worker", "inspect", createdWid, "--json"], { env });
    assert.equal(wkInspect.code, 0, wkInspect.stderr);
    assert.ok(Buffer.byteLength(wkInspect.stdout, "utf8") < 1024);

    const searchRes = await runCli(["search", "xyz987", "--json"], { env });
    assert.equal(searchRes.code, 0, searchRes.stderr);
    const searchJson = JSON.parse(searchRes.stdout);
    assert.equal(searchJson.ok, true);
    assert.ok(searchJson.items.some((i) => i.wid === createdWid));
  });
});
