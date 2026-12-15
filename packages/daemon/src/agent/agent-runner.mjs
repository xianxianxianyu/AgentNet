#!/usr/bin/env node
/**
 * Per-Super-Agent isolated Runner process.
 *
 * Responsibilities:
 *  - Acquire exclusive single-writer lock ($AGENTNET_HOME/agents/<id>/runner.lock)
 *  - Enforce Clean Env (strip admin tokens, expose only scoped agent token)
 *  - Stage an executable `agentnet` PATH shim + preserve `~/.local/bin` for user-installed CLI tools
 *  - Mount isolated SandboxDriver (dir / git-worktree / layerfs)
 *  - Consume Daemon Router SSE stream and run serial Turn queue via CliDriver
 *  - Auto-download CAS Blob attachments into sandbox .inbox/<msg_id>/ with SHA-256 check
 *  - Orca-style auto-reply fallback when CLI finishes with non-NO_REPLY output
 *  - Persist cli_session_id to state.json & sandbox.commit() after each Turn
 *  - Honor idle_ttl_sec warm window for mode="on_demand" then cleanly sandbox.unmount() & exit
 */

import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import {
  appendFile,
  chmod,
  mkdir,
  open,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_HOME,
  DEFAULT_URL,
  ENV_VARS,
  SENSITIVE_ENV_KEYS,
  expandHome,
} from "../../../protocol/src/index.mjs";
import { scrubBrainCredentialsEnv } from "./dsh-oauth-bridge.mjs";
import { runCliTurn } from "./dsh-runtime.mjs";
import { createSandboxDriver } from "./sandbox-driver.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..");
const CLI_BIN_PATH = path.join(REPO_ROOT, "packages", "cli", "bin", "agentnet.mjs");

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === "EPERM") return true;
    return false;
  }
}

async function writeJsonAtomic(filePath, data, mode = 0o600) {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`,
  );
  try {
    await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode });
    try {
      await chmod(tmp, mode);
    } catch {
      // ignore
    }
    await rename(tmp, filePath);
  } catch (err) {
    try {
      await unlink(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

async function readJsonSafe(filePath) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    return null;
  }
}

async function appendRunnerLog(logPath, record) {
  await mkdir(path.dirname(logPath), { recursive: true, mode: 0o700 });
  const entry = {
    ts: new Date().toISOString(),
    pid: process.pid,
    ...record,
  };
  await appendFile(logPath, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    await chmod(logPath, 0o600);
  } catch {
    // ignore
  }
}

/**
 * Stage a deterministic `agentnet` CLI shim under `$AGENTNET_HOME/run/bin/agentnet`
 * so isolated Agent CLI turns always invoke this exact workspace's CLI binary.
 */
export async function ensureAgentNetCliShim(
  agentnetHome,
  { cliBinPath = CLI_BIN_PATH, nodePath = process.execPath } = {},
) {
  const shimDir = path.join(expandHome(agentnetHome), "run", "bin");
  await mkdir(shimDir, { recursive: true, mode: 0o700 });
  try {
    await chmod(shimDir, 0o700);
  } catch {
    // ignore
  }
  const shimPath = path.join(shimDir, "agentnet");
  const escapedNode = String(nodePath).replace(/"/g, '\\"');
  const escapedCli = String(cliBinPath).replace(/"/g, '\\"');
  const content = `#!/bin/sh\nexec "${escapedNode}" "${escapedCli}" "$@"\n`;
  await writeFile(shimPath, content, { encoding: "utf8", mode: 0o755 });
  try {
    await chmod(shimPath, 0o755);
  } catch {
    // ignore
  }
  return shimDir;
}

/**
 * Atomic exclusive single-writer lock on `$AGENTNET_HOME/agents/<id>/runner.lock`.
 * Recovers stale locks left behind by SIGKILLed dead PIDs safely.
 */
