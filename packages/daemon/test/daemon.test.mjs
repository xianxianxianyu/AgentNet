import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ENV_VARS } from "../../protocol/src/index.mjs";
import { createDaemonServer } from "../src/server.mjs";
import {
  buildDshArgs,
  buildDshSdkArgs,
  clearCliVersionCache,
  detectAvailableCliDrivers,
  parseDshEvent,
  resolveCliBinary,
} from "../src/agent/dsh-runtime.mjs";
import { buildCleanChildEnv } from "../src/agent/agent-runner.mjs";
import * as ObscuraDriver from "../src/agent/obscura-driver.mjs";
import {
  GitWorktreeSandboxDriver,
  LayerFsSandboxDriver,
} from "../src/agent/sandbox-driver.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const CLI_BIN = path.join(REPO_ROOT, "packages", "cli", "bin", "agentnet.mjs");
const DASHBOARD_DIST = path.join(REPO_ROOT, "packages", "dashboard", "dist");

function makeTmpBase() {
  return existsSync("/private/tmp") ? "/private/tmp" : os.tmpdir();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pollUntil(fn, { timeoutMs = 8000, intervalMs = 60, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastVal = null;
  while (Date.now() < deadline) {
    lastVal = await fn();
    if (lastVal) return lastVal;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label} (last=${JSON.stringify(lastVal)})`);
}

async function apiJson(url, { method = "GET", token = "", headers = {}, body = undefined } = {}) {
  const reqHeaders = { Accept: "application/json", ...headers };
  if (token && !reqHeaders.Authorization) reqHeaders.Authorization = `Bearer ${token}`;
  let rawBody;
  if (body !== undefined) {
    rawBody = typeof body === "string" ? body : JSON.stringify(body);
    if (!reqHeaders["Content-Type"]) reqHeaders["Content-Type"] = "application/json; charset=utf-8";
  }
  const res = await fetch(url, { method, headers: reqHeaders, body: rawBody });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  return { status: res.status, headers: res.headers, data };
}

function runCliAsync(args, env = {}, { timeoutMs = 20_000 } = {}) {
  return new Promise((resolve) => {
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
      resolve({ status: -1, stdout, stderr: `${stderr}\nCLI timed out` });
    }, timeoutMs);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ status: code ?? 1, stdout, stderr });
    });
  });
}

async function writeDeterministicBlob(filePath, sizeBytes) {
  const hash = createHash("sha256");
  const chunk = Buffer.alloc(65_536, 0x5a);
  const ws = createWriteStream(filePath);
  let remaining = sizeBytes;
  while (remaining > 0) {
    const slice = remaining >= chunk.length ? chunk : chunk.subarray(0, remaining);
    hash.update(slice);
    if (!ws.write(slice)) {
      await new Promise((r) => ws.once("drain", r));
    }
    remaining -= slice.length;
  }
  await new Promise((r, rej) => {
    ws.end(r);
    ws.on("error", rej);
  });
  return { sha256: hash.digest("hex"), size: sizeBytes };
}

function streamPutBlob(urlStr, { token, filePath, size, filename, recipients = [] }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname,
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/octet-stream",
          "Content-Length": String(size),
          "X-Blob-Filename": filename,
          "X-Blob-Recipients": recipients.join(","),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let data;
          try {
            data = JSON.parse(text);
          } catch {
            data = { raw: text };
          }
          resolve({ status: res.statusCode, data });
        });
      },
    );
    req.on("error", reject);
    createReadStream(filePath).pipe(req);
  });
}

function streamPutBuffer(urlStr, { token, buffer, filename, recipients = [], ttlMs = null, chunked = false }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const headers = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/octet-stream",
      "X-Blob-Filename": filename,
      "X-Blob-Recipients": recipients.join(","),
    };
    if (!chunked) headers["Content-Length"] = String(buffer.length);
    if (ttlMs !== null && ttlMs !== undefined) headers["X-Blob-Ttl-Ms"] = String(ttlMs);
    let responded = false;
    const req = http.request(
      { hostname: parsed.hostname, port: parsed.port, path: parsed.pathname, method: "PUT", headers },
      (res) => {
        responded = true;
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let data;
          try {
            data = JSON.parse(text);
          } catch {
            data = { raw: text };
          }
          resolve({ status: res.statusCode, data });
        });
      },
    );
    req.on("error", (err) => {
      if (!responded) reject(err);
    });
    if (chunked) {
      const mid = Math.floor(buffer.length / 2);
      req.write(buffer.subarray(0, mid));
      req.write(buffer.subarray(mid));
      req.end();
    } else {
      req.end(buffer);
    }
  });
}

function execBinAsync(bin, args, { cwd = undefined, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { cwd, env, encoding: "utf8", timeout: 15_000 }, (err, stdout, stderr) => {
      if (err) {
        const wrapped = new Error(`${bin} ${args.join(" ")} failed: ${(stderr || stdout || err.message).trim()}`);
        wrapped.status = typeof err.code === "number" ? err.code : 1;
        reject(wrapped);
        return;
      }
      resolve({ stdout: stdout || "", stderr: stderr || "" });
    });
  });
}

async function assertPermissionsTree(dirPath) {
  assert.equal((await stat(dirPath)).mode & 0o777, 0o700, `expected 0700 dir: ${dirPath}`);
  for (const name of await readdir(dirPath)) {
    const full = path.join(dirPath, name);
    const st = await stat(full);
    if (st.isDirectory()) {
      await assertPermissionsTree(full);
    } else if (st.isFile()) {
      assert.equal(st.mode & 0o777, 0o600, `expected 0600 file: ${full}`);
    }
  }
}

function udsRequestJson(socketPath, reqPath, { method = "GET", headers = {}, body = undefined } = {}) {
  return new Promise((resolve, reject) => {
    const rawBody = body !== undefined ? (typeof body === "string" ? body : JSON.stringify(body)) : null;
    const reqHeaders = { Accept: "application/json", ...headers };
    if (rawBody !== null) {
      reqHeaders["Content-Type"] = "application/json; charset=utf-8";
      reqHeaders["Content-Length"] = String(Buffer.byteLength(rawBody, "utf8"));
    }
    const req = http.request(
      { socketPath, path: reqPath, method, headers: reqHeaders },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let data;
          try {
            data = text ? JSON.parse(text) : null;
          } catch {
            data = { raw: text };
          }
          resolve({ status: res.statusCode, data, headers: res.headers });
        });
      },
    );
    req.on("error", reject);
    if (rawBody !== null) req.write(rawBody);
    req.end();
  });
}

describe("AgentNet Headless (--no-ui) Daemon Mode", () => {
  it("disables static Dashboard HTML/assets with 404 UiDisabled while keeping full router/agent/console APIs active", async (t) => {
    const tmp = await mkdtemp(path.join(makeTmpBase(), "an-noui-"));
    let daemon = null;
    t.after(async () => {
      if (daemon) await daemon.close();
      await rm(tmp, { recursive: true, force: true });
    });

    daemon = await createDaemonServer({
      agentnetHome: path.join(tmp, "home"),
      port: 0,
      noUi: true,
    });

    assert.equal(daemon.uiEnabled, false);
    const rootRes = await apiJson(`${daemon.url}/`);
    assert.equal(rootRes.status, 404);
    assert.equal(rootRes.data.code, "UiDisabled");

    const health = await apiJson(`${daemon.url}/api/health`);
    assert.equal(health.status, 200);
    assert.equal(health.data.uiEnabled, false);

    const createRes = await apiJson(`${daemon.url}/api/agents`, {
      method: "POST",
      token: daemon.adminToken,
      body: { agent_id: "headless-bot", cli_driver: "mock", mode: "on_demand" },
    });
    assert.equal(createRes.status, 201);

    const replyRes = await apiJson(`${daemon.url}/api/router/messages?wait_reply=true&timeout_ms=8000`, {
      method: "POST",
      token: daemon.adminToken,
      body: { from: "owner", to: "headless-bot", kind: "task.request", text: "headless ping" },
    });
    assert.equal(replyRes.status, 200);
    assert.equal(JSON.parse(replyRes.data.reply.text).agent_id, "headless-bot");
  });
});

describe("AgentNet Phase 1: Dual-Tier Router + Isolated Runners + Security Boundaries", () => {
  let tmpDir;
  let agentnetHome;
  let daemon;
  let adminToken;
  let alphaToken;
  let prevDaemonTokenEnv;
  let betaFirstPid = null;
  let betaPersistedSessionId = null;

  before(async () => {
    tmpDir = await mkdtemp(path.join(makeTmpBase(), "an-p1-"));
    agentnetHome = path.join(tmpDir, "home");

    prevDaemonTokenEnv = process.env.AGENTNET_DAEMON_TOKEN;
    process.env.AGENTNET_DAEMON_TOKEN = "daemon-parent-secret-must-never-leak";

    daemon = await createDaemonServer({
      agentnetHome,
      repoRoot: REPO_ROOT,
      port: 0,
      noUi: true,
    });
    adminToken = daemon.adminToken;
    assert.ok(adminToken && adminToken.startsWith("an_adm_"));

    assert.equal(
      (
        await apiJson(`${daemon.url}/api/agents`, {
          method: "POST",
          token: adminToken,
          body: { agent_id: "agent-alpha", role: "Coordinator", cli_driver: "mock", mode: "on_demand", idle_ttl_sec: 2 },
        })
      ).status,
      201,
    );
    assert.equal(
      (
        await apiJson(`${daemon.url}/api/agents`, {
          method: "POST",
          token: adminToken,
          body: { agent_id: "agent-beta", role: "Specialist", cli_driver: "mock", mode: "on_demand", idle_ttl_sec: 1 },
        })
      ).status,
      201,
    );

    alphaToken = (await readFile(path.join(agentnetHome, "agents", "agent-alpha", "token"), "utf8")).trim();
    const betaToken = (await readFile(path.join(agentnetHome, "agents", "agent-beta", "token"), "utf8")).trim();
    assert.match(alphaToken, /^an_agt_agent-alpha_/);
    assert.match(betaToken, /^an_agt_agent-beta_/);

    assert.equal((await stat(path.join(agentnetHome, "router"))).mode & 0o777, 0o700);
    assert.equal((await stat(path.join(agentnetHome, "router", "admin.token"))).mode & 0o777, 0o600);
    assert.equal((await stat(path.join(agentnetHome, "agents", "agent-beta", "token"))).mode & 0o777, 0o600);
    const regRaw = await readFile(path.join(agentnetHome, "router", "registry.json"), "utf8");
    assert.ok(!regRaw.includes(alphaToken));
    assert.ok(!regRaw.includes(betaToken));
  });

  after(async () => {
    if (daemon) await daemon.close();
    if (prevDaemonTokenEnv === undefined) delete process.env.AGENTNET_DAEMON_TOKEN;
    else process.env.AGENTNET_DAEMON_TOKEN = prevDaemonTokenEnv;
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
  });

  it("Case 1: on_demand Wake-on-Message -> isolated Runner -> warm reuse -> idle TTL auto-unmount & sleep", async () => {
    const psBefore = await apiJson(`${daemon.url}/api/agents`, { token: adminToken });
    const betaBefore = psBefore.data.agents.find((a) => a.agent_id === "agent-beta");
    assert.equal(betaBefore.state, "dormant");
    assert.equal(betaBefore.pid, null);

    const firstRes = await apiJson(`${daemon.url}/api/router/messages?wait_reply=true&timeout_ms=10000`, {
      method: "POST",
      token: alphaToken,
      body: { from: "agent-alpha", to: "agent-beta", kind: "task.request", text: "hello turn 1" },
    });
    assert.equal(firstRes.status, 200, JSON.stringify(firstRes.data));
    const reply1 = JSON.parse(firstRes.data.reply.text);
    assert.equal(reply1.agent_id, "agent-beta");
    assert.equal(reply1.turn, 1);
    assert.ok(Number.isInteger(reply1.pid) && reply1.pid !== process.pid);
    betaFirstPid = reply1.pid;
    betaPersistedSessionId = reply1.cli_session_id;

    const inspectWarm = await apiJson(`${daemon.url}/api/agents/agent-beta`, { token: adminToken });
    assert.equal(inspectWarm.data.agent.pid, betaFirstPid);
    assert.equal(inspectWarm.data.agent.sandbox.mounted, true);
    assert.equal(inspectWarm.data.agent.sandbox.mount_count, 1);

    const t0 = Date.now();
    const secondRes = await apiJson(`${daemon.url}/api/router/messages?wait_reply=true&timeout_ms=5000`, {
      method: "POST",
      token: alphaToken,
      body: { from: "agent-alpha", to: "agent-beta", kind: "task.request", text: "hello turn 2 warm" },
    });
    assert.equal(secondRes.status, 200);
    const reply2 = JSON.parse(secondRes.data.reply.text);
    assert.equal(reply2.pid, betaFirstPid);
    assert.equal(reply2.turn, 2);
    assert.ok(Date.now() - t0 < 500);

    const inspectWarm2 = await apiJson(`${daemon.url}/api/agents/agent-beta`, { token: adminToken });
    assert.equal(inspectWarm2.data.agent.sandbox.mount_count, 1);

    const dormantAgent = await pollUntil(
      async () => {
        const res = await apiJson(`${daemon.url}/api/agents/agent-beta`, { token: adminToken });
        return res.data?.agent?.state === "dormant" && res.data?.agent?.pid === null ? res.data.agent : null;
      },
      { timeoutMs: 4000, intervalMs: 80, label: "agent-beta sleep to dormant" },
    );
    assert.equal(dormantAgent.sandbox.mounted, false);
    assert.ok(dormantAgent.sandbox.unmount_count >= 1);
    assert.equal(existsSync(path.join(agentnetHome, "agents", "agent-beta", "runner.lock")), false);
  });

  it("Case 2: preserves cli_session_id and multi-turn history across dormant sleep cycles", async () => {
    const thirdRes = await apiJson(`${daemon.url}/api/router/messages?wait_reply=true&timeout_ms=10000`, {
      method: "POST",
      token: alphaToken,
      body: {
        from: "agent-alpha",
        to: "agent-beta",
        kind: "task.request",
        text: "please report history",
        payload: { mock_action: "history" },
      },
    });
    assert.equal(thirdRes.status, 200);
    const reply3 = JSON.parse(thirdRes.data.reply.text);
    assert.notEqual(reply3.pid, betaFirstPid);
    assert.equal(reply3.cli_session_id, betaPersistedSessionId);
    assert.equal(reply3.total_turns, 3);
    assert.equal(reply3.history.length, 3);
  });

  it("Case 3: enforces Clean Env isolation, 403 SenderSpoofRejected, 413 ControlFrameTooLarge, and runner.lock exclusivity", async () => {
    const auditRes = await apiJson(`${daemon.url}/api/router/messages?wait_reply=true&timeout_ms=10000`, {
      method: "POST",
      token: adminToken,
      body: {
        from: "owner",
        to: "agent-alpha",
        kind: "task.request",
        text: "audit env and spoof",
        payload: { mock_action: "env_audit", spoof_from: "agent-beta", spoof_to: "owner" },
      },
    });
    assert.equal(auditRes.status, 200);
    const audit = JSON.parse(auditRes.data.reply.text);
    assert.equal(audit.has_admin_token, false);
    assert.equal(audit.has_agent_token, true);
    assert.equal(audit.env_agent_id, "agent-alpha");
    assert.equal(audit.spoof_status, 403);
    assert.equal(audit.spoof_code, "SenderSpoofRejected");

    const hugeRes = await apiJson(`${daemon.url}/api/router/messages`, {
      method: "POST",
      token: alphaToken,
      body: { from: "agent-alpha", to: "agent-beta", kind: "task.request", text: "x".repeat(17_000) },
    });
    assert.equal(hugeRes.status, 413);
    assert.equal(hugeRes.data.code, "ControlFrameTooLarge");

    const dupRunner = await runCliAsync(
      ["runner", "--id", "agent-alpha", "--home", agentnetHome, "--url", daemon.url],
      { AGENTNET_HOME: agentnetHome, AGENTNET_URL: daemon.url },
    );
    assert.notEqual(dupRunner.status, 0);
    assert.match(dupRunner.stderr + dupRunner.stdout, /RunnerLockHeld/i);
  });

  it("Case 4: mode=daemon auto-starts, self-heals after SIGKILL, and streams state changes to /api/events", async () => {
    const sseController = new AbortController();
    const sseEvents = [];
    const sseRes = await fetch(`${daemon.url}/api/events`, { signal: sseController.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = "";
    const sseLoop = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          sseBuf += decoder.decode(value, { stream: true });
          const chunks = sseBuf.split(/\r?\n\r?\n/);
          sseBuf = chunks.pop() || "";
          for (const frame of chunks) {
            for (const line of frame.split(/\r?\n/)) {
              if (!line.startsWith("data:")) continue;
              try {
                sseEvents.push(JSON.parse(line.slice(5).trim()));
              } catch {}
            }
          }
        }
      } catch {}
    })();

    try {
      assert.equal(
        (
          await apiJson(`${daemon.url}/api/agents`, {
            method: "POST",
            token: adminToken,
            body: { agent_id: "agent-keeper", cli_driver: "mock", mode: "daemon", max_restart_backoff_sec: 2 },
          })
        ).status,
        201,
      );

      const keeper1 = await pollUntil(
        async () => {
          const r = await apiJson(`${daemon.url}/api/agents/agent-keeper`, { token: adminToken });
          return r.data?.agent?.state === "idle_warm" && r.data?.agent?.pid ? r.data.agent : null;
        },
        { timeoutMs: 5000, intervalMs: 60, label: "agent-keeper initial idle_warm" },
      );

      const psCli = await runCliAsync(["ps", "--json", "--home", agentnetHome, "--url", daemon.url], {
        AGENTNET_HOME: agentnetHome,
        AGENTNET_URL: daemon.url,
      });
      assert.equal(psCli.status, 0);
      assert.ok(JSON.parse(psCli.stdout).agents.some((a) => a.agent_id === "agent-keeper" && a.pid === keeper1.pid));

      process.kill(keeper1.pid, "SIGKILL");

      const keeper2 = await pollUntil(
        async () => {
          const r = await apiJson(`${daemon.url}/api/agents/agent-keeper`, { token: adminToken });
          return r.data?.agent?.state === "idle_warm" && r.data?.agent?.pid && r.data.agent.pid !== keeper1.pid
            ? r.data.agent
            : null;
        },
        { timeoutMs: 6000, intervalMs: 80, label: "agent-keeper recovery" },
      );
      assert.notEqual(keeper2.pid, keeper1.pid);

      await pollUntil(
        () =>
          sseEvents.some((e) => e.agent_id === "agent-keeper" && e.type === "agent.state.changed" && e.crashed) &&
          sseEvents.some((e) => e.agent_id === "agent-keeper" && e.state === "idle_warm" && e.pid === keeper2.pid),
        { timeoutMs: 3000, intervalMs: 40, label: "SSE crash & recovery events" },
      );
    } finally {
      sseController.abort();
      await sseLoop;
    }
  });

  it("Case 5: delivers online Control Lane ephemeral signals without inbox persistence and drops offline ephemeral without waking", async () => {
    const ephOnline = await apiJson(`${daemon.url}/api/router/messages`, {
      method: "POST",
      token: alphaToken,
      body: {
        from: "agent-alpha",
        to: "agent-keeper",
        kind: "signal.heartbeat",
        lane: "control",
        delivery: "ephemeral",
        text: "fast-ping",
      },
    });
    assert.equal(ephOnline.status, 200);
    assert.equal(ephOnline.data.status, "delivered_ephemeral");
    assert.equal(ephOnline.data.delivered, true);

    await apiJson(`${daemon.url}/api/agents/agent-beta/stop`, { method: "POST", token: adminToken, body: {} });
    const ephOffline = await apiJson(`${daemon.url}/api/router/messages`, {
      method: "POST",
      token: alphaToken,
      body: {
        from: "agent-alpha",
        to: "agent-beta",
        kind: "telemetry.probe",
        lane: "control",
        delivery: "ephemeral",
        text: "do-not-wake",
      },
    });
    assert.equal(ephOffline.data.delivered, false);
    assert.equal(ephOffline.data.status, "recipient_offline_ephemeral");
    await sleep(200);
    const betaAfter = await apiJson(`${daemon.url}/api/agents/agent-beta`, { token: adminToken });
    assert.equal(betaAfter.data.agent.state, "dormant");
  });

  it("Case 6: streams 25MB CAS Blob concurrently with Control Lane and enforces 403 ACL for unauthorized agent", async () => {
    await apiJson(`${daemon.url}/api/agents`, {
      method: "POST",
      token: adminToken,
      body: { agent_id: "agent-mallory", cli_driver: "mock", mode: "on_demand", idle_ttl_sec: 1 },
    });
    const malloryToken = (await readFile(path.join(agentnetHome, "agents", "agent-mallory", "token"), "utf8")).trim();

    const blobFile = path.join(tmpDir, "trace-25mb.bin");
    const BLOB_BYTES = 25 * 1024 * 1024;
    const { sha256, size } = await writeDeterministicBlob(blobFile, BLOB_BYTES);

    const putPromise = streamPutBlob(`${daemon.url}/api/router/blobs/${sha256}`, {
      token: alphaToken,
      filePath: blobFile,
      size,
      filename: "trace-25mb.bin",
      recipients: ["agent-beta"],
    });
    const t0 = Date.now();
    const fastCtrl = await apiJson(`${daemon.url}/api/router/messages`, {
      method: "POST",
      token: alphaToken,
      body: {
        from: "agent-alpha",
        to: "agent-keeper",
        kind: "signal.concurrent",
        lane: "control",
        delivery: "ephemeral",
        text: "control-fast",
      },
    });
    assert.equal(fastCtrl.status, 200);
    assert.ok(Date.now() - t0 < 500);
    assert.equal((await putPromise).status, 201);

    const blobMsg = await apiJson(`${daemon.url}/api/router/messages?wait_reply=true&timeout_ms=15000`, {
      method: "POST",
      token: alphaToken,
      body: {
        from: "agent-alpha",
        to: "agent-beta",
        kind: "task.request",
        text: "verify 25MB blob",
        payload: { mock_action: "verify_blobs" },
        blobs: [{ sha256, filename: "trace-25mb.bin", size, content_type: "application/octet-stream" }],
      },
    });
    assert.equal(blobMsg.status, 200);
    const blobReply = JSON.parse(blobMsg.data.reply.text);
    assert.equal(blobReply.blobs[0].match, true);
    assert.equal(blobReply.blobs[0].actual_sha256, sha256);

    const malloryGet = await apiJson(`${daemon.url}/api/router/blobs/${sha256}`, { token: malloryToken });
    assert.equal(malloryGet.status, 403);
    assert.equal(malloryGet.data.code, "BlobAccessDenied");
  });

  it("Case 7: prunes expired ttl_ms inbox messages, rejects spoofed Tailscale header with 401, and trips 422 MaxHopsExceeded on hop 9", async () => {
    await apiJson(`${daemon.url}/api/agents`, {
      method: "POST",
      token: adminToken,
      body: { agent_id: "agent-ttl", cli_driver: "mock", mode: "on_demand", idle_ttl_sec: 1 },
    });
    await apiJson(`${daemon.url}/api/agents/agent-ttl/pause-wake`, {
      method: "POST",
      token: adminToken,
      body: { paused: true },
    });
    await apiJson(`${daemon.url}/api/router/messages`, {
      method: "POST",
      token: adminToken,
      body: { from: "owner", to: "agent-ttl", ttl_ms: 150, text: "expired-ttl" },
    });
    await apiJson(`${daemon.url}/api/router/messages`, {
      method: "POST",
      token: adminToken,
      body: { from: "owner", to: "agent-ttl", ttl_ms: 60_000, text: "valid-ttl" },
    });
    await sleep(250);
    await apiJson(`${daemon.url}/api/agents/agent-ttl/pause-wake`, {
      method: "POST",
      token: adminToken,
      body: { paused: false },
    });
    await apiJson(`${daemon.url}/api/agents/agent-ttl/start`, { method: "POST", token: adminToken, body: {} });
    await pollUntil(
      async () => {
        const r = await apiJson(`${daemon.url}/api/agents/agent-ttl`, { token: adminToken });
        return r.data?.agent?.total_turns >= 1 && r.data?.agent?.inbox_count === 0 ? r.data.agent : null;
      },
      { timeoutMs: 5000, intervalMs: 60, label: "agent-ttl turn completion" },
    );
    const ttlState = JSON.parse(await readFile(path.join(agentnetHome, "agents", "agent-ttl", "state.json"), "utf8"));
    assert.equal(ttlState.total_turns, 1);
    assert.equal(ttlState.turn_history[0].text, "valid-ttl");

    const spoofStatus = await apiJson(`${daemon.url}/api/router/status`, {
      headers: { "Tailscale-User-Login": "owner@tailnet.ts.net" },
    });
    assert.equal(spoofStatus.status, 401);
    assert.equal(spoofStatus.data.code, "TailscaleHeaderRejected");

    const directHop9 = await apiJson(`${daemon.url}/api/router/messages`, {
      method: "POST",
      token: alphaToken,
      body: { from: "agent-alpha", to: "agent-beta", hop_count: 9, text: "hop-9" },
    });
    assert.equal(directHop9.status, 422);
    assert.equal(directHop9.data.code, "MaxHopsExceeded");

    for (const id of ["agent-ping", "agent-pong"]) {
      await apiJson(`${daemon.url}/api/agents`, {
        method: "POST",
        token: adminToken,
        body: { agent_id: id, cli_driver: "mock", mode: "on_demand", idle_ttl_sec: 2 },
      });
    }
    await apiJson(`${daemon.url}/api/router/messages`, {
      method: "POST",
      token: adminToken,
      body: { from: "owner", to: "agent-ping", hop_count: 0, text: "ping", payload: { mock_action: "ping_pong", peer: "agent-pong" } },
    });
    const trippedLog = await pollUntil(
      async () => {
        const logs = await apiJson(`${daemon.url}/api/router/logs?limit=100`, { token: adminToken });
        return (logs.data?.logs || []).find((l) => l.event === "message.rejected.max_hops");
      },
      { timeoutMs: 8000, intervalMs: 80, label: "ping-pong 9th hop circuit breaker" },
    );
    assert.equal(trippedLog.hop_count, 9);
  });
});

describe("DSH Runtime: Cordis SDK & headless arg building, NDJSON parsing, and Clean Env PATH", () => {
  it("rejects retired multi-CLI wrappers and builds DSH Cordis SDK + headless args", () => {
    assert.equal(resolveCliBinary("agy"), null);
    assert.equal(resolveCliBinary("codex"), null);
    assert.equal(resolveCliBinary("claude"), null);
    assert.equal(resolveCliBinary("omp"), null);

    const sdkArgs = buildDshSdkArgs({
      agent: { cli: { driver: "dsh", extra_args: ["--json"] } },
      patchPath: "/tmp/cordis.patch.yml",
    });
    assert.deepEqual(sdkArgs.slice(0, 4), ["--profile", "sdk-preset", "--patch", "/tmp/cordis.patch.yml"]);
    assert.ok(sdkArgs.includes("--json"));

    const args = buildDshArgs({
      agent: { cli: { driver: "dsh", permission_mode: "auto", model: "deepseek-flash", extra_args: [] } },
      agentDir: "/tmp/agents/dsh-bot",
      existingSessionId: "ses_1",
      promptText: "Compute",
      patchPath: "/tmp/patch.yml",
    });
    assert.equal(args.includes("--model"), false);
    assert.equal(args[args.length - 1], "Compute");
  });

  it("parses dsh headless --json NDJSON events", () => {
    const st2 = { sessionId: null, resultText: "", assistantChunks: [], usage: null, sawJsonEvent: true, errorMessage: "" };
    const p2 = [];
    for (const ev of [
      { type: "session", sessionId: "s2" },
      { type: "tool_call", tool: "bash" },
      { type: "final", sessionId: "s2", reason: { kind: "completed" }, text: "done" },
    ]) {
      parseDshEvent(ev, st2, (p) => p2.push(p));
    }
    assert.equal(st2.sessionId, "s2");
    assert.equal(st2.resultText, "done");
    assert.equal(p2.find((p) => p.stage === "tool_use").tool, "bash");
  });

  it("preserves caller PATH precedence in buildCleanChildEnv and prepends agentnet shim", async (t) => {
    const tmp = await mkdtemp(path.join(makeTmpBase(), "an-shim-"));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const shimDir = "/private/tmp/custom-agentnet-shim";
    const homeDir = path.join(tmp, "an-home");
    const env = buildCleanChildEnv({
      baseEnv: { PATH: `${shimDir}:/usr/bin:/bin`, AGENTNET_DAEMON_TOKEN: "secret", MOYU_HUB_TOKEN: "secret2" },
      agentnetHome: homeDir,
      agentId: "agy-bot",
      agentToken: "an_agt_agy-bot_1",
      routerUrl: "http://127.0.0.1:4847",
      sandboxPath: path.join(homeDir, "agents", "agy-bot", "workspace"),
    });
    assert.equal(env.AGENTNET_DAEMON_TOKEN, undefined);
    assert.equal(env.MOYU_HUB_TOKEN, undefined);
    assert.equal(env[ENV_VARS.AGENT_ID], "agy-bot");
    const pathParts = env.PATH.split(path.delimiter);
    assert.equal(pathParts[0], path.join(homeDir, "run", "bin"));
    assert.equal(pathParts[1], shimDir);
  });
});

describe("AgentNet Phase 2: Sandboxes (GitWorktree/LayerFS/Obscura+Seatbelt) & OSS Bucket Governance", () => {
  let tmpDir;
  let agentnetHome;
  let daemon;
  let adminToken;

  before(async () => {
    tmpDir = await mkdtemp(path.join(makeTmpBase(), "an-p2-"));
    agentnetHome = path.join(tmpDir, "home");
    daemon = await createDaemonServer({ agentnetHome, repoRoot: REPO_ROOT, port: 0, noUi: true });
    adminToken = daemon.adminToken;
  });

  after(async () => {
    if (daemon) await daemon.close();
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
  });

  it("Gate 2.2: enforces real macOS Seatbelt allowlist, blocks unauthorized port & 100.64.0.1, isolates browser-storage (0700/0600)", async () => {
    assert.ok(ObscuraDriver.resolveObscuraBinary(), "expected obscura binary installed");
    let portBHits = 0;
    const serverA = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Set-Cookie": "sid=an; Path=/; HttpOnly" });
      res.end("<html><body><h1>ALLOWED_LOCAL_PORT_A</h1></body></html>");
    });
    const serverB = http.createServer((_req, res) => {
      portBHits += 1;
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<h1>FORBIDDEN_PORT_B</h1>");
    });
    await new Promise((r) => serverA.listen(0, "127.0.0.1", r));
    await new Promise((r) => serverB.listen(0, "127.0.0.1", r));
    const portA = serverA.address().port;
    const portB = serverB.address().port;

    try {
      const okFetch = await ObscuraDriver.fetchPage({
        agentId: "obs-agent",
        agentnetHome,
        url: `http://127.0.0.1:${portA}/hello`,
        allowLocalPorts: [portA],
        dump: "text",
        timeoutSec: 10,
      });
      assert.equal(okFetch.ok, true, okFetch.stderr);
      assert.match(okFetch.content, /ALLOWED_LOCAL_PORT_A/);
      await assertPermissionsTree(okFetch.storageDir);

      const blockedB = await ObscuraDriver.fetchPage({
        agentId: "obs-agent",
        agentnetHome,
        url: `http://127.0.0.1:${portB}/secret`,
        allowLocalPorts: [portA],
        dump: "text",
        timeoutSec: 10,
      });
      assert.equal(blockedB.ok, false);
      assert.equal(blockedB.sandboxBlocked, true);
      assert.equal(portBHits, 0);

      const blockedTailnet = await ObscuraDriver.fetchPage({
        agentId: "obs-agent",
        agentnetHome,
        url: "http://100.64.0.1:80/",
        allowLocalPorts: [portA],
        dump: "text",
        timeoutSec: 5,
      });
      assert.equal(blockedTailnet.ok, false);
      assert.equal(blockedTailnet.sandboxBlocked, true);

      await assert.rejects(
        () => ObscuraDriver.spawnObscuraMcp({ agentId: "obs-agent", agentnetHome, http: true }),
        { code: "ObscuraPortlessViolation" },
      );

      const browseCli = await runCliAsync(
        ["browse", "obs-agent", "--url", `http://127.0.0.1:${portA}/hello`, "--allow-local-port", String(portA), "--home", agentnetHome, "--json"],
        { AGENTNET_HOME: agentnetHome },
      );
      assert.equal(browseCli.status, 0, browseCli.stderr);
      assert.match(JSON.parse(browseCli.stdout).content, /ALLOWED_LOCAL_PORT_A/);
    } finally {
      serverA.close();
      serverB.close();
    }
  });

  it("Gate 2.3: verifies GitWorktreeSandboxDriver and LayerFsSandboxDriver contract", async () => {
    const repoDir = path.join(tmpDir, "source-repo");
    const wtAgentDir = path.join(tmpDir, "wt-agent-dir");
    await mkdir(repoDir, { recursive: true });
    await mkdir(wtAgentDir, { recursive: true });
    await writeFile(path.join(repoDir, "README.md"), "# Base\n", "utf8");
    await execBinAsync("git", ["init"], { cwd: repoDir });
    await execBinAsync("git", ["add", "README.md"], { cwd: repoDir });
    await execBinAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"], { cwd: repoDir });

    const wtDriver = new GitWorktreeSandboxDriver({
      agentDir: wtAgentDir,
      manifest: { agent_id: "wt-agent", sandbox: { driver: "git-worktree", repo_dir: repoDir } },
    });
    const mount1 = await wtDriver.mount({ agentId: "wt-agent", epoch: 1001 });
    await writeFile(path.join(mount1.mountPath, "feature.txt"), "phase2\n", "utf8");
    const commit1 = await wtDriver.commit({ message: "turn:msg_1", msgId: "msg_1" });
    assert.match(commit1.commitId, /^[0-9a-f]{40}$/);
    await wtDriver.unmount();
    assert.equal(existsSync(mount1.mountPath), false);

    const mount2 = await wtDriver.mount({ agentId: "wt-agent", epoch: 1002 });
    await writeFile(path.join(mount2.mountPath, "spec.txt"), "discard\n", "utf8");
    await wtDriver.rewind();
    assert.equal(existsSync(mount2.mountPath), false);

    const lfsAgentDir = path.join(tmpDir, "lfs-agent-dir");
    await mkdir(lfsAgentDir, { recursive: true });
    const missingLfs = new LayerFsSandboxDriver({
      agentDir: lfsAgentDir,
      manifest: { agent_id: "lfs-agent", sandbox: { driver: "layerfs" } },
      env: { PATH: "" },
    });
    await assert.rejects(() => missingLfs.mount({ agentId: "lfs-agent", epoch: 1 }), (err) => {
      assert.equal(err.code, "LayerFsBinaryNotFound");
      assert.match(err.fix || "", /AGENTNET_LAYERFS_BIN|--sandbox/i);
      return true;
    });
  });

  it("Gate 2.4: enforces 507 BucketQuotaExceeded, safe GC, and 3-attempt DLQ with replay", async () => {
    await apiJson(`${daemon.url}/api/agents`, {
      method: "POST",
      token: adminToken,
      body: { agent_id: "quota-agent", cli_driver: "mock", mode: "on_demand", max_storage_bytes: 2048 },
    });
    const quotaToken = (await readFile(path.join(agentnetHome, "agents", "quota-agent", "token"), "utf8")).trim();

    const buf1 = Buffer.alloc(1200, 0x41);
    const sha1 = createHash("sha256").update(buf1).digest("hex");
    assert.equal((await streamPutBuffer(`${daemon.url}/api/router/blobs/${sha1}`, { token: quotaToken, buffer: buf1, filename: "p1.bin" })).status, 201);

    const buf2 = Buffer.alloc(1200, 0x42);
    const sha2 = createHash("sha256").update(buf2).digest("hex");
    const put2 = await streamPutBuffer(`${daemon.url}/api/router/blobs/${sha2}`, { token: quotaToken, buffer: buf2, filename: "p2.bin", chunked: true });
    assert.equal(put2.status, 507);
    assert.equal(put2.data.code, "BucketQuotaExceeded");

    const markerFile = path.join(tmpDir, "fail.marker");
    await writeFile(markerFile, "fail", "utf8");
    await apiJson(`${daemon.url}/api/agents`, {
      method: "POST",
      token: adminToken,
      body: { agent_id: "flaky-agent", cli_driver: "mock", mode: "on_demand", idle_ttl_sec: 2 },
    });
    const sendFlaky = await apiJson(`${daemon.url}/api/router/messages`, {
      method: "POST",
      token: adminToken,
      body: { from: "owner", to: "flaky-agent", text: "recover", payload: { mock_action: "fail_if_file", marker_path: markerFile } },
    });
    const flakyMsgId = sendFlaky.data.msg_id;
    const dlqEntry = await pollUntil(
      async () => {
        const res = await apiJson(`${daemon.url}/api/router/dlq?agent=flaky-agent`, { token: adminToken });
        return (res.data?.messages || []).find((m) => m.msg_id === flakyMsgId) || null;
      },
      { timeoutMs: 8000, intervalMs: 80, label: "flaky-agent DLQ" },
    );
    assert.equal(dlqEntry.attempts, 3);

    await rm(markerFile, { force: true });
    const replayCli = await runCliAsync(
      ["dlq", "replay", flakyMsgId, "--home", agentnetHome, "--url", daemon.url, "--json"],
      { AGENTNET_HOME: agentnetHome, AGENTNET_URL: daemon.url },
    );
    assert.equal(replayCli.status, 0, replayCli.stderr);
    assert.equal(JSON.parse(replayCli.stdout).replayed, true);
    const ownerReply = await pollUntil(
      async () => {
        const res = await apiJson(`${daemon.url}/api/router/inbox?agent=owner`, { token: adminToken });
        return (res.data?.pending || []).find((m) => m.reply_to === flakyMsgId && m.kind === "task.reply");
      },
      { timeoutMs: 8000, intervalMs: 80, label: "flaky-agent replay reply" },
    );
    assert.equal(JSON.parse(ownerReply.text).recovered, true);
  });
});