export async function acquireRunnerLock(lockPath, { agentId, epoch = Date.now() } = {}) {
  await mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });

  const tryCreate = async () => {
    const fh = await open(lockPath, "wx", 0o600);
    try {
      const payload = {
        agent_id: agentId,
        pid: process.pid,
        started_at: new Date().toISOString(),
        epoch,
      };
      await fh.writeFile(`${JSON.stringify(payload, null, 2)}\n`, "utf8");
      return payload;
    } finally {
      await fh.close();
    }
  };

  try {
    return await tryCreate();
  } catch (err) {
    if (!err || err.code !== "EEXIST") throw err;
  }

  const existing = await readJsonSafe(lockPath);
  const existingPid = Number(existing?.pid);
  if (Number.isInteger(existingPid) && existingPid !== process.pid && isPidAlive(existingPid)) {
    const lockErr = new Error(
      `RunnerLockHeld: agent "${agentId}" already has an active Runner (PID ${existingPid}).`,
    );
    lockErr.code = "RunnerLockHeld";
    lockErr.holderPid = existingPid;
    throw lockErr;
  }

  try {
    await unlink(lockPath);
  } catch (err) {
    if (err && err.code !== "ENOENT") throw err;
  }

  try {
    return await tryCreate();
  } catch (err) {
    if (err && err.code === "EEXIST") {
      const raceHolder = await readJsonSafe(lockPath);
      const lockErr = new Error(
        `RunnerLockHeld: concurrent Runner acquired lock for "${agentId}" (PID ${raceHolder?.pid || "unknown"}).`,
      );
      lockErr.code = "RunnerLockHeld";
      throw lockErr;
    }
    throw err;
  }
}

export async function releaseRunnerLock(lockPath) {
  const existing = await readJsonSafe(lockPath);
  if (existing && Number(existing.pid) !== process.pid) {
    return false;
  }
  try {
    await unlink(lockPath);
    return true;
  } catch (err) {
    if (err && err.code === "ENOENT") return false;
    throw err;
  }
}

/**
 * Construct a Clean Env for child CLI processes:
 * strips all daemon admin credentials, exposes only this Super Agent's scoped token,
 * injects `agentnet` PATH shim, and preserves `~/.local/bin` for user-installed CLI tools.
 */
export function buildCleanChildEnv({
  baseEnv = process.env,
  agentnetHome = DEFAULT_HOME,
  moyuHome = null,
  agentId,
  agentToken,
  routerUrl,
  sandboxPath,
  browserStorageDir = null,
  envelope = null,
  shimDir = null,
  extraEnv = null,
}) {
  const resolvedHome = expandHome(agentnetHome || moyuHome || DEFAULT_HOME);
  const clean = scrubBrainCredentialsEnv(baseEnv, { preserveAgentToken: false });
  if (extraEnv && typeof extraEnv === "object") {
    const scrubbedExtra = scrubBrainCredentialsEnv(extraEnv, { preserveAgentToken: false });
    for (const [k, v] of Object.entries(scrubbedExtra)) {
      if (v === undefined) continue;
      clean[k] = v;
    }
  }

  const nodeBinDir = path.dirname(process.execPath);
  const localBinDir = path.join(baseEnv.HOME || os.homedir(), ".local", "bin");
  const resolvedShimDir = shimDir || path.join(resolvedHome, "run", "bin");
  const curPath = String(clean.PATH || "");
  const pathParts = curPath.split(path.delimiter).filter(Boolean);
  // Prepend shimDir so `agentnet` resolves to this exact runtime; preserve existing PATH & append ~/.local/bin + node if missing
  const mergedPath = [resolvedShimDir];
  for (const seg of pathParts) {
    if (!mergedPath.includes(seg)) mergedPath.push(seg);
  }
  for (const extra of [localBinDir, nodeBinDir]) {
    if (!mergedPath.includes(extra)) mergedPath.push(extra);
  }
  clean.PATH = mergedPath.join(path.delimiter);

  clean[ENV_VARS.HOME] = resolvedHome;
  clean[ENV_VARS.AGENT_ID] = agentId;
  clean[ENV_VARS.TOKEN] = agentToken;
  clean[ENV_VARS.URL] = routerUrl;
  clean[ENV_VARS.AGENT_WORKSPACE] = sandboxPath;
  if (browserStorageDir) {
    clean[ENV_VARS.BROWSER_STORAGE_DIR] = browserStorageDir;
  }

  if (envelope) {
    clean[ENV_VARS.WAKE_MSG_ID] = String(envelope.msg_id || "");
    clean[ENV_VARS.WAKE_FROM] = String(envelope.from || "");
    clean[ENV_VARS.WAKE_HOP_COUNT] = String(envelope.hop_count || 0);
    if (envelope.trace_id) {
      clean[ENV_VARS.TRACE_ID] = String(envelope.trace_id);
    }
    clean[ENV_VARS.PARENT_MSG_ID] = String(envelope.msg_id || "");
    if (envelope.ephemeral_session === true) {
      clean[ENV_VARS.EPHEMERAL_SESSION] = "1";
      if (envelope.external_tenant) {
        clean[ENV_VARS.EXTERNAL_TENANT] = String(envelope.external_tenant);
      }
    }
  }

  return clean;
}