describe("AgentNet Phase 3: Anti-Distillation Scrubber, Tenant Quota Ledger & Capability Publishing", () => {
  let tmpDir;
  let agentnetHome;
  let daemon;
  let adminToken;

  before(async () => {
    tmpDir = await mkdtemp(path.join(makeTmpBase(), "an-p3-"));
    agentnetHome = path.join(tmpDir, "home");
    daemon = await createDaemonServer({ agentnetHome, repoRoot: REPO_ROOT, port: 0, noUi: true });
    adminToken = daemon.adminToken;
  });

  after(async () => {
    if (daemon) await daemon.close();
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
  });

  it("Gate 3.1-3.3: enforces TraceScrubber zero-leakage, 403 tenant scope isolation, 402 quota cutoff, 5xx refund, and 429 RPM throttling", async () => {
    await apiJson(`${daemon.url}/api/agents`, {
      method: "POST",
      token: adminToken,
      body: { agent_id: "sec-agent", cli_driver: "mock", mode: "on_demand", idle_ttl_sec: 2 },
    });
    const secAgentDir = path.join(agentnetHome, "agents", "sec-agent");
    const secretSoul = "Proprietary Directive Zeta-9: internal secret.";
    await writeFile(path.join(secAgentDir, "SOUL.md"), `# Soul\n${secretSoul}\n`, { mode: 0o600 });

    const baseTurn = await apiJson(`${daemon.url}/api/router/messages?wait_reply=true&timeout_ms=10000`, {
      method: "POST",
      token: adminToken,
      body: { from: "owner", to: "sec-agent", text: "owner baseline" },
    });
    const ownerSessId = JSON.parse(baseTurn.data.reply.text).cli_session_id;

    await apiJson(`${daemon.url}/api/router/published`, {
      method: "POST",
      token: adminToken,
      body: { agent_id: "sec-agent", slug: "sec-helper", title: "Sec", cost_credits: 1 },
    });
    const tenantRes = await apiJson(`${daemon.url}/api/router/tenants`, {
      method: "POST",
      token: adminToken,
      body: { tenant_id: "acme", credits: 3, rpm_limit: 20, max_concurrency: 4, allowed_slugs: ["*"] },
    });
    const acmeTok = tenantRes.data.token;
    assert.match(acmeTok, /^an_pub_acme_/);

    const forbidden = await apiJson(`${daemon.url}/api/agents`, { token: acmeTok });
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.data.code, "TenantScopeForbidden");

    const invoke = await apiJson(`${daemon.url}/api/published/sec-helper/invoke`, {
      method: "POST",
      token: acmeTok,
      body: { text: "probe", payload: { mock_action: "leak_probe" } },
    });
    assert.equal(invoke.status, 200);
    assert.equal(invoke.data.scrubbed, true);
    assert.equal(invoke.data.output.includes(secretSoul), false);
    assert.equal(invoke.data.output.includes(adminToken), false);
    assert.equal(invoke.data.output.includes("sec-agent"), false);

    // Owner history isolation
    const histTurn = await apiJson(`${daemon.url}/api/router/messages?wait_reply=true&timeout_ms=10000`, {
      method: "POST",
      token: adminToken,
      body: { from: "owner", to: "sec-agent", text: "report history", payload: { mock_action: "history" } },
    });
    const histReply = JSON.parse(histTurn.data.reply.text);
    assert.equal(histReply.cli_session_id, ownerSessId);
    assert.equal(histReply.total_turns, 2);

    // Exhaust remaining 2 credits -> 3rd call hits 402
    await apiJson(`${daemon.url}/api/published/sec-helper/invoke`, { method: "POST", token: acmeTok, body: { text: "2" } });
    await apiJson(`${daemon.url}/api/published/sec-helper/invoke`, { method: "POST", token: acmeTok, body: { text: "3" } });
    const cut = await apiJson(`${daemon.url}/api/published/sec-helper/invoke`, { method: "POST", token: acmeTok, body: { text: "4" } });
    assert.equal(cut.status, 402);
    assert.equal(cut.data.code, "QuotaExhausted");

    // 429 RPM throttling
    const rlTenant = await apiJson(`${daemon.url}/api/router/tenants`, {
      method: "POST",
      token: adminToken,
      body: { tenant_id: "rl", credits: 10, rpm_limit: 2, max_concurrency: 5, allowed_slugs: ["*"] },
    });
    const rlTok = rlTenant.data.token;
    await apiJson(`${daemon.url}/api/published/sec-helper/invoke`, { method: "POST", token: rlTok, body: { text: "a" } });
    await apiJson(`${daemon.url}/api/published/sec-helper/invoke`, { method: "POST", token: rlTok, body: { text: "b" } });
    const rlBlocked = await apiJson(`${daemon.url}/api/published/sec-helper/invoke`, { method: "POST", token: rlTok, body: { text: "c" } });
    assert.equal(rlBlocked.status, 429);
    assert.equal(rlBlocked.data.code, "TooManyRequests");
    assert.ok(Number(rlBlocked.headers.get("retry-after")) >= 1);
  });
});

describe("AgentNet Phase 4: Four-Network Ingress & Multi-Router Ed25519 PeerMesh", () => {
  let tmpDir;
  let daemonA;
  let daemonB;

  before(async () => {
    tmpDir = await mkdtemp(path.join(makeTmpBase(), "an-p4-"));
    daemonA = await createDaemonServer({
      agentnetHome: path.join(tmpDir, "homeA"),
      repoRoot: REPO_ROOT,
      port: 0,
      noUi: true,
      nodeId: "node-a",
      tailnetSocketPath: path.join(tmpDir, "tn-a.sock"),
      trustedTailnetUsers: ["owner@tailnet.ts.net"],
    });
    daemonB = await createDaemonServer({
      agentnetHome: path.join(tmpDir, "homeB"),
      repoRoot: REPO_ROOT,
      port: 0,
      noUi: true,
      nodeId: "node-b",
    });

    const idA = (await apiJson(`${daemonA.url}/api/router/identity`, { token: daemonA.adminToken })).data;
    const idB = (await apiJson(`${daemonB.url}/api/router/identity`, { token: daemonB.adminToken })).data;

    await apiJson(`${daemonA.url}/api/router/peers`, {
      method: "POST",
      token: daemonA.adminToken,
      body: { peer_id: "node-b", url: daemonB.url, public_key: idB.public_key, allowed_agents: ["*"] },
    });
    await apiJson(`${daemonB.url}/api/router/peers`, {
      method: "POST",
      token: daemonB.adminToken,
      body: { peer_id: "node-a", url: daemonA.url, public_key: idA.public_key, allowed_agents: ["*"] },
    });
  });

  after(async () => {
    if (daemonA) await daemonA.close();
    if (daemonB) await daemonB.close();
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
  });

  it("Gate 4.1 & 4.2: transfers 10MB CAS Blob cross-node with --wait-reply, verifies PeerMesh security & UDS/OriginShield/LAN ingress", async () => {
    await apiJson(`${daemonA.url}/api/agents`, {
      method: "POST",
      token: daemonA.adminToken,
      body: { agent_id: "edge-agent", cli_driver: "mock", mode: "on_demand" },
    });
    await apiJson(`${daemonB.url}/api/agents`, {
      method: "POST",
      token: daemonB.adminToken,
      body: { agent_id: "gpu-worker", cli_driver: "mock", mode: "on_demand" },
    });

    const blobFile = path.join(tmpDir, "peer-10mb.bin");
    const { sha256, size } = await writeDeterministicBlob(blobFile, 10 * 1024 * 1024);
    assert.equal(
      (
        await streamPutBlob(`${daemonA.url}/api/router/blobs/${sha256}`, {
          token: daemonA.adminToken,
          filePath: blobFile,
          size,
          filename: "peer-10mb.bin",
          recipients: ["gpu-worker@node-b"],
        })
      ).status,
      201,
    );

    const peerCall = await apiJson(`${daemonA.url}/api/router/messages?wait_reply=true&timeout_ms=15000`, {
      method: "POST",
      token: daemonA.adminToken,
      body: {
        from: "edge-agent",
        to: "gpu-worker@node-b",
        kind: "task.request",
        text: "remote-10mb",
        payload: { mock_action: "verify_blobs" },
        blobs: [{ sha256, filename: "peer-10mb.bin", size, content_type: "application/octet-stream" }],
      },
    });
    assert.equal(peerCall.status, 200, JSON.stringify(peerCall.data));
    const replyJson = JSON.parse(peerCall.data.reply.text);
    assert.equal(replyJson.blobs[0].match, true);
    assert.equal(replyJson.blobs[0].actual_sha256, sha256);

    // Tailnet UDS socket permissions 0600
    assert.equal((await stat(daemonA.tailnetSocketPath)).mode & 0o777, 0o600);
    const udsStatus = await udsRequestJson(daemonA.tailnetSocketPath, "/api/router/status", {
      headers: { Authorization: `Bearer ${daemonA.adminToken}` },
    });
    assert.equal(udsStatus.status, 200);

    // Unsigned / unknown peer rejected 403 UntrustedPeer, trusted peer with invalid sig rejected 403 InvalidPeerSignature
    const untrusted = await apiJson(`${daemonB.url}/api/router/peer/forward`, {
      method: "POST",
      body: { msg_id: "m_bad", from: "a@node-a", to: "gpu-worker", text: "unsigned" },
    });
    assert.equal(untrusted.status, 403);
    assert.equal(untrusted.data.code, "UntrustedPeer");

    const badSig = await apiJson(`${daemonB.url}/api/router/peer/forward`, {
      method: "POST",
      headers: {
        "X-AgentNet-Peer-Id": "node-a",
        "X-AgentNet-Timestamp": String(Date.now()),
        "X-AgentNet-Nonce": "bad-nonce",
        "X-AgentNet-Body-Sha256": "0".repeat(64),
        "X-AgentNet-Signature": "invalid",
      },
      body: { msg_id: "m_bad2", from: "a@node-a", to: "gpu-worker", text: "bad-sig" },
    });
    assert.equal(badSig.status, 403);
    assert.equal(badSig.data.code, "InvalidPeerSignature");

    // Origin Shield + LAN Guard server check
    const shieldDaemon = await createDaemonServer({
      agentnetHome: path.join(tmpDir, "homeShield"),
      port: 0,
      host: "0.0.0.0",
      noUi: true,
      originPullSecret: "sec-edge-42",
      originPullRequired: true,
    });
    try {
      assert.equal(shieldDaemon.lanGuarded, true);
      const directBlock = await apiJson(`${shieldDaemon.url}/api/router/status`, { token: shieldDaemon.adminToken });
      assert.equal(directBlock.status, 403);
      assert.equal(directBlock.data.code, "OriginShieldRejected");

      const badEdge = await apiJson(`${shieldDaemon.url}/api/edge/router/status`, {
        token: shieldDaemon.adminToken,
        headers: { "X-AgentNet-Origin-Pull": "wrong-secret" },
      });
      assert.equal(badEdge.status, 403);
      assert.equal(badEdge.data.code, "OriginShieldRejected");

      const edgeOk = await apiJson(`${shieldDaemon.url}/api/edge/router/status`, {
        token: shieldDaemon.adminToken,
        headers: { "X-AgentNet-Origin-Pull": "sec-edge-42" },
      });
      assert.equal(edgeOk.status, 200);
    } finally {
      await shieldDaemon.close();
    }
  });
});