function sanitizeFilename(raw) {
  const base = path.basename(String(raw || "attachment.bin"));
  const cleaned = base.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "");
  return cleaned || "attachment.bin";
}

function downloadBlobToFile({ routerUrl, agentToken, sha256, destPath }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(`${routerUrl.replace(/\/+$/, "")}/api/router/blobs/${encodeURIComponent(sha256)}`);
    const client = parsed.protocol === "https:" ? https : http;
    const req = client.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        headers: {
          Authorization: `Bearer ${agentToken}`,
        },
      },
      async (res) => {
        if (res.statusCode !== 200) {
          let errBody = "";
          res.on("data", (c) => {
            if (errBody.length < 1024) errBody += c.toString("utf8");
          });
          res.on("end", () => {
            reject(new Error(`Blob download failed (${res.statusCode}): ${errBody.trim()}`));
          });
          return;
        }
        try {
          await mkdir(path.dirname(destPath), { recursive: true, mode: 0o700 });
          const hash = createHash("sha256");
          let bytes = 0;
          const hasher = new Transform({
            transform(chunk, _enc, cb) {
              bytes += chunk.length;
              hash.update(chunk);
              cb(null, chunk);
            },
          });
          await pipeline(res, hasher, createWriteStream(destPath, { mode: 0o600 }));
          const actual = hash.digest("hex");
          if (actual !== sha256.toLowerCase()) {
            try {
              await unlink(destPath);
            } catch {
              // ignore
            }
            reject(new Error(`Downloaded blob SHA-256 mismatch: expected ${sha256}, got ${actual}`));
            return;
          }
          resolve({ sha256: actual, size: bytes, local_path: destPath });
        } catch (err) {
          reject(err);
        }
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function httpJsonRequest(urlStr, { method = "POST", token = "", body = null, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const client = parsed.protocol === "https:" ? https : http;
    const rawBody = body !== null ? JSON.stringify(body) : null;
    const headers = {
      Accept: "application/json",
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (rawBody !== null) {
      headers["Content-Type"] = "application/json; charset=utf-8";
      headers["Content-Length"] = String(Buffer.byteLength(rawBody, "utf8"));
    }

    const req = client.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let data = null;
          try {
            data = text.trim() ? JSON.parse(text) : { ok: res.statusCode < 400 };
          } catch {
            data = { ok: false, raw: text };
          }
          resolve({ status: res.statusCode || 0, data });
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`HTTP timeout after ${timeoutMs}ms`));
    });
    req.on("error", reject);
    if (rawBody !== null) req.write(rawBody);
    req.end();
  });
}

function formatInboundPrompt(envelope, downloadedBlobs = []) {
  if (envelope?.ephemeral_session === true) {
    const extLines = [];
    if (envelope.text) extLines.push(envelope.text);
    const payloadKeys = envelope.payload ? Object.keys(envelope.payload) : [];
    if (payloadKeys.length > 0 && !payloadKeys.every((k) => k.startsWith("mock_"))) {
      extLines.push("```json");
      extLines.push(JSON.stringify(envelope.payload, null, 2));
      extLines.push("```");
    }
    return extLines.join("\n\n").trim();
  }

  const lines = [
    `[Incoming AgentNet Message]`,
    `from: ${envelope.from}`,
    `msg_id: ${envelope.msg_id}`,
    `kind: ${envelope.kind}`,
    `hop_count: ${envelope.hop_count || 0}`,
  ];
  if (envelope.subject) lines.push(`subject: ${envelope.subject}`);
  if (downloadedBlobs.length > 0) {
    lines.push(`attachments:`);
    for (const b of downloadedBlobs) {
      lines.push(`  - ${b.filename} (${b.size} bytes, sha256=${b.sha256}) -> ${b.local_path}`);
    }
  }
  lines.push("");
  if (envelope.text) lines.push(envelope.text);
  const payloadKeys = envelope.payload ? Object.keys(envelope.payload) : [];
  if (payloadKeys.length > 0 && !payloadKeys.every((k) => k.startsWith("mock_"))) {
    lines.push("");
    lines.push("```json");
    lines.push(JSON.stringify(envelope.payload, null, 2));
    lines.push("```");
  }
  return lines.join("\n").trim();
}