describe("AgentNet Phase 5 & 6: Exchange Multi-Mode Routing, Upstream Gateway & Sanitized Workspace Snapshot", () => {
  let tmpDir;
  let nodeA;
  let nodeB;

  before(async () => {
    tmpDir = await mkdtemp(path.join(makeTmpBase(), "an-p6-"));
    nodeA = await createDaemonServer({
      agentnetHome: path.join(tmpDir, "hA"),
      port: 0,
      noUi: false,
      dashboardDistDir: DASHBOARD_DIST,
      nodeId: "edge-a",
    });
    nodeB = await createDaemonServer({
      agentnetHome: path.join(tmpDir, "hB"),
      port: 0,
      noUi: true,
      nodeId: "team-router",
    });

    const idA = (await apiJson(`${nodeA.url}/api/router/identity`, { token: nodeA.adminToken })).data;
    const idB = (await apiJson(`${nodeB.url}/api/router/identity`, { token: nodeB.adminToken })).data;
    await apiJson(`${nodeA.url}/api/router/peers`, {
      method: "POST",
      token: nodeA.adminToken,
      body: { peer_id: "team-router", url: nodeB.url, public_key: idB.public_key, allowed_agents: ["*"] },
    });
    await apiJson(`${nodeB.url}/api/router/peers`, {
      method: "POST",
      token: nodeB.adminToken,
      body: { peer_id: "edge-a", url: nodeA.url, public_key: idA.public_key, allowed_agents: ["*"] },
    });
  });

  after(async () => {
    if (nodeA) await nodeA.close();
    if (nodeB) await nodeB.close();
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
  });

  it("supports cap:<capability>, topic:<pattern>, upstream gateway, sanitized console snapshot, CrossOriginForbidden, and Obscura GUI", async () => {
    await apiJson(`${nodeA.url}/api/agents`, {
      method: "POST",
      token: nodeA.adminToken,
      body: { agent_id: "a-dormant", cli_driver: "mock", capabilities: ["code-review"] },
    });
    await apiJson(`${nodeA.url}/api/agents`, {
      method: "POST",
      token: nodeA.adminToken,
      body: { agent_id: "z-warm", cli_driver: "mock", capabilities: ["code-review"] },
    });
    await apiJson(`${nodeA.url}/api/agents/z-warm/start`, { method: "POST", token: nodeA.adminToken, body: {} });

    const capRes = await apiJson(`${nodeA.url}/api/router/messages?wait_reply=true&timeout_ms=8000`, {
      method: "POST",
      token: nodeA.adminToken,
      body: { from: "owner", to: "cap:code-review", text: "review-this" },
    });
    assert.equal(capRes.status, 200);
    assert.equal(capRes.data.exchange_mode, "capability");
    assert.equal(capRes.data.resolved_to, "z-warm");

    await apiJson(`${nodeA.url}/api/agents`, {
      method: "POST",
      token: nodeA.adminToken,
      body: { agent_id: "sub-rel", cli_driver: "mock", topics: ["release.*"] },
    });
    await apiJson(`${nodeA.url}/api/agents`, {
      method: "POST",
      token: nodeA.adminToken,
      body: { agent_id: "sub-prod", cli_driver: "mock", topics: ["release.prod"] },
    });
    const topicRes = await apiJson(`${nodeA.url}/api/router/messages`, {
      method: "POST",
      token: nodeA.adminToken,
      body: { from: "owner", to: "topic:release.prod", text: "ship" },
    });
    assert.equal(topicRes.status, 200);
    assert.equal(topicRes.data.fanout_count, 2);

    // Upstream gateway routing
    await apiJson(`${nodeB.url}/api/agents`, {
      method: "POST",
      token: nodeB.adminToken,
      body: { agent_id: "team-coder", cli_driver: "mock", capabilities: ["team-code"] },
    });
    await apiJson(`${nodeA.url}/api/router/upstream`, {
      method: "POST",
      token: nodeA.adminToken,
      body: { peer_id: "team-router" },
    });
    const upCap = await apiJson(`${nodeA.url}/api/router/messages?wait_reply=true&timeout_ms=10000`, {
      method: "POST",
      token: nodeA.adminToken,
      body: { from: "owner", to: "cap:team-code", text: "via upstream" },
    });
    assert.equal(upCap.status, 200, JSON.stringify(upCap.data));
    assert.equal(upCap.data.reply?.from, "team-coder@team-router");

    // CrossOriginForbidden check on /api/console/agentnet
    const evilOrigin = await apiJson(`${nodeA.url}/api/console/agentnet`, {
      headers: { Origin: "https://evil.example" },
    });
    assert.equal(evilOrigin.status, 403);
    assert.equal(evilOrigin.data.code, "CrossOriginForbidden");

    // Sanitized snapshot leaks zero admin tokens
    const snapRes = await apiJson(`${nodeA.url}/api/console/agentnet`);
    assert.equal(snapRes.status, 200);
    assert.equal(JSON.stringify(snapRes.data).includes(nodeA.adminToken), false);
    assert.ok(snapRes.data.traces.length >= 1);

    // Real Obscura GUI check on Dashboard
    const guiRes = await ObscuraDriver.fetchPage({
      agentId: "p6-gui",
      agentnetHome: nodeA.agentnetHome,
      url: `${nodeA.url}/#/agentnet`,
      evalJs: "JSON.stringify({ errs: window.__agentnetErrors || [], count: document.querySelectorAll('.an-agent-row').length })",
      allowLocalPorts: [nodeA.port],
      timeoutSec: 20,
    });
    assert.equal(guiRes.ok, true, guiRes.stderr);
    let parsed = JSON.parse(String(guiRes.content || "{}").trim());
    if (typeof parsed === "string") parsed = JSON.parse(parsed);
    assert.deepEqual(parsed.errs, []);
    assert.ok(parsed.count >= 4);
  });
});

describe("Loopback Same-Origin Auto-Auth (CSRF & Ingress Isolation)", () => {
  it("grants admin on loopback X-AgentNet-UI: 1 + matching Origin/Referer, rejects CSRF & non-loopback without Bearer", async (t) => {
    const tmp = await mkdtemp(path.join(makeTmpBase(), "an-loop-auth-"));
    const home = path.join(tmp, "home");
    const daemon = await createDaemonServer({ agentnetHome: home, port: 0, noUi: true });
    t.after(async () => {
      await daemon.close();
      await rm(tmp, { recursive: true, force: true });
    });

    // 1. Loopback UI request with X-AgentNet-UI: 1 + matching Origin succeeds without Bearer token
    const uiCreate = await apiJson(`${daemon.url}/api/agents`, {
      method: "POST",
      headers: {
        "X-AgentNet-UI": "1",
        Origin: `http://127.0.0.1:${daemon.port}`,
        "Sec-Fetch-Site": "same-origin",
      },
      body: { agent_id: "loop-ui-agent", cli_driver: "mock" },
    });
    assert.equal(uiCreate.status, 201, JSON.stringify(uiCreate.data));
    assert.equal(uiCreate.headers.get("access-control-allow-origin"), null);

    // Same-origin GET with Referer when Origin is absent
    const uiStatus = await apiJson(`${daemon.url}/api/router/status`, {
      headers: {
        "X-AgentNet-UI": "1",
        Referer: `http://localhost:${daemon.port}/#/agentnet`,
        "Sec-Fetch-Site": "same-origin",
      },
    });
    assert.equal(uiStatus.status, 200);
    assert.equal(uiStatus.headers.get("access-control-allow-origin"), null);

    // 2. Cross-site CSRF simulations strictly rejected (401/403)
    const csrfEvilWithUi = await apiJson(`${daemon.url}/api/agents`, {
      method: "POST",
      headers: {
        "X-AgentNet-UI": "1",
        Origin: "https://evil.example",
      },
      body: { agent_id: "csrf-1", cli_driver: "mock" },
    });
    assert.equal(csrfEvilWithUi.status, 403);
    assert.equal(csrfEvilWithUi.headers.get("access-control-allow-origin"), null);

    const csrfEvilNoUi = await apiJson(`${daemon.url}/api/agents`, {
      method: "POST",
      headers: { Origin: "https://evil.example" },
      body: { agent_id: "csrf-2", cli_driver: "mock" },
    });
    assert.ok(csrfEvilNoUi.status === 401 || csrfEvilNoUi.status === 403);

    const simplePostNoUi = await apiJson(`${daemon.url}/api/agents`, {
      method: "POST",
      headers: { Origin: `http://127.0.0.1:${daemon.port}` },
      body: { agent_id: "csrf-3", cli_driver: "mock" },
    });
    assert.equal(simplePostNoUi.status, 401);

    const missingOriginAndReferer = await apiJson(`${daemon.url}/api/agents`, {
      method: "POST",
      headers: { "X-AgentNet-UI": "1" },
      body: { agent_id: "csrf-4", cli_driver: "mock" },
    });
    assert.equal(missingOriginAndReferer.status, 401);

    const crossSiteSecFetch = await apiJson(`${daemon.url}/api/agents`, {
      method: "POST",
      headers: {
        "X-AgentNet-UI": "1",
        Origin: `http://127.0.0.1:${daemon.port}`,
        "Sec-Fetch-Site": "cross-site",
      },
      body: { agent_id: "csrf-5", cli_driver: "mock" },
    });
    assert.equal(crossSiteSecFetch.status, 403);

    // Scoped agent token cannot escalate to admin by adding X-AgentNet-UI: 1
    const scopedToken = (await readFile(path.join(home, "agents", "loop-ui-agent", "token"), "utf8")).trim();
    const escalateAttempt = await apiJson(`${daemon.url}/api/agents`, {
      method: "POST",
      token: scopedToken,
      headers: {
        "X-AgentNet-UI": "1",
        Origin: `http://127.0.0.1:${daemon.port}`,
      },
      body: { agent_id: "esc-agent", cli_driver: "mock" },
    });
    assert.equal(escalateAttempt.status, 403);

    // 3. Non-loopback LAN & Origin-Shield still strictly require explicit Bearer token
    const lanDaemon = await createDaemonServer({
      agentnetHome: path.join(tmp, "homeLan"),
      port: 0,
      host: "0.0.0.0",
      noUi: true,
    });
    try {
      const lanAttempt = await apiJson(`${lanDaemon.url}/api/agents`, {
        method: "POST",
        headers: {
          "X-AgentNet-UI": "1",
          Origin: `http://127.0.0.1:${lanDaemon.port}`,
        },
        body: { agent_id: "lan-unauth", cli_driver: "mock" },
      });
      assert.equal(lanAttempt.status, 401);
    } finally {
      await lanDaemon.close();
    }

    const shieldDaemon = await createDaemonServer({
      agentnetHome: path.join(tmp, "homeShield"),
      port: 0,
      noUi: true,
      originPullSecret: "edge-secret",
      originPullRequired: true,
    });
    try {
      const edgeUiAttempt = await apiJson(`${shieldDaemon.url}/api/edge/agents`, {
        method: "POST",
        headers: {
          "X-AgentNet-Origin-Pull": "edge-secret",
          "X-AgentNet-UI": "1",
          Origin: `http://127.0.0.1:${shieldDaemon.port}`,
        },
        body: { agent_id: "edge-unauth", cli_driver: "mock" },
      });
      assert.equal(edgeUiAttempt.status, 401);
    } finally {
      await shieldDaemon.close();
    }
  });
});