export async function runAgentRunner({
  agentId,
  agentnetHome = process.env[ENV_VARS.HOME] || DEFAULT_HOME,
  routerUrl = process.env[ENV_VARS.URL] || DEFAULT_URL,
}) {
  // Defensive Clean Env scrub inside Runner process itself
  for (const key of SENSITIVE_ENV_KEYS) {
    delete process.env[key];
  }

  const resolvedHome = expandHome(agentnetHome);
  const resolvedRouterUrl = String(routerUrl).replace(/\/+$/, "");
  const agentDir = path.join(resolvedHome, "agents", agentId);
  const manifestPath = path.join(agentDir, "agent.json");
  const tokenPath = path.join(agentDir, "token");
  const statePath = path.join(agentDir, "state.json");
  const lockPath = path.join(agentDir, "runner.lock");
  const logPath = path.join(agentDir, "logs", "runner.jsonl");

  const manifest = await readJsonSafe(manifestPath);
  if (!manifest) {
    throw new Error(`Missing or invalid agent manifest at ${manifestPath}`);
  }

  let agentToken = String(process.env[ENV_VARS.TOKEN] || "").trim();
  if (!agentToken) {
    try {
      agentToken = (await readFile(tokenPath, "utf8")).trim();
    } catch {
      throw new Error(`Missing agent scoped token at ${tokenPath}`);
    }
  }

  const epoch = Date.now();
  await acquireRunnerLock(lockPath, { agentId, epoch });
  const shimDir = await ensureAgentNetCliShim(resolvedHome).catch(() => null);

  const sandbox = createSandboxDriver({ agentDir, manifest });
  let sandboxPath = null;
  let shuttingDown = false;
  let busy = false;
  let draining = false;
  let idleTimer = null;
  let sseReq = null;
  let reconnectTimer = null;
  let consecutiveFailures = 0;

  const turnQueue = [];
  const seenQueuedMsgIds = new Set();

  const lifecycleMode = String(manifest?.lifecycle?.mode || "on_demand").toLowerCase();
  const idleTtlSec = Number(manifest?.lifecycle?.idle_ttl_sec ?? 300);
  const turnTimeoutMs = Math.max(5, Number(manifest?.lifecycle?.turn_timeout_sec ?? 600)) * 1000;

  let resolveExitPromise;
  const exitPromise = new Promise((resolve) => {
    resolveExitPromise = resolve;
  });

  async function reportHeartbeat(state, extra = {}) {
    try {
      const sbStatus = await sandbox.status();
      const persistedState = (await readJsonSafe(statePath)) || {};
      await httpJsonRequest(
        `${resolvedRouterUrl}/api/agents/${encodeURIComponent(agentId)}/heartbeat`,
        {
          method: "POST",
          token: agentToken,
          body: {
            state,
            pid: state === "dormant" ? null : process.pid,
            epoch,
            cli_session_id: persistedState.cli_session_id || null,
            total_turns: persistedState.total_turns || 0,
            last_turn_at: persistedState.last_turn_at || null,
            last_commit: persistedState.last_commit || sbStatus.headCommit || null,
            sandbox: sbStatus,
            ...extra,
          },
          timeoutMs: 5000,
        },
      );
    } catch {
      // Daemon may be restarting or shutting down
    }
  }

  async function emitTelemetry(eventPayload) {
    try {
      await httpJsonRequest(`${resolvedRouterUrl}/api/router/messages`, {
        method: "POST",
        token: agentToken,
        body: {
          from: agentId,
          to: "owner",
          kind: "telemetry.turn_progress",
          lane: "control",
          delivery: "ephemeral",
          payload: eventPayload,
        },
        timeoutMs: 3000,
      });
    } catch {
      // ephemeral telemetry is best-effort
    }
  }

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleTimer() {
    clearIdleTimer();
    if (shuttingDown || busy || turnQueue.length > 0) return;
    if (lifecycleMode === "daemon") return;
    if (!Number.isFinite(idleTtlSec) || idleTtlSec <= 0) return;

    idleTimer = setTimeout(() => {
      if (!busy && turnQueue.length === 0 && !shuttingDown) {
        gracefulShutdown("idle_ttl_expired");
      }
    }, Math.max(50, Math.round(idleTtlSec * 1000)));
    idleTimer.unref?.();
  }

  async function executeTurn(envelope) {
    busy = true;
    clearIdleTimer();
    const isEphemeralSession = envelope?.ephemeral_session === true;

    await appendRunnerLog(logPath, {
      event: "turn.start",
      msg_id: envelope.msg_id,
      from: envelope.from,
      kind: envelope.kind,
      hop_count: envelope.hop_count || 0,
      ephemeral_session: isEphemeralSession,
    });
    await reportHeartbeat("busy", { current_msg_id: envelope.msg_id });

    try {
      const downloadedBlobs = [];
      if (Array.isArray(envelope.blobs) && envelope.blobs.length > 0) {
        for (const blob of envelope.blobs) {
          const safeName = sanitizeFilename(blob.filename);
          const destPath = path.join(sandboxPath, ".inbox", envelope.msg_id, safeName);
          const dl = await downloadBlobToFile({
            routerUrl: resolvedRouterUrl,
            agentToken,
            sha256: blob.sha256,
            destPath,
          });
          downloadedBlobs.push({
            ...blob,
            ...dl,
          });
        }
      }

      const enrichedEnvelope = {
        ...envelope,
        _downloaded_blobs: downloadedBlobs,
      };
      const promptText = formatInboundPrompt(enrichedEnvelope, downloadedBlobs);
      const sessionState = isEphemeralSession ? {} : (await readJsonSafe(statePath)) || {};
      let browserStorageDir = null;
      if (manifest?.browser?.enabled) {
        browserStorageDir = path.join(agentDir, "browser-storage");
        await mkdir(browserStorageDir, { recursive: true, mode: 0o700 });
        await chmod(browserStorageDir, 0o700).catch(() => {});
      }
      const childEnv = buildCleanChildEnv({
        baseEnv: process.env,
        agentnetHome: resolvedHome,
        agentId,
        agentToken,
        routerUrl: resolvedRouterUrl,
        sandboxPath,
        browserStorageDir,
        envelope: enrichedEnvelope,
        shimDir,
      });

      const result = await runCliTurn({
        agent: manifest,
        agentDir,
        sandboxPath,
        envelope: enrichedEnvelope,
        promptText,
        sessionState,
        env: childEnv,
        timeoutMs: turnTimeoutMs,
        onProgress: (progress) => {
          appendRunnerLog(logPath, {
            event: "turn.progress",
            msg_id: envelope.msg_id,
            ephemeral_session: isEphemeralSession,
            ...progress,
          }).catch(() => {});
          if (!isEphemeralSession) {
            emitTelemetry({
              agent_id: agentId,
              msg_id: envelope.msg_id,
              ...progress,
            });
          }
        },
      });

      let commitInfo = null;
      const autoCommit =
        !isEphemeralSession &&
        (manifest?.sandbox?.auto_commit_on_turn_end ??
          manifest?.sandbox?.layerfs?.auto_commit_on_turn_end) !== false;
      if (result.exitCode === 0 && autoCommit) {
        commitInfo = await sandbox.commit({
          message: `turn:${envelope.msg_id}`,
          msgId: envelope.msg_id,
        });
      }

      let nextState = sessionState;
      if (!isEphemeralSession) {
        nextState = {
          ...sessionState,
          ...(result.extraState || {}),
          cli_session_id: result.nextSessionId || sessionState.cli_session_id || null,
          total_turns: Number(sessionState.total_turns || 0) + 1,
          last_turn_at: new Date().toISOString(),
          last_msg_id: envelope.msg_id,
          last_commit: commitInfo?.commitId || sessionState.last_commit || null,
          last_exit_code: result.exitCode,
        };
        await writeJsonAtomic(statePath, nextState, 0o600);
      }

      const trimmedFinal = String(result.finalText || "").trim();
      if (result.exitCode === 0) {
        if (!result.explicitReplySent && trimmedFinal && trimmedFinal !== "NO_REPLY") {
          await httpJsonRequest(`${resolvedRouterUrl}/api/router/messages`, {
            method: "POST",
            token: agentToken,
            body: {
              from: agentId,
              to: envelope.from,
              kind: "task.reply",
              reply_to: envelope.msg_id,
              parent_msg_id: envelope.msg_id,
              ...(envelope.trace_id ? { trace_id: envelope.trace_id } : {}),
              correlation_id: envelope.correlation_id || envelope.msg_id,
              hop_count: envelope.hop_count || 0,
              text: trimmedFinal,
              payload: isEphemeralSession
                ? { ephemeral_session: true }
                : {
                    agent_id: agentId,
                    pid: process.pid,
                    cli_session_id: nextState.cli_session_id,
                    total_turns: nextState.total_turns,
                    last_commit: nextState.last_commit,
                  },
            },
          });
        }
        await httpJsonRequest(
          `${resolvedRouterUrl}/api/router/messages/${encodeURIComponent(envelope.msg_id)}/ack`,
          {
            method: "POST",
            token: agentToken,
            body: { agent_id: agentId },
          },
        );
      } else if (isEphemeralSession) {
        const errText = result.stderr || trimmedFinal || `CLI exited with code ${result.exitCode}`;
        await httpJsonRequest(`${resolvedRouterUrl}/api/router/messages`, {
          method: "POST",
          token: agentToken,
          body: {
            from: agentId,
            to: envelope.from,
            kind: "task.error",
            reply_to: envelope.msg_id,
            parent_msg_id: envelope.msg_id,
            ...(envelope.trace_id ? { trace_id: envelope.trace_id } : {}),
            correlation_id: envelope.correlation_id || envelope.msg_id,
            hop_count: envelope.hop_count || 0,
            text: `Error (exit ${result.exitCode}): ${errText.slice(0, 4000)}`,
            payload: {
              ephemeral_session: true,
              exit_code: result.exitCode,
              timed_out: Boolean(result.timedOut),
            },
          },
        });
        await httpJsonRequest(
          `${resolvedRouterUrl}/api/router/messages/${encodeURIComponent(envelope.msg_id)}/ack`,
          {
            method: "POST",
            token: agentToken,
            body: { agent_id: agentId },
          },
        );
      } else {
        const errText = result.stderr || trimmedFinal || `CLI exited with code ${result.exitCode}`;
        const failRes = await httpJsonRequest(
          `${resolvedRouterUrl}/api/router/messages/${encodeURIComponent(envelope.msg_id)}/fail`,
          {
            method: "POST",
            token: agentToken,
            body: {
              agent_id: agentId,
              error: errText.slice(0, 4000),
            },
          },
        );
        if (failRes.status >= 400 || failRes.data?.dead_lettered === true) {
          await httpJsonRequest(`${resolvedRouterUrl}/api/router/messages`, {
            method: "POST",
            token: agentToken,
            body: {
              from: agentId,
              to: envelope.from,
              kind: "task.error",
              reply_to: envelope.msg_id,
              parent_msg_id: envelope.msg_id,
              ...(envelope.trace_id ? { trace_id: envelope.trace_id } : {}),
              correlation_id: envelope.correlation_id || envelope.msg_id,
              hop_count: envelope.hop_count || 0,
              text: `Error (exit ${result.exitCode}): ${errText.slice(0, 4000)}`,
              payload: {
                exit_code: result.exitCode,
                timed_out: Boolean(result.timedOut),
                dead_lettered: Boolean(failRes.data?.dead_lettered),
                attempts: failRes.data?.attempts ?? null,
              },
            },
          });
        }
      }

      await appendRunnerLog(logPath, {
        event: "turn.end",
        msg_id: envelope.msg_id,
        exit_code: result.exitCode,
        ephemeral_session: isEphemeralSession,
        cli_session_id: isEphemeralSession ? null : nextState.cli_session_id,
        total_turns: isEphemeralSession ? null : nextState.total_turns,
        commit_id: isEphemeralSession ? null : nextState.last_commit,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await appendRunnerLog(logPath, {
        event: "turn.error",
        msg_id: envelope.msg_id,
        ephemeral_session: isEphemeralSession,
        error: msg,
      });
      try {
        if (isEphemeralSession) {
          await httpJsonRequest(`${resolvedRouterUrl}/api/router/messages`, {
            method: "POST",
            token: agentToken,
            body: {
              from: agentId,
              to: envelope.from,
              kind: "task.error",
              reply_to: envelope.msg_id,
              parent_msg_id: envelope.msg_id,
              ...(envelope.trace_id ? { trace_id: envelope.trace_id } : {}),
              hop_count: envelope.hop_count || 0,
              text: `Runner error: ${msg.slice(0, 4000)}`,
              payload: { ephemeral_session: true },
            },
          });
          await httpJsonRequest(
            `${resolvedRouterUrl}/api/router/messages/${encodeURIComponent(envelope.msg_id)}/ack`,
            {
              method: "POST",
              token: agentToken,
              body: { agent_id: agentId },
            },
          );
        } else {
          const failRes = await httpJsonRequest(
            `${resolvedRouterUrl}/api/router/messages/${encodeURIComponent(envelope.msg_id)}/fail`,
            {
              method: "POST",
              token: agentToken,
              body: {
                agent_id: agentId,
                error: msg.slice(0, 4000),
              },
            },
          );
          if (failRes.status >= 400 || failRes.data?.dead_lettered === true) {
            await httpJsonRequest(`${resolvedRouterUrl}/api/router/messages`, {
              method: "POST",
              token: agentToken,
              body: {
                from: agentId,
                to: envelope.from,
                kind: "task.error",
                reply_to: envelope.msg_id,
                parent_msg_id: envelope.msg_id,
                ...(envelope.trace_id ? { trace_id: envelope.trace_id } : {}),
                hop_count: envelope.hop_count || 0,
                text: `Runner error: ${msg.slice(0, 4000)}`,
                payload: {
                  dead_lettered: Boolean(failRes.data?.dead_lettered),
                  attempts: failRes.data?.attempts ?? null,
                },
              },
            });
          }
        }
      } catch {
        // ignore secondary report errors
      }
    } finally {
      busy = false;
      if (!shuttingDown && turnQueue.length === 0) {
        await reportHeartbeat("idle_warm", { current_msg_id: null });
        scheduleIdleTimer();
      }
    }
  }

  async function drainTurnQueue() {
    if (draining || busy || shuttingDown) return;
    draining = true;
    try {
      while (turnQueue.length > 0 && !shuttingDown) {
        const nextEnvelope = turnQueue.shift();
        await executeTurn(nextEnvelope);
      }
    } finally {
      draining = false;
    }
    if (!busy && turnQueue.length === 0 && !shuttingDown) {
      await reportHeartbeat("idle_warm", { current_msg_id: null });
      scheduleIdleTimer();
    }
  }

  function handleIncomingEnvelope(envelope) {
    if (!envelope || typeof envelope !== "object") return;
    if (envelope.delivery === "ephemeral") {
      const receivedAt = Date.now();
      const createdMs = Date.parse(envelope.created_at || "");
      const latencyMs = Number.isFinite(createdMs) ? Math.max(0, receivedAt - createdMs) : null;
      appendRunnerLog(logPath, {
        event: "ephemeral.received",
        msg_id: envelope.msg_id,
        from: envelope.from,
        kind: envelope.kind,
        text: envelope.text || "",
        payload: envelope.payload || {},
        latency_ms: latencyMs,
      }).catch(() => {});
      return;
    }

    const deliveryKey = envelope.msg_id
      ? `${envelope.msg_id}#${Number(envelope.attempts || 0)}#${envelope.replayed_at || ""}`
      : null;
    if (deliveryKey && seenQueuedMsgIds.has(deliveryKey)) {
      return;
    }
    if (deliveryKey) {
      seenQueuedMsgIds.add(deliveryKey);
      if (seenQueuedMsgIds.size > 2000) {
        const first = seenQueuedMsgIds.values().next().value;
        seenQueuedMsgIds.delete(first);
      }
    }

    clearIdleTimer();
    turnQueue.push(envelope);
    if (!busy) {
      drainTurnQueue();
    }
  }

  function connectSseStream() {
    if (shuttingDown) return;
    const streamUrl = new URL(
      `${resolvedRouterUrl}/api/router/stream?agent=${encodeURIComponent(agentId)}&role=runner`,
    );
    const client = streamUrl.protocol === "https:" ? https : http;

    const req = client.request(
      {
        hostname: streamUrl.hostname,
        port: streamUrl.port || (streamUrl.protocol === "https:" ? 443 : 80),
        path: `${streamUrl.pathname}${streamUrl.search}`,
        method: "GET",
        headers: {
          Authorization: `Bearer ${agentToken}`,
          Accept: "text/event-stream",
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          scheduleReconnect(`HTTP ${res.statusCode}`);
          return;
        }
        consecutiveFailures = 0;
        reportHeartbeat(busy ? "busy" : "idle_warm").catch(() => {});
        if (!busy && turnQueue.length === 0) {
          scheduleIdleTimer();
        }

        let buf = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          buf += chunk;
          const frames = buf.split(/\r?\n\r?\n/);
          buf = frames.pop() || "";
          for (const frame of frames) {
            if (!frame.trim() || frame.trim().startsWith(":")) continue;
            let eventType = "message";
            const dataLines = [];
            for (const line of frame.split(/\r?\n/)) {
              if (line.startsWith("event:")) {
                eventType = line.slice("event:".length).trim();
              } else if (line.startsWith("data:")) {
                dataLines.push(line.slice("data:".length).trim());
              }
            }
            if (eventType === "message" && dataLines.length > 0) {
              try {
                const envObj = JSON.parse(dataLines.join("\n"));
                handleIncomingEnvelope(envObj);
              } catch {
                // ignore malformed SSE JSON
              }
            }
          }
        });

        res.on("end", () => {
          if (!shuttingDown) scheduleReconnect("stream ended");
        });
        res.on("error", (err) => {
          if (!shuttingDown) scheduleReconnect(err.message);
        });
      },
    );

    req.on("error", (err) => {
      if (!shuttingDown) scheduleReconnect(err.message);
    });
    req.end();
    sseReq = req;
  }

  function scheduleReconnect(reason) {
    if (shuttingDown) return;
    consecutiveFailures += 1;
    appendRunnerLog(logPath, {
      event: "sse.disconnected",
      reason,
      attempt: consecutiveFailures,
    }).catch(() => {});
    if (consecutiveFailures >= 8) {
      gracefulShutdown("hub_unreachable");
      return;
    }
    const delay = Math.min(2000, 150 * consecutiveFailures);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectSseStream();
    }, delay);
    reconnectTimer.unref?.();
  }

  async function gracefulShutdown(reason = "signal") {
    if (shuttingDown) return;
    shuttingDown = true;
    clearIdleTimer();
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (sseReq) {
      try {
        sseReq.destroy();
      } catch {
        // ignore
      }
      sseReq = null;
    }

    await appendRunnerLog(logPath, { event: "runner.stopping", reason });
    try {
      await sandbox.unmount();
    } catch (err) {
      await appendRunnerLog(logPath, {
        event: "sandbox.unmount_error",
        error: err instanceof Error ? err.message : String(err),
      }).catch(() => {});
    }
    await reportHeartbeat("dormant", { reason, current_msg_id: null });
    await releaseRunnerLock(lockPath).catch(() => {});
    await appendRunnerLog(logPath, { event: "runner.exited", reason }).catch(() => {});
    resolveExitPromise(0);
  }

  const onSigTerm = () => gracefulShutdown("SIGTERM");
  const onSigInt = () => gracefulShutdown("SIGINT");
  process.once("SIGTERM", onSigTerm);
  process.once("SIGINT", onSigInt);

  try {
    await appendRunnerLog(logPath, {
      event: "runner.starting",
      agent_id: agentId,
      mode: lifecycleMode,
      idle_ttl_sec: idleTtlSec,
      cli_driver: manifest?.cli?.driver || "mock",
    });
    await reportHeartbeat("mounting");
    const mountInfo = await sandbox.mount({ agentId, epoch });
    sandboxPath = mountInfo.mountPath;
    await appendRunnerLog(logPath, {
      event: "sandbox.mounted",
      driver: mountInfo.driver,
      mount_path: sandboxPath,
      mount_count: mountInfo.mountCount,
    });
    connectSseStream();
  } catch (err) {
    await reportHeartbeat("error", {
      error: err instanceof Error ? err.message : String(err),
    });
    await releaseRunnerLock(lockPath).catch(() => {});
    throw err;
  }

  const code = await exitPromise;
  process.off("SIGTERM", onSigTerm);
  process.off("SIGINT", onSigInt);
  return code;
}