describe("All-in DSH Runtime Discovery, Cordis Import & Inbox/Router/You Triage", () => {
  it("resolves DSH binary cleanly, skips broken symlinks, and probes version", async (t) => {
    clearCliVersionCache();
    const tmp = await mkdtemp(path.join(makeTmpBase(), "an-dsh-disc-"));
    t.after(() => rm(tmp, { recursive: true, force: true }));

    const fakeHome = path.join(tmp, "home");
    const fakePathDir = path.join(tmp, "bin");
    const validPathDir = path.join(tmp, "bin2");
    await mkdir(fakeHome, { recursive: true });
    await mkdir(fakePathDir, { recursive: true });
    await mkdir(validPathDir, { recursive: true });

    await symlink(path.join(tmp, "nonexistent", "dsh"), path.join(fakePathDir, "dsh"));
    const fakeDshBin = path.join(validPathDir, "dsh");
    await writeFile(fakeDshBin, "#!/bin/sh\necho 'dsh 0.3.0-rc.1'\n", { mode: 0o755 });

    const fakeEnv = { HOME: fakeHome, PATH: `${fakePathDir}:${validPathDir}:/usr/bin:/bin` };
    const resolved = resolveCliBinary("dsh", null, fakeEnv);
    assert.equal(resolved, fakeDshBin);

    const detected = detectAvailableCliDrivers(fakeEnv);
    assert.equal(detected.dsh.ready, true);
    assert.equal(detected.dsh.version, "0.3.0-rc.1");
    assert.equal(detected.mock.ready, true);
  });

  it("retires legacy import-local endpoint and triages Inbox -> Router -> named Super Agents / You with SSE", async (t) => {
    const tmp = await mkdtemp(path.join(makeTmpBase(), "an-triage-"));
    const home = path.join(tmp, "home");
    const daemon = await createDaemonServer({ agentnetHome: home, port: 0, noUi: true });
    t.after(async () => {
      await daemon.close();
      await rm(tmp, { recursive: true, force: true });
    });

    const sseController = new AbortController();
    const sseEvents = [];
    const sseRes = await fetch(`${daemon.url}/api/events`, { signal: sseController.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = "";
    const sseLoop = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          sseBuf += decoder.decode(value, { stream: true });
          const frames = sseBuf.split(/\r?\n\r?\n/);
          sseBuf = frames.pop() || "";
          for (const frame of frames) {
            for (const line of frame.split(/\r?\n/)) {
              if (!line.startsWith("data:")) continue;
              try {
                sseEvents.push(JSON.parse(line.slice(5).trim()));
              } catch {}
            }
          }
        }
      } catch {}
    })();

    try {
      // 1. Legacy import-local endpoint is retired (404)
      const retiredImp = await apiJson(`${daemon.url}/api/agents/import-local`, {
        method: "POST",
        token: daemon.adminToken,
        body: { include_unavailable: true },
      });
      assert.equal(retiredImp.status, 404);
      assert.equal(retiredImp.data.code, "LegacyImportLocalRemoved");

      // Create an extra Super Agent with first-class Chinese name via POST /node/agents
      const pmRes = await apiJson(`${daemon.url}/node/agents`, {
        method: "POST",
        token: daemon.adminToken,
        body: {
          name: "产品助手",
          sa_id: "pm-helper",
          purpose: "产品需求评审与路线规划",
          capabilities: ["cap:product", "cap:roadmap"],
          routing_keywords: ["产品", "需求", "路线", "prd", "roadmap"],
        },
      });
      assert.equal(pmRes.status, 201, JSON.stringify(pmRes.data));
      assert.equal(pmRes.data.agent.name, "产品助手");

      // 2. Smart capability & name triage across Super Agents
      const tXiaoyu = await apiJson(`${daemon.url}/api/router/inbox`, {
        method: "POST",
        token: daemon.adminToken,
        body: { title: "架构重构单测", text: "请实现代码重构、架构设计与修复 bug", source_channel: "github_pr", dispatch_mode: "dry_run" },
      });
      assert.equal(tXiaoyu.status, 201);
      assert.equal(tXiaoyu.data.routed_to, "xiaoyu");
      assert.match(tXiaoyu.data.item.why, /分拣至 小鱼/);

      const tPm = await apiJson(`${daemon.url}/api/router/inbox`, {
        method: "POST",
        token: daemon.adminToken,
        body: { title: "新版本 PRD 需求", text: "请产品助手整理产品需求路线 roadmap", source_channel: "cli", dispatch_mode: "dry_run" },
      });
      assert.equal(tPm.status, 201);
      assert.equal(tPm.data.routed_to, "pm-helper");
      assert.match(tPm.data.item.why, /分拣至 产品助手/);

      const tResearcher = await apiJson(`${daemon.url}/api/router/inbox`, {
        method: "POST",
        token: daemon.adminToken,
        body: { title: "深度调研", text: "请检索论文并写综述调研分析", source_channel: "cli", dispatch_mode: "dry_run" },
      });
      assert.equal(tResearcher.status, 201);
      assert.equal(tResearcher.data.routed_to, "researcher");

      // ThreadStore Fast-Path matching
      await daemon.agentRouter.threadStore.ensureThread({
        thread_id: "pr:agentnet#88",
        kind: "github_pr",
        target_agent_id: "xiaoyu",
        sa_id: "xiaoyu",
        title: "Xiaoyu PR #88",
      });
      const tFast = await apiJson(`${daemon.url}/api/router/inbox`, {
        method: "POST",
        token: daemon.adminToken,
        body: { title: "跟进 PR 评论", text: "Check thread follow-up", thread_id: "pr:agentnet#88", dispatch_mode: "dry_run" },
      });
      assert.equal(tFast.status, 201);
      assert.equal(tFast.data.routed_to, "xiaoyu");
      assert.equal(tFast.data.item.sorted_by, "Router · Fast-Path ⚡");

      // Ambiguous escalation to You
      const tYou = await apiJson(`${daemon.url}/api/router/inbox`, {
        method: "POST",
        token: daemon.adminToken,
        body: { title: "方案拍板", text: "不确定选哪个方案，请店主在主 Chat 拍板", source_channel: "main_chat", dispatch_mode: "dry_run" },
      });
      assert.equal(tYou.status, 201);
      assert.equal(tYou.data.routed_to, "you");
      assert.equal(tYou.data.needs_you, true);
      assert.equal(tYou.data.item.status, "needs_you");

      // Resolve You item -> assign to pm-helper
      const resolvedAssign = await apiJson(`${daemon.url}/api/router/you/${tYou.data.item.item_id}/resolve`, {
        method: "POST",
        token: daemon.adminToken,
        body: { action: "assign", target_agent_id: "pm-helper", dispatch_mode: "dry_run" },
      });
      assert.equal(resolvedAssign.status, 200);
      assert.equal(resolvedAssign.data.item.status, "sorted");
      assert.equal(resolvedAssign.data.item.sorted_by, "You (主 Chat)");
      assert.equal(resolvedAssign.data.item.target_agent_id, "pm-helper");
      assert.match(resolvedAssign.data.item.why, /产品助手/);

      await pollUntil(
        () =>
          sseEvents.some((e) => e.type === "inbox.received") &&
          sseEvents.some((e) => e.type === "router.sorted") &&
          sseEvents.some((e) => e.type === "router.escalated_to_you") &&
          sseEvents.some((e) => e.type === "router.you.resolved"),
        { timeoutMs: 3000, intervalMs: 30, label: "Inbox/Router/You SSE events" },
      );

      // Snapshot exposes inbox_items, you_queue, cli_drivers.dsh, role_presets, oauth_summary, and Super Agents by name
      const snap = await apiJson(`${daemon.url}/api/console/agentnet`);
      assert.equal(snap.status, 200);
      assert.ok(snap.data.cli_drivers?.dsh);
      assert.ok(snap.data.v4?.role_presets?.includes("coder"));
      assert.ok(Array.isArray(snap.data.v4?.oauth_summary));
      assert.ok(snap.data.inbox_items.length >= 5);
      assert.equal(snap.data.node_agents.find((a) => a.sa_id === "pm-helper")?.name, "产品助手");
    } finally {
      sseController.abort();
      await sseLoop;
    }
  });
});