function parseRunnerArgs(argv) {
  const opts = {
    agentId: process.env[ENV_VARS.AGENT_ID] || "",
    agentnetHome: process.env[ENV_VARS.HOME] || DEFAULT_HOME,
    routerUrl: process.env[ENV_VARS.URL] || DEFAULT_URL,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if ((a === "--id" || a === "--agent") && argv[i + 1]) {
      opts.agentId = argv[++i];
    } else if (a.startsWith("--id=")) {
      opts.agentId = a.slice("--id=".length);
    } else if ((a === "--home" || a === "--agentnet-home" || a === "--moyu-home") && argv[i + 1]) {
      opts.agentnetHome = argv[++i];
    } else if (a.startsWith("--home=")) {
      opts.agentnetHome = a.slice("--home=".length);
    } else if (a.startsWith("--agentnet-home=")) {
      opts.agentnetHome = a.slice("--agentnet-home=".length);
    } else if (a.startsWith("--moyu-home=")) {
      opts.agentnetHome = a.slice("--moyu-home=".length);
    } else if ((a === "--url" || a === "--router-url") && argv[i + 1]) {
      opts.routerUrl = argv[++i];
    } else if (a.startsWith("--url=")) {
      opts.routerUrl = a.slice("--url=".length);
    } else if (a.startsWith("--router-url=")) {
      opts.routerUrl = a.slice("--router-url=".length);
    }
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseRunnerArgs(process.argv.slice(2));
  if (!opts.agentId) {
    console.error("[agentnet-runner] Missing --id <agent_id>");
    process.exit(1);
  }
  runAgentRunner(opts)
    .then((code) => {
      process.exit(code ?? 0);
    })
    .catch((err) => {
      console.error(`[agentnet-runner] fatal: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(err?.code === "RunnerLockHeld" ? 2 : 1);
    });
}