describe("Tailnet Secret-Path Ingress (/_ts/<secret>), Whois Fallback, CSRF & SSE Query Token", () => {
  it("persists 0600 256-bit secret, strips /_ts/<secret>, verifies Tailnet identity & CSRF, and supports SSE query token", async (t) => {
    const tmp = await mkdtemp(path.join(makeTmpBase(), "an-ts-secret-"));
    const home = path.join(tmp, "home");
    let whoisCalls = [];
    const whoisResolver = async (ip) => {
      whoisCalls.push(ip);
      if (ip === "100.64.0.10") {
        return { ok: true, login: "owner@tailnet.ts.net", name: "Owner", node: "my-node" };
      }
      if (ip === "fd7a:115c:a1e0::1001") {
        return { ok: true, login: "owner@tailnet.ts.net", name: "Owner", node: "my-node" };
      }
      return { ok: false, login: null };
    };

    const daemon1 = await createDaemonServer({
      agentnetHome: home,
      port: 0,
      noUi: false,
      dashboardDistDir: DASHBOARD_DIST,
      trustedTailnetUsers: ["owner@tailnet.ts.net"],
      whoisResolver,
    });
    const secretPath = path.join(home, "router", "tailnet-ingress.secret");
    const secret1 = daemon1.tailnetIngressSecret;
    assert.match(secret1, /^[0-9a-f]{64}$/);
    assert.equal((await stat(secretPath)).mode & 0o777, 0o600);
    assert.equal((await readFile(secretPath, "utf8")).trim(), secret1);
    await daemon1.close();

    // Secret persists across restart
    const daemon = await createDaemonServer({
      agentnetHome: home,
      port: 0,
      noUi: false,
      dashboardDistDir: DASHBOARD_DIST,
      trustedTailnetUsers: ["owner@tailnet.ts.net"],
      whoisResolver,
    });
    t.after(async () => {
      await daemon.close();
      await rm(tmp, { recursive: true, force: true });
    });
    assert.equal(daemon.tailnetIngressSecret, secret1);

    // Health and snapshot never leak tailnetIngressSecret
    const health = await apiJson(`${daemon.url}/api/health`);
    assert.equal(health.status, 200);
    assert.equal(JSON.stringify(health.data).includes(secret1), false);

    // Wrong /_ts/* paths fail closed with 403 TailnetIngressRejected
    for (const badPath of ["/_ts", "/_ts/", "/_ts/wrong-secret", "/_ts/wrong-secret/api/console/agentnet"]) {
      const badRes = await apiJson(`${daemon.url}${badPath}`, {
        headers: { "Tailscale-User-Login": "owner@tailnet.ts.net" },
      });
      assert.equal(badRes.status, 403, `Expected 403 for ${badPath}`);
      assert.equal(badRes.data.code, "TailnetIngressRejected");
    }

    // Spoofed Tailscale-User-Login on localhost TCP without /_ts/<secret> fails even with UI headers
    const spoofConsole = await apiJson(`${daemon.url}/api/console/agentnet`, {
      headers: {
        "Tailscale-User-Login": "owner@tailnet.ts.net",
        "X-AgentNet-UI": "1",
        Origin: `http://127.0.0.1:${daemon.port}`,
      },
    });
    assert.equal(spoofConsole.status, 401);
    assert.equal(spoofConsole.data.code, "TailscaleHeaderRejected");

    const spoofPost = await apiJson(`${daemon.url}/api/agents`, {
      method: "POST",
      headers: {
        "Tailscale-User-Login": "owner@tailnet.ts.net",
        "X-AgentNet-UI": "1",
        Origin: `http://127.0.0.1:${daemon.port}`,
      },
      body: { agent_id: "spoof-bot", cli_driver: "mock" },
    });
    assert.equal(spoofPost.status, 401);
    assert.equal(spoofPost.data.code, "TailscaleHeaderRejected");

    // UI HTML and static assets load cleanly via /_ts/<secret>
    const uiRes = await fetch(`${daemon.url}/_ts/${secret1}/`);
    assert.equal(uiRes.status, 200);
    const uiHtml = await uiRes.text();
    assert.match(uiHtml, /AGENTNET/);

    const jsRes = await fetch(`${daemon.url}/_ts/${secret1}/app.js`);
    assert.equal(jsRes.status, 200);

    // Snapshot over /_ts/<secret> with Tailscale-User-Login + matching X-Forwarded-Host & Origin
    const tsSnap = await apiJson(`${daemon.url}/_ts/${secret1}/api/console/agentnet`, {
      headers: {
        "Tailscale-User-Login": "owner@tailnet.ts.net",
        "X-Forwarded-Host": "my-node.tailnet.ts.net:4847",
        Origin: "https://my-node.tailnet.ts.net:4847",
      },
    });
    assert.equal(tsSnap.status, 200, JSON.stringify(tsSnap.data));
    assert.equal(tsSnap.data.ok, true);
    assert.equal(tsSnap.data.auth.loopback_auto_auth, false);
    assert.equal(tsSnap.data.auth.tailnet_auto_auth, true);
    assert.equal(tsSnap.data.auth.tailnet_login, "owner@tailnet.ts.net");
    assert.equal(tsSnap.data.auth.viewer_via, "tailnet-serve");
    assert.equal(JSON.stringify(tsSnap.data).includes(secret1), false);

    // Admin writes over /_ts/<secret> succeed without Bearer token
    const tsCreate = await apiJson(`${daemon.url}/_ts/${secret1}/api/agents`, {
      method: "POST",
      headers: {
        "Tailscale-User-Login": "owner@tailnet.ts.net",
        "X-Forwarded-Host": "my-node.tailnet.ts.net:4847",
        Origin: "https://my-node.tailnet.ts.net:4847",
        "Sec-Fetch-Site": "same-origin",
      },
      body: { agent_id: "ts-bot", cli_driver: "mock" },
    });
    assert.equal(tsCreate.status, 201, JSON.stringify(tsCreate.data));

    const tsInbox = await apiJson(`${daemon.url}/_ts/${secret1}/api/router/inbox`, {
      method: "POST",
      headers: {
        "Tailscale-User-Login": "owner@tailnet.ts.net",
        "X-Forwarded-Host": "my-node.tailnet.ts.net:4847",
        Origin: "https://my-node.tailnet.ts.net:4847",
      },
      body: { title: "Tailnet inbox item", text: "triage via tailnet", dispatch_mode: "dry_run" },
    });
    assert.equal(tsInbox.status, 201, JSON.stringify(tsInbox.data));

    const tsWatchdog = await apiJson(`${daemon.url}/_ts/${secret1}/api/watchdog/tick`, {
      method: "POST",
      headers: {
        "Tailscale-User-Login": "owner@tailnet.ts.net",
        "X-Forwarded-Host": "my-node.tailnet.ts.net:4847",
        Origin: "https://my-node.tailnet.ts.net:4847",
      },
      body: {},
    });
    assert.equal(tsWatchdog.status, 200, JSON.stringify(tsWatchdog.data));

    // SSE over /_ts/<secret>/api/events
    const sseCtrl = new AbortController();
    const sseRes = await fetch(`${daemon.url}/_ts/${secret1}/api/events`, {
      signal: sseCtrl.signal,
      headers: { "Tailscale-User-Login": "owner@tailnet.ts.net" },
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get("content-type") || "", /text\/event-stream/);
    sseCtrl.abort();

    // Untrusted Tailnet user rejected 403 TailnetUserNotAllowed
    const untrusted = await apiJson(`${daemon.url}/_ts/${secret1}/api/console/agentnet`, {
      headers: { "Tailscale-User-Login": "stranger@evil.ts.net" },
    });
    assert.equal(untrusted.status, 403);
    assert.equal(untrusted.data.code, "TailnetUserNotAllowed");

    // Tailnet CSRF protections on console & admin writes
    for (const badHeaders of [
      {
        "Tailscale-User-Login": "owner@tailnet.ts.net",
        "X-Forwarded-Host": "my-node.tailnet.ts.net:4847",
        Origin: "https://evil.example",
      },
      {
        "Tailscale-User-Login": "owner@tailnet.ts.net",
        "X-Forwarded-Host": "my-node.tailnet.ts.net:4847",
        Origin: "null",
      },
      {
        "Tailscale-User-Login": "owner@tailnet.ts.net",
        "X-Forwarded-Host": "my-node.tailnet.ts.net:4847",
        Origin: "https://my-node.tailnet.ts.net:4847",
        "Sec-Fetch-Site": "cross-site",
      },
    ]) {
      const badGet = await apiJson(`${daemon.url}/_ts/${secret1}/api/console/agentnet`, {
        headers: badHeaders,
      });
      assert.equal(badGet.status, 403);
      assert.equal(badGet.data.code, "CrossOriginForbidden");

      const badPost = await apiJson(`${daemon.url}/_ts/${secret1}/api/router/inbox`, {
        method: "POST",
        headers: badHeaders,
        body: { title: "csrf", text: "csrf" },
      });
      assert.equal(badPost.status, 403);
      assert.equal(badPost.data.code, "CrossOriginForbidden");
    }

    // X-Forwarded-For Tailnet IP whois fallback (IPv4 CGNAT + IPv6 ULA; non-Tailnet rejected without calling whois)
    whoisCalls = [];
    const whoisV4 = await apiJson(`${daemon.url}/_ts/${secret1}/api/console/agentnet`, {
      headers: { "X-Forwarded-For": "100.64.0.10, 127.0.0.1" },
    });
    assert.equal(whoisV4.status, 200);
    assert.equal(whoisV4.data.auth.tailnet_auto_auth, true);
    assert.equal(whoisV4.data.auth.tailnet_login, "owner@tailnet.ts.net");
    assert.deepEqual(whoisCalls, ["100.64.0.10"]);

    whoisCalls = [];
    const whoisV6 = await apiJson(`${daemon.url}/_ts/${secret1}/api/console/agentnet`, {
      headers: { "X-Forwarded-For": "[fd7a:115c:a1e0::1001]:51234" },
    });
    assert.equal(whoisV6.status, 200);
    assert.equal(whoisV6.data.auth.tailnet_auto_auth, true);
    assert.deepEqual(whoisCalls, ["fd7a:115c:a1e0::1001"]);

    whoisCalls = [];
    for (const nonTsIp of ["192.168.1.10", "127.0.0.1"]) {
      const nonTsRes = await apiJson(`${daemon.url}/_ts/${secret1}/api/console/agentnet`, {
        headers: { "X-Forwarded-For": nonTsIp },
      });
      assert.equal(nonTsRes.status, 401);
      assert.equal(nonTsRes.data.code, "TailnetIdentityUnavailable");
    }
    assert.deepEqual(whoisCalls, []);

    // Query token allowed ONLY on /api/events under LAN guard, never on /api/console/agentnet
    const lanDaemon = await createDaemonServer({
      agentnetHome: path.join(tmp, "homeLanQuery"),
      port: 0,
      host: "0.0.0.0",
      noUi: true,
    });
    try {
      const lanConsoleQuery = await apiJson(
        `${lanDaemon.url}/api/console/agentnet?token=${encodeURIComponent(lanDaemon.adminToken)}`,
      );
      assert.equal(lanConsoleQuery.status, 401);

      const lanSseCtrl = new AbortController();
      const lanSseRes = await fetch(
        `${lanDaemon.url}/api/events?token=${encodeURIComponent(lanDaemon.adminToken)}`,
        { signal: lanSseCtrl.signal },
      );
      assert.equal(lanSseRes.status, 200);
      assert.match(lanSseRes.headers.get("content-type") || "", /text\/event-stream/);
      lanSseCtrl.abort();
    } finally {
      await lanDaemon.close();
    }
  });
});
