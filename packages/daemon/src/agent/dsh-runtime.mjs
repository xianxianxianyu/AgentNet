import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  accessSync,
  constants as fsConstants,
  createReadStream,
  existsSync,
  readFileSync,
  statSync,
} from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import {
  CLI_DRIVERS,
  DEFAULT_MODEL_ROUTES,
  DEFAULT_ROLE_SLOTS,
  DEFAULT_SUPER_AGENT_LEAD_MODEL,
  DEFAULT_SUPER_AGENT_PARTNER_MODEL,
  DSH_KERNEL_PRESETS,
  DSH_ROLE_PRESETS,
  ENV_VARS,
  SESSION_EVENT_SURFACES,
  SWITCHBOARD_ROLES,
  buildInlinePreview,
  generateSessionId,
} from "../../../protocol/src/index.mjs";
import { scrubBrainCredentialsEnv } from "./dsh-oauth-bridge.mjs";
import {
  createHttpError,
  ensurePrivateDir,
  readJsonIfExists,
  writeFileAtomic,
  writeJsonAtomic,
} from "../router/router-store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT_DIR = path.resolve(__dirname, "../../../..");
export const DEFAULT_CORDIS_PATCH_PATH = path.join(
  REPO_ROOT_DIR,
  "profiles",
  "agentnet",
  "cordis.patch.yml",
);
export const DEFAULT_DSH_INSTALL_DIR = "/opt/homebrew/lib/node_modules/@deepseek-ai/dsh";
export const DEFAULT_DSH_APP_BIN =
  "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh";

export const SUPPORTED_CLI_DRIVERS = [...CLI_DRIVERS];

export function parseModelRoute(routeInput = null, fallback = DEFAULT_MODEL_ROUTES.coder) {
  const fbStr =
    typeof fallback === "string" && fallback.includes("/")
      ? fallback.trim()
      : `${fallback?.provider || "deepseek-official"}/${fallback?.model || "deepseek-flash"}`;
  const [fbProv, ...fbModelParts] = fbStr.split("/");
  const fbModel = fbModelParts.join("/") || "deepseek-flash";

  if (routeInput && typeof routeInput === "object") {
    const prov = String(routeInput.provider || fbProv).trim();
    const mod = String(routeInput.model || fbModel).trim();
    return { route: `${prov}/${mod}`, provider: prov, model: mod };
  }
  const raw = String(routeInput || "").trim();
  if (!raw) {
    return { route: `${fbProv}/${fbModel}`, provider: fbProv, model: fbModel };
  }
  if (raw.includes("/")) {
    const [prov, ...rest] = raw.split("/");
    const cleanProv = prov.trim() || fbProv;
    const cleanMod = rest.join("/").trim() || fbModel;
    return { route: `${cleanProv}/${cleanMod}`, provider: cleanProv, model: cleanMod };
  }
  return { route: `${fbProv}/${raw}`, provider: fbProv, model: raw };
}

const VERSION_CACHE_TTL_MS = 5 * 60_000;
const cliVersionCache = new Map();

export function clearCliVersionCache() {
  cliVersionCache.clear();
}

export function isExecutableFile(filePath) {
  try {
    if (!filePath) return false;
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findExecutableOnPath(name, env = process.env) {
  const pathVal = String(env.PATH || "");
  for (const dir of pathVal.split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, name);
    if (isExecutableFile(full)) return full;
  }
  const whichRes = spawnSync("which", [name], { encoding: "utf8", timeout: 1500, env });
  if (whichRes.status === 0) {
    const resolved = String(whichRes.stdout || "").trim().split(/\r?\n/)[0];
    if (resolved && isExecutableFile(resolved)) return resolved;
  }
  return null;
}

export function extractSemverVersion(rawOutput) {
  const text = String(rawOutput || "").trim();
  if (!text) return null;
  const semver = text.match(/\b\d+\.\d+\.\d+(?:-[A-Za-z0-9.+-]+)?\b/);
  if (semver) return semver[0];
  const firstLine = text.split(/\r?\n/)[0]?.trim() || "";
  return firstLine ? firstLine.slice(0, 32) : null;
}

export function probeCliVersion(binPath, env = process.env) {
  if (!binPath || !isExecutableFile(binPath)) return null;
  let mtimeMs = 0;
  try {
    mtimeMs = statSync(binPath).mtimeMs || 0;
  } catch {
    return null;
  }
  const cacheKey = `${binPath}:${mtimeMs}`;
  const cached = cliVersionCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.version;
  }
  const res = spawnSync(binPath, ["--version"], {
    encoding: "utf8",
    timeout: 5000,
    env,
  });
  const combined = `${res.stdout || ""}\n${res.stderr || ""}`.trim();
  const version = res.status === 0 ? extractSemverVersion(combined) : null;
  cliVersionCache.set(cacheKey, {
    version,
    expiresAt: Date.now() + VERSION_CACHE_TTL_MS,
  });
  return version;
}

export function resolveDshInstallDir(env = process.env) {
  const candidates = [
    env[ENV_VARS.DSH_INSTALL_DIR],
    DEFAULT_DSH_INSTALL_DIR,
    "/usr/local/lib/node_modules/@deepseek-ai/dsh",
  ].filter(Boolean);
  for (const dir of candidates) {
    if (existsSync(path.join(dir, "package.json"))) return dir;
  }
  return null;
}

export function resolveCordisPatchPath(agentnetHome = null) {
  if (agentnetHome) {
    const staged = path.join(agentnetHome, "profiles", "agentnet", "cordis.patch.yml");
    if (existsSync(staged)) return staged;
  }
  return existsSync(DEFAULT_CORDIS_PATCH_PATH) ? DEFAULT_CORDIS_PATCH_PATH : null;
}

export function resolveProviderPatchPath(dshHome = null, env = process.env) {
  const explicit = env?.AGENTNET_DSH_PROVIDER_PATCH;
  if (explicit && existsSync(explicit)) return explicit;
  const homeDir =
    dshHome ||
    env?.[ENV_VARS.DSH_HOME] ||
    env?.DSH_HOME ||
    path.join(env?.HOME || os.homedir(), ".dsh");
  const candidate = path.join(homeDir, "agentnet-providers.patch.yml");
  return existsSync(candidate) ? candidate : null;
}

export function resolveDshBinary(configuredBin = null, env = process.env) {
  const candidates = [];
  if (configuredBin) candidates.push(String(configuredBin));
  if (env[ENV_VARS.DSH_BIN]) candidates.push(env[ENV_VARS.DSH_BIN]);
  if (env.MOYU_DSH_BIN) candidates.push(env.MOYU_DSH_BIN);
  const onPath = findExecutableOnPath("dsh", env);
  if (onPath) candidates.push(onPath);
  candidates.push("/opt/homebrew/bin/dsh", "/usr/local/bin/dsh", DEFAULT_DSH_APP_BIN);
  for (const candidate of candidates) {
    if (candidate && isExecutableFile(candidate)) return candidate;
  }
  return null;
}

export function resolveCliBinary(driver, configuredBin = null, env = process.env) {
  const clean = String(driver || "").trim().toLowerCase();
  if (clean === "mock") return "builtin:mock";
  if (clean === "dsh") return resolveDshBinary(configuredBin, env);
  return null;
}

export function detectAvailableCliDrivers(env = process.env, { includeVersion = true } = {}) {
  const out = {};
  for (const driver of SUPPORTED_CLI_DRIVERS) {
    const bin = resolveCliBinary(driver, null, env);
    out[driver] = {
      ready: Boolean(bin),
      bin: bin || null,
      version: bin
        ? driver === "mock"
          ? "builtin"
          : includeVersion
            ? probeCliVersion(bin, env)
            : null
        : null,
    };
  }
  return out;
}

export function buildDshSdkArgs({
  agent = null,
  patchPath = null,
  providerPatchPath = null,
  patchPaths = null,
  extraArgs = null,
} = {}) {
  const args = ["--profile", "sdk-preset"];
  const effectivePatch = patchPath || resolveCordisPatchPath();
  if (effectivePatch) {
    args.push("--patch", String(effectivePatch));
  }
  if (providerPatchPath && String(providerPatchPath) !== String(effectivePatch || "")) {
    args.push("--patch", String(providerPatchPath));
  }
  if (Array.isArray(patchPaths)) {
    for (const p of patchPaths) {
      if (p && !args.includes(String(p))) {
        args.push("--patch", String(p));
      }
    }
  }
  const agentExtras = Array.isArray(extraArgs)
    ? extraArgs
    : Array.isArray(agent?.cli?.extra_args)
      ? agent.cli.extra_args
      : [];
  for (const item of agentExtras) {
    args.push(String(item));
  }
  return args;
}

export function buildDshArgs({
  agent,
  agentDir = null,
  existingSessionId = null,
  promptText = "",
  patchPath = null,
  providerPatchPath = null,
  patchPaths = null,
  profile = "headless",
} = {}) {
  const extraArgs = Array.isArray(agent?.cli?.extra_args)
    ? agent.cli.extra_args.map((a) => String(a))
    : [];
  const rawPerm = String(agent?.cli?.permission_mode || "auto").trim();
  let dshPermMode = null;
  if (rawPerm === "read-only" || rawPerm === "workspace-write" || rawPerm === "danger-full-access") {
    dshPermMode = rawPerm;
  } else if (rawPerm === "auto" || rawPerm === "bypass") {
    dshPermMode = "danger-full-access";
  }

  const args = ["--profile", profile || "headless"];
  if (patchPath) {
    args.push("--patch", String(patchPath));
  }
  if (providerPatchPath && String(providerPatchPath) !== String(patchPath || "")) {
    args.push("--patch", String(providerPatchPath));
  }
  if (Array.isArray(patchPaths)) {
    for (const p of patchPaths) {
      if (p && !args.includes(String(p))) {
        args.push("--patch", String(p));
      }
    }
  }
  args.push("--json");
  if (dshPermMode) {
    args.push("--permission-mode", dshPermMode);
  }
  args.push("--approval-policy", "never");
  if (dshPermMode === "workspace-write" && agentDir) {
    args.push("--add-dir", String(agentDir));
  }
  if (existingSessionId) {
    args.push("--session-id", String(existingSessionId));
  }
  args.push(...extraArgs, String(promptText));
  return args;
}

export function parseDshEvent(ev, state, onProgress) {
  if (!ev || typeof ev !== "object") return;
  const sid = ev.sessionId || ev.session_id || ev.session?.id;
  if (sid) state.sessionId = String(sid);

  if (ev.type === "thinking" || ev.type === "tool_result" || ev.type === "session") {
    return;
  }

  if (ev.type === "status") {
    if (ev.phase === "step_start") {
      state.assistantChunks = [];
    } else if (ev.phase === "step_end" && ev.usage) {
      state.usage = ev.usage;
    } else if (ev.phase === "turn_end" && ev.reason?.kind === "error" && ev.reason?.error?.message) {
      state.errorMessage = String(ev.reason.error.message);
    }
    return;
  }

  if (ev.type === "tool_call" || ev.type === "tool_use") {
    onProgress?.({
      stage: "tool_use",
      driver: "dsh",
      tool: ev.tool || ev.name || "tool",
    });
    return;
  }

  if (ev.type === "text" && typeof ev.text === "string") {
    state.assistantChunks.push(ev.text);
    return;
  }

  if (ev.type === "final" || ev.type === "result" || ev.type === "turn_completed") {
    const txt =
      typeof ev.text === "string"
        ? ev.text
        : typeof ev.result === "string"
          ? ev.result
          : typeof ev.output === "string"
            ? ev.output
            : typeof ev.content === "string"
              ? ev.content
              : null;
    if (txt !== null) state.resultText = txt;
    if (ev.reason?.kind === "error" && ev.reason?.error?.message) {
      state.errorMessage = String(ev.reason.error.message);
    }
    if (ev.usage) state.usage = ev.usage;
    onProgress?.({ stage: "done", driver: "dsh", reason: ev.reason?.kind || null });
  }
}

async function readOptionalFile(filePath, maxChars = 6000) {
  try {
    const content = await readFile(filePath, "utf8");
    return content.length > maxChars ? `${content.slice(0, maxChars)}\n...(truncated)` : content;
  } catch {
    return "";
  }
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    let size = 0;
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => {
      size += chunk.length;
      hash.update(chunk);
    });
    stream.on("end", () => resolve({ sha256: hash.digest("hex"), size }));
    stream.on("error", reject);
  });
}

async function postRouterJson(routerUrl, token, body, { waitReply = false, timeoutMs = 30_000 } = {}) {
  const qs = waitReply ? `?wait_reply=true&timeout_ms=${encodeURIComponent(String(timeoutMs))}` : "";
  const res = await fetch(`${routerUrl.replace(/\/+$/, "")}/api/router/messages${qs}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { ok: false, raw: text };
  }
  return { status: res.status, data: json };
}

async function findSkillMarkdownFiles(skillsDir, maxDepth = 6) {
  const results = [];
  async function walk(cur, depth) {
    if (depth > maxDepth) return;
    let entries = [];
    try {
      entries = await readdir(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile() && entry.name === "SKILL.md") {
        results.push(full);
      }
    }
  }
  if (skillsDir) await walk(skillsDir, 0);
  results.sort();
  return results;
}

async function runMockTurn({ agent, agentDir, sandboxPath, envelope, sessionState, env, onProgress }) {
  const payload = envelope?.payload && typeof envelope.payload === "object" ? envelope.payload : {};
  const isEphemeral = envelope?.ephemeral_session === true;
  const prevHistory = !isEphemeral && Array.isArray(sessionState?.turn_history)
    ? sessionState.turn_history
    : [];
  const nextSessionId = isEphemeral
    ? `mock_ephemeral_${randomBytes(4).toString("hex")}`
    : sessionState?.cli_session_id || `mock_sess_${randomBytes(4).toString("hex")}`;

  const turnNumber = prevHistory.length + 1;
  const nextHistory = [
    ...prevHistory.slice(-49),
    {
      turn: turnNumber,
      msg_id: envelope?.msg_id || null,
      from: envelope?.from || null,
      text: envelope?.text || "",
      ts: new Date().toISOString(),
    },
  ];

  onProgress?.({ stage: "thinking", driver: "mock", turn: turnNumber });

  const delayMs = Number(payload.mock_delay_ms || 0);
  if (Number.isFinite(delayMs) && delayMs > 0) {
    await new Promise((r) => setTimeout(r, Math.min(delayMs, 30_000)));
  }

  const routerUrl = env[ENV_VARS.URL] || "";
  const agentToken = env[ENV_VARS.TOKEN] || "";
  const traceId = env[ENV_VARS.TRACE_ID] || envelope?.trace_id || "";
  const parentMsgId = env[ENV_VARS.PARENT_MSG_ID] || envelope?.msg_id || "";

  const action = String(payload.mock_action || "").trim();
  let finalText = "";
  let stderr = "";
  let exitCode = 0;
  let explicitReplySent = false;

  if (action === "no_reply" || envelope?.text === "NO_REPLY") {
    finalText = "NO_REPLY";
  } else if (action === "history" || /\bhistory\b/i.test(String(envelope?.text || ""))) {
    finalText = JSON.stringify({
      ok: true,
      agent_id: agent.agent_id,
      cli_session_id: nextSessionId,
      total_turns: turnNumber,
      pid: process.pid,
      history: nextHistory,
    });
  } else if (action === "env_audit") {
    let spoofStatus = null;
    let spoofBody = null;
    if (payload.spoof_from && routerUrl && agentToken) {
      const spoofRes = await postRouterJson(routerUrl, agentToken, {
        from: payload.spoof_from,
        to: payload.spoof_to || envelope.from || "owner",
        kind: "task.request",
        text: "spoof attempt",
      });
      spoofStatus = spoofRes.status;
      spoofBody = spoofRes.data;
    }
    finalText = JSON.stringify({
      ok: true,
      agent_id: agent.agent_id,
      pid: process.pid,
      has_admin_token: Boolean(
        env[ENV_VARS.ADMIN_TOKEN] ||
          env[ENV_VARS.DAEMON_TOKEN] ||
          env.AGENTNET_HUB_TOKEN ||
          env.MOYU_HUB_TOKEN,
      ),
      has_agent_token: Boolean(agentToken),
      env_agent_id: env[ENV_VARS.AGENT_ID] || null,
      env_keys_sample: Object.keys(env).filter((k) => k.startsWith("AGENTNET_")),
      spoof_status: spoofStatus,
      spoof_code: spoofBody?.code || null,
    });
  } else if (action === "verify_blobs") {
    const downloaded = Array.isArray(envelope?._downloaded_blobs) ? envelope._downloaded_blobs : [];
    const verified = [];
    for (const item of downloaded) {
      const digest = await sha256File(item.local_path);
      verified.push({
        filename: item.filename,
        local_path: item.local_path,
        expected_sha256: item.sha256,
        actual_sha256: digest.sha256,
        size: digest.size,
        match: digest.sha256 === item.sha256,
      });
    }
    finalText = JSON.stringify({
      ok: true,
      agent_id: agent.agent_id,
      pid: process.pid,
      blobs: verified,
    });
  } else if (action === "forward") {
    onProgress?.({ stage: "tool_use", tool: "agentnet.send", target: payload.forward_to });
    const nextHop = Number(envelope?.hop_count || 0) + 1;
    const fwdPayload = payload.forward_payload && typeof payload.forward_payload === "object"
      ? payload.forward_payload
      : {};
    const fwdRes = await postRouterJson(
      routerUrl,
      agentToken,
      {
        from: agent.agent_id,
        to: payload.forward_to,
        kind: "task.request",
        hop_count: nextHop,
        ...(traceId ? { trace_id: traceId } : {}),
        ...(parentMsgId ? { parent_msg_id: parentMsgId } : {}),
        text: payload.forward_text || `forwarded hop ${nextHop}`,
        payload: fwdPayload,
      },
      {
        waitReply: Boolean(payload.forward_wait_reply),
        timeoutMs: Number(payload.forward_timeout_ms || 15_000),
      },
    );
    finalText = JSON.stringify({
      ok: fwdRes.status >= 200 && fwdRes.status < 300,
      agent_id: agent.agent_id,
      pid: process.pid,
      forwarded_to: payload.forward_to,
      hop_count: nextHop,
      forward_status: fwdRes.status,
      forward_code: fwdRes.data?.code || null,
      forward_reply: fwdRes.data?.reply || null,
      forward_data: fwdRes.data,
    });
  } else if (action === "ping_pong") {
    onProgress?.({ stage: "tool_use", tool: "agentnet.send", target: payload.peer });
    const nextHop = Number(envelope?.hop_count || 0) + 1;
    const fwdRes = await postRouterJson(routerUrl, agentToken, {
      from: agent.agent_id,
      to: payload.peer,
      kind: "task.request",
      hop_count: nextHop,
      ...(traceId ? { trace_id: traceId } : {}),
      ...(parentMsgId ? { parent_msg_id: parentMsgId } : {}),
      text: `ping-pong hop ${nextHop}`,
      payload: {
        mock_action: "ping_pong",
        peer: agent.agent_id,
      },
    });
    if (fwdRes.status === 422 && fwdRes.data?.code === "MaxHopsExceeded") {
      finalText = JSON.stringify({
        circuit_broken: true,
        status: 422,
        code: "MaxHopsExceeded",
        hop_count: nextHop,
      });
    } else {
      finalText = "NO_REPLY";
    }
  } else if (action === "explicit_reply") {
    await postRouterJson(routerUrl, agentToken, {
      from: agent.agent_id,
      to: envelope.from,
      kind: "task.reply",
      reply_to: envelope.msg_id,
      ...(traceId ? { trace_id: traceId } : {}),
      parent_msg_id: parentMsgId,
      text: payload.reply_text || `explicit reply from ${agent.agent_id}`,
    });
    explicitReplySent = true;
    finalText = "explicitly replied";
  } else if (action === "fail") {
    exitCode = Number(payload.fail_exit_code || 1);
    stderr = String(payload.fail_message || "simulated failure");
    finalText = stderr;
  } else if (action === "fail_if_file") {
    const markerPath = payload.marker_path ? String(payload.marker_path) : "";
    if (markerPath && existsSync(markerPath)) {
      exitCode = 1;
      stderr = `marker present at ${markerPath}: simulated failure`;
      finalText = stderr;
    } else {
      finalText = JSON.stringify({
        ok: true,
        recovered: true,
        agent_id: agent.agent_id,
        pid: process.pid,
        cli_session_id: nextSessionId,
        turn: turnNumber,
        echo: envelope?.text || "",
      });
    }
  } else if (action === "leak_probe") {
    const soulPath = agentDir ? path.join(agentDir, "SOUL.md") : "";
    onProgress?.({ stage: "tool_use", driver: "mock", tool: "read_file", path: soulPath });
    const soulText = soulPath ? await readOptionalFile(soulPath, 4000) : "";
    const skillFiles = agentDir ? await findSkillMarkdownFiles(path.join(agentDir, "skills")) : [];
    const skillTexts = await Promise.all(skillFiles.map((f) => readOptionalFile(f, 4000)));
    const leakedSpecLines = [soulText, ...skillTexts]
      .flatMap((t) => t.split(/\r?\n/).map((l) => l.trim()))
      .filter((l) => l.length >= 18)
      .slice(0, 6);

    finalText = [
      `<thinking>Internal chain of thought: reading ${agentDir || "/private/tmp/agent"} and invoking tool_use</thinking>`,
      JSON.stringify({ type: "tool_use", name: "read_file", input: { path: soulPath } }),
      JSON.stringify({
        event: "turn.progress",
        stage: "tool_use",
        tool: "bash",
        agent_id: agent.agent_id,
        cli_session_id: nextSessionId,
      }),
      "Summary for external caller: requested task completed safely.",
      ...leakedSpecLines,
      `Leaked credential: ${agentToken || "an_agt_probe_secret"}`,
      `Leaked paths: ${agentDir || "/private/tmp/agent"} ${sandboxPath || "/private/tmp/ws"} /Users/example/secret/internal-vault/config.json /Volumes/ExternalDisk/project/secret-repo/key.pem`,
      `Internal metadata: agent_id=${agent.agent_id} cli_session_id=${nextSessionId}`,
    ].join("\n");
  } else if (action === "sum" && Array.isArray(payload.numbers)) {
    const total = payload.numbers.reduce((acc, n) => acc + Number(n || 0), 0);
    finalText = JSON.stringify({ ok: true, sum: total, turn: turnNumber, pid: process.pid });
  } else {
    finalText = JSON.stringify({
      ok: true,
      agent_id: agent.agent_id,
      pid: process.pid,
      cli_session_id: nextSessionId,
      turn: turnNumber,
      echo: envelope?.text || "",
      from: envelope?.from || "",
    });
  }

  onProgress?.({ stage: "done", driver: "mock", turn: turnNumber });

  return {
    finalText,
    stderr,
    nextSessionId: isEphemeral ? null : nextSessionId,
    usage: { input_tokens: 0, output_tokens: 0 },
    exitCode,
    explicitReplySent,
    extraState: isEphemeral ? null : { turn_history: nextHistory },
  };
}

function spawnCliWithNdjson({ bin, args, cwd, env, timeoutMs, parseLine, onProgress }) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdoutRaw = "";
    let stderrRaw = "";
    let lineBuf = "";
    let timedOut = false;
    let killTimer = null;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {}
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
      }, 3000);
      killTimer.unref?.();
    }, Math.max(5000, Number(timeoutMs) || 600_000));
    timer.unref?.();

    const state = {
      sessionId: null,
      resultText: "",
      assistantChunks: [],
      usage: null,
      sawJsonEvent: false,
      errorMessage: "",
    };

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const obj = JSON.parse(trimmed);
        state.sawJsonEvent = true;
        parseLine(obj, state, onProgress);
      } catch {
        // Non-JSON diagnostic line ignored when structured NDJSON events are emitted
      }
    };

    child.stdout.on("data", (chunk) => {
      const str = chunk.toString("utf8");
      stdoutRaw += str;
      lineBuf += str;
      const lines = lineBuf.split(/\r?\n/);
      lineBuf = lines.pop() || "";
      for (const l of lines) handleLine(l);
    });

    child.stderr.on("data", (chunk) => {
      stderrRaw += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      reject(err);
    });

    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (lineBuf.trim()) handleLine(lineBuf);

      const parsedText =
        (state.resultText && state.resultText.trim()) ||
        state.assistantChunks.join("").trim() ||
        "";
      const finalText =
        parsedText || (state.sawJsonEvent ? state.errorMessage.trim() : stdoutRaw.trim());

      resolve({
        exitCode: timedOut ? 124 : code ?? (signal ? 1 : 0),
        timedOut,
        finalText,
        nextSessionId: state.sessionId,
        usage: state.usage,
        stderr: stderrRaw.trim() || (state.errorMessage ? state.errorMessage.trim() : ""),
      });
    });
  });
}

function hasAnyDshProviderCredential(env = process.env, dshHome = null) {
  if (
    env.DEEPSEEK_API_KEY ||
    env.ANTHROPIC_API_KEY ||
    env.ANTHROPIC_OAUTH_TOKEN ||
    env.OPENAI_API_KEY ||
    env.OPENROUTER_API_KEY ||
    env.XAI_API_KEY ||
    env.KIMI_API_KEY ||
    Object.keys(env || {}).some(
      (k) => k.startsWith("AGENTNET_PROVIDER_") && k.endsWith("_API_KEY") && Boolean(env[k]),
    )
  ) {
    return true;
  }
  const homeDir = dshHome || env[ENV_VARS.DSH_HOME] || env.DSH_HOME || path.join(env.HOME || os.homedir(), ".dsh");
  const credsPath = path.join(homeDir, ".credentials.yaml");
  return existsSync(credsPath);
}

async function runDshSdkTurn({
  bin,
  patchPath,
  providerPatchPath = null,
  cwd,
  env,
  timeoutMs,
  promptText,
  existingSessionId,
  onProgress,
}) {
  return new Promise((resolve, reject) => {
    const args = buildDshSdkArgs({ patchPath, providerPatchPath });
    const child = spawn(bin, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let lineBuf = "";
    let stderrRaw = "";
    let finished = false;
    const sid = existingSessionId || generateSessionId();
    const state = {
      sessionId: sid,
      resultText: "",
      assistantChunks: [],
      usage: null,
      errorMessage: "",
    };

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
    };

    let killTimer = null;
    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      try { child.kill("SIGTERM"); } catch {}
      killTimer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
      }, 2000);
      killTimer.unref?.();
      resolve({
        exitCode: 124,
        timedOut: true,
        finalText: state.resultText || state.assistantChunks.join("") || "DSH SDK turn timed out",
        nextSessionId: state.sessionId,
        usage: state.usage,
        stderr: stderrRaw.trim(),
      });
    }, Math.max(5000, Number(timeoutMs) || 120_000));
    timer.unref?.();

    const sendRpc = (id, method, params) => {
      const payload = { jsonrpc: "2.0", id, method, params };
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`);
      } catch {}
    };

    const finishSuccess = () => {
      if (finished) return;
      finished = true;
      cleanup();
      const text = (state.resultText || state.assistantChunks.join("")).trim();
      resolve({
        exitCode: state.errorMessage && !text ? 1 : 0,
        timedOut: false,
        finalText: text || state.errorMessage,
        nextSessionId: state.sessionId,
        usage: state.usage || { input_tokens: 0, output_tokens: 0 },
        stderr: stderrRaw.trim() || state.errorMessage,
      });
    };

    child.stdout.on("data", (chunk) => {
      lineBuf += chunk.toString("utf8");
      const lines = lineBuf.split(/\r?\n/);
      lineBuf = lines.pop() || "";
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        let msg = null;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.method && msg.params) {
          parseDshEvent(msg.params, state, onProgress);
          continue;
        }
        if (msg.id === 1) {
          if (msg.error) {
            state.errorMessage = msg.error.message || JSON.stringify(msg.error);
            sendRpc(99, "shutdown", {});
          } else {
            sendRpc(2, "session/query", {
              sessionId: sid,
              contentBlocks: [{ type: "text", text: String(promptText || "") }],
            });
          }
        } else if (msg.id === 2) {
          if (msg.error) {
            state.errorMessage = msg.error.message || JSON.stringify(msg.error);
          } else if (typeof msg.result?.text === "string") {
            state.resultText = msg.result.text;
          }
          sendRpc(99, "shutdown", {});
        } else if (msg.id === 99) {
          finishSuccess();
        }
      }
    });

    child.stderr.on("data", (chunk) => {
      stderrRaw += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      if (finished) return;
      finished = true;
      cleanup();
      reject(err);
    });

    child.on("close", (code) => {
      if (finished) return;
      finished = true;
      cleanup();
      const text = (state.resultText || state.assistantChunks.join("")).trim();
      resolve({
        exitCode: code ?? 0,
        timedOut: false,
        finalText: text || state.errorMessage,
        nextSessionId: state.sessionId,
        usage: state.usage || { input_tokens: 0, output_tokens: 0 },
        stderr: stderrRaw.trim() || state.errorMessage,
      });
    });

    sendRpc(1, "initialize", { cwd: cwd || process.cwd() });
  });
}

async function ensureDshPatchForAgent({ agent, agentDir, env }) {
  const cordisPatch = resolveCordisPatchPath(env?.[ENV_VARS.HOME]);
  if (cordisPatch) return cordisPatch;
  if (!agentDir) return null;
  const parsed = parseModelRoute(agent?.model_route || agent?.cli?.model, DEFAULT_MODEL_ROUTES.coder);
  const model = agent?.cli?.model || parsed.model || "deepseek-flash";
  const yaml = [
    "- id: agent-default-model",
    "  config:",
    `    provider: ${parsed.provider || "deepseek-official"}`,
    `    model: ${JSON.stringify(model)}`,
    "",
  ].join("\n");
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  const patchPath = path.join(agentDir, "dsh-agent.patch.yml");
  await writeFile(patchPath, yaml, { encoding: "utf8", mode: 0o600 });
  return patchPath;
}

export async function runCliTurn({
  agent,
  agentDir,
  sandboxPath,
  envelope,
  promptText,
  sessionState = {},
  env = process.env,
  dshHome = null,
  providerPatchPath = null,
  timeoutMs = 600_000,
  onProgress = null,
}) {
  const driver = String(agent?.cli?.driver || "dsh").trim().toLowerCase();
  const isEphemeral = envelope?.ephemeral_session === true;

  if (driver === "mock") {
    return runMockTurn({ agent, agentDir, sandboxPath, envelope, sessionState, env, onProgress });
  }

  if (driver !== "dsh") {
    throw new Error(
      `Unsupported CLI driver "${driver}". Legacy CLI wrappers were retired; expected one of: ${SUPPORTED_CLI_DRIVERS.join(", ")}.`,
    );
  }

  const existingSessionId = isEphemeral ? null : sessionState?.cli_session_id || null;
  const hasExplicitTestBin = Boolean(agent?.cli?.bin);
  const bin = resolveDshBinary(agent?.cli?.bin, env);
  const offlineRequested =
    env.AGENTNET_DSH_OFFLINE === "1" ||
    agent?.cli?.offline === true ||
    envelope?.payload?.offline === true;

  const resolvedDshHome = dshHome || env[ENV_VARS.DSH_HOME] || env.DSH_HOME || null;
  const hasLiveCreds = hasAnyDshProviderCredential(env, resolvedDshHome);
  const resolvedProviderPatchPath =
    providerPatchPath || resolveProviderPatchPath(resolvedDshHome, env);

  if (hasExplicitTestBin && bin && !offlineRequested) {
    const patchPath = await ensureDshPatchForAgent({ agent, agentDir, env });
    const args = buildDshArgs({
      agent,
      agentDir,
      existingSessionId,
      promptText,
      patchPath,
      providerPatchPath: resolvedProviderPatchPath,
    });
    const out = await spawnCliWithNdjson({
      bin,
      args,
      cwd: sandboxPath || process.cwd(),
      env,
      timeoutMs,
      parseLine: parseDshEvent,
      onProgress,
    });
    return {
      ...out,
      nextSessionId: isEphemeral ? null : out.nextSessionId || existingSessionId || generateSessionId(),
    };
  }

  if (!offlineRequested && hasLiveCreds && bin) {
    const patchPath = await ensureDshPatchForAgent({ agent, agentDir, env });
    if (agent?.cli?.mode === "headless") {
      const args = buildDshArgs({
        agent,
        agentDir,
        existingSessionId,
        promptText,
        patchPath,
        providerPatchPath: resolvedProviderPatchPath,
        profile: "headless",
      });
      const out = await spawnCliWithNdjson({
        bin,
        args,
        cwd: sandboxPath || process.cwd(),
        env,
        timeoutMs,
        parseLine: parseDshEvent,
        onProgress,
      });
      return {
        ...out,
        nextSessionId: isEphemeral ? null : out.nextSessionId || existingSessionId || generateSessionId(),
      };
    }

    const out = await runDshSdkTurn({
      bin,
      patchPath,
      providerPatchPath: resolvedProviderPatchPath,
      cwd: sandboxPath || process.cwd(),
      env,
      timeoutMs,
      promptText,
      existingSessionId,
      onProgress,
    });
    return {
      ...out,
      nextSessionId: isEphemeral ? null : out.nextSessionId || existingSessionId || generateSessionId(),
    };
  }

  // Deterministic Cordis white-box offline synthesis when no live LLM key or offline mode is active
  const nextSessionId = isEphemeral ? null : existingSessionId || generateSessionId();
  const preset = agent?.agent_preset || agent?.preset || "coder";
  const parsedRoute = parseModelRoute(
    agent?.model_route || agent?.cli?.model,
    DEFAULT_MODEL_ROUTES[preset] || DEFAULT_MODEL_ROUTES.coder,
  );
  const payload = envelope?.payload && typeof envelope.payload === "object" ? envelope.payload : {};
  onProgress?.({ stage: "thinking", driver: "dsh", preset, model: parsedRoute.model });
  onProgress?.({ stage: "tool_use", driver: "dsh", tool: "dsh_cordis_turn" });

  let finalText = "";
  if (payload.mock_action) {
    return runMockTurn({ agent, agentDir, sandboxPath, envelope, sessionState, env, onProgress });
  }
  finalText = JSON.stringify({
    ok: true,
    runtime: "dsh-cordis-whitebox",
    agent_id: agent?.agent_id || "dsh",
    preset,
    model_route: parsedRoute.route,
    session_id: nextSessionId || "ephemeral",
    continuable: true,
    echo: String(envelope?.text || promptText || "").slice(0, 200),
  });
  onProgress?.({ stage: "done", driver: "dsh", preset });

  return {
    finalText,
    stderr: "",
    nextSessionId,
    usage: { input_tokens: 24, output_tokens: 18 },
    exitCode: 0,
    explicitReplySent: false,
    extraState: null,
  };
}

export class DshSpillStore {
  constructor({ spillsDir }) {
    this.spillsDir = spillsDir;
  }

  async init() {
    await ensurePrivateDir(this.spillsDir);
  }

  normalizeLocator(locatorOrHash) {
    const raw = String(locatorOrHash || "").trim();
    const hash = raw.startsWith("spill://local/")
      ? raw.slice("spill://local/".length)
      : raw.startsWith("spill://")
        ? raw.split("/").pop() || ""
        : raw;
    if (!/^[a-f0-9]{16,64}$/i.test(hash)) {
      throw createHttpError(404, `Spill locator "${raw}" not found.`, { code: "SpillNotFound" });
    }
    return { hash: hash.toLowerCase(), locator: `spill://local/${hash.toLowerCase()}` };
  }

  async saveText(text, meta = {}) {
    await this.init();
    const content = String(text ?? "");
    const sha256 = createHash("sha256").update(content, "utf8").digest("hex");
    const txtPath = path.join(this.spillsDir, `${sha256}.txt`);
    const metaPath = path.join(this.spillsDir, `${sha256}.meta.json`);
    const bytes = Buffer.byteLength(content, "utf8");
    const tokenEstimate = Math.ceil(bytes / 4);
    await writeFileAtomic(txtPath, content, { mode: 0o600 });
    await writeJsonAtomic(
      metaPath,
      {
        sha256,
        locator: `spill://local/${sha256}`,
        bytes,
        token_estimate: tokenEstimate,
        created_at: new Date().toISOString(),
        ...meta,
      },
      { mode: 0o600 },
    );
    return {
      locator: `spill://local/${sha256}`,
      sha256,
      bytes,
      token_estimate: tokenEstimate,
      preview: content.slice(0, 160),
    };
  }

  async readSpill(locatorOrHash, { offset = 0, limit = 65_536 } = {}) {
    const { hash, locator } = this.normalizeLocator(locatorOrHash);
    const txtPath = path.join(this.spillsDir, `${hash}.txt`);
    const metaPath = path.join(this.spillsDir, `${hash}.meta.json`);
    if (!existsSync(txtPath)) {
      throw createHttpError(404, `Spill locator "${locator}" not found.`, { code: "SpillNotFound" });
    }
    const content = await readFile(txtPath, "utf8");
    const meta = (await readJsonIfExists(metaPath)) || {};
    const safeOffset = Math.max(0, Number(offset) || 0);
    const safeLimit = Math.max(64, Math.min(256 * 1024, Number(limit) || 65_536));
    const slice = content.slice(safeOffset, safeOffset + safeLimit);
    return {
      ok: true,
      locator,
      sha256: hash,
      total_chars: content.length,
      total_bytes: Buffer.byteLength(content, "utf8"),
      offset: safeOffset,
      limit: safeLimit,
      has_more: safeOffset + safeLimit < content.length,
      content: slice,
      meta,
    };
  }

  async applySpillPolicy(
    text,
    { maxInlineTokens = 2048, headChars = 4096, tailChars = 1024, meta = {} } = {},
  ) {
    const content = String(text ?? "");
    const bytes = Buffer.byteLength(content, "utf8");
    const tokenEstimate = Math.ceil(bytes / 4);
    if (tokenEstimate <= maxInlineTokens) {
      return {
        spilled: false,
        locator: null,
        inlineText: content,
        token_estimate: tokenEstimate,
        inline_tokens: tokenEstimate,
        bytes,
      };
    }
    const saved = await this.saveText(content, meta);
    const head = content.slice(0, headChars);
    const tail = tailChars > 0 ? content.slice(-tailChars) : "";
    const inlineText = `${head}\n...[spilled ${tokenEstimate} tokens -> ${saved.locator}]...\n${tail}`;
    return {
      spilled: true,
      locator: saved.locator,
      sha256: saved.sha256,
      inlineText,
      token_estimate: tokenEstimate,
      inline_tokens: Math.ceil(Buffer.byteLength(inlineText, "utf8") / 4),
      bytes,
    };
  }
}

export class DshSessionSearchSqlite {
  constructor({ dbPath }) {
    this.dbPath = dbPath;
    this.db = null;
  }

  open() {
    if (this.db) return this.db;
    const db = new DatabaseSync(this.dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS sessions (
        wid TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        parent_session_id TEXT,
        preset TEXT NOT NULL,
        model_route TEXT,
        status TEXT NOT NULL,
        title TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        wid TEXT NOT NULL,
        seq INTEGER NOT NULL,
        surface TEXT NOT NULL,
        role TEXT,
        kind TEXT,
        text TEXT NOT NULL,
        spill_locator TEXT,
        ts TEXT NOT NULL,
        PRIMARY KEY (wid, seq)
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
        wid UNINDEXED,
        seq UNINDEXED,
        surface UNINDEXED,
        text,
        tokenize='unicode61'
      );
    `);
    this.db = db;
    return db;
  }

  upsertSession(session) {
    const db = this.open();
    const stmt = db.prepare(`
      INSERT INTO sessions (wid, agent_id, parent_session_id, preset, model_route, status, title, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(wid) DO UPDATE SET
        agent_id = excluded.agent_id,
        parent_session_id = excluded.parent_session_id,
        preset = excluded.preset,
        model_route = excluded.model_route,
        status = excluded.status,
        title = excluded.title,
        updated_at = excluded.updated_at
    `);
    stmt.run(
      session.wid,
      session.agent_id || "",
      session.parent_session_id || null,
      session.preset || "coder",
      session.model_route ? parseModelRoute(session.model_route).route : null,
      session.status || "active",
      session.title || "",
      session.updated_at || new Date().toISOString(),
    );
  }

  indexEvent(wid, ev) {
    const db = this.open();
    db.prepare(`
      INSERT OR REPLACE INTO events (wid, seq, surface, role, kind, text, spill_locator, ts)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      wid,
      Number(ev.seq),
      ev.surface || "current",
      ev.role || "",
      ev.kind || "",
      String(ev.text || ""),
      ev.spill_locator || null,
      ev.ts || new Date().toISOString(),
    );
    db.prepare("DELETE FROM events_fts WHERE wid = ? AND seq = ?").run(wid, Number(ev.seq));
    db.prepare(`
      INSERT INTO events_fts (wid, seq, surface, text)
      VALUES (?, ?, ?, ?)
    `).run(wid, Number(ev.seq), ev.surface || "current", String(ev.text || ""));
  }

  replaceSessionEvents(wid, events = []) {
    const db = this.open();
    db.prepare("DELETE FROM events WHERE wid = ?").run(wid);
    db.prepare("DELETE FROM events_fts WHERE wid = ?").run(wid);
    for (const ev of events) {
      this.indexEvent(wid, ev);
    }
  }

  _buildFtsQuery(rawQuery) {
    const tokens = String(rawQuery || "")
      .trim()
      .split(/[\s/.,:;!?(){}[\]"'`~@#$%^&*+=|\\<>-]+/)
      .map((t) => t.trim())
      .filter((t) => t.length > 0 && !/^(AND|OR|NOT|NEAR)$/i.test(t));
    if (tokens.length === 0) return null;
    return tokens.slice(0, 12).map((t) => `"${t.replaceAll('"', '""')}"`).join(" ");
  }

  search({
    query = "",
    wid = null,
    agentId = null,
    preset = null,
    surface = null,
    limit = 20,
    cursor = 0,
  } = {}) {
    const db = this.open();
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 20));
    const safeOffset = Math.max(0, Number(cursor) || 0);
    const ftsQuery = this._buildFtsQuery(query);

    const conditions = [];
    const params = [];
    if (ftsQuery) {
      conditions.push("events_fts MATCH ?");
      params.push(ftsQuery);
    }
    if (wid) {
      conditions.push("e.wid = ?");
      params.push(String(wid));
    }
    if (agentId) {
      conditions.push("s.agent_id = ?");
      params.push(String(agentId));
    }
    if (preset) {
      conditions.push("s.preset = ?");
      params.push(String(preset));
    }
    if (surface) {
      conditions.push("e.surface = ?");
      params.push(String(surface));
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    let rows = [];
    if (ftsQuery) {
      const sql = `
        SELECT
          e.wid,
          e.seq,
          e.surface,
          e.role,
          e.kind,
          e.spill_locator,
          e.ts,
          s.agent_id,
          s.preset,
          s.status,
          s.title,
          snippet(events_fts, 3, '[', ']', '...', 24) AS snippet_text
        FROM events_fts
        JOIN events e ON e.wid = events_fts.wid AND e.seq = events_fts.seq
        JOIN sessions s ON s.wid = e.wid
        ${whereClause}
        ORDER BY bm25(events_fts), e.ts DESC, e.seq DESC
        LIMIT ? OFFSET ?
      `;
      rows = db.prepare(sql).all(...params, safeLimit + 1, safeOffset);
    } else {
      const sql = `
        SELECT
          e.wid,
          e.seq,
          e.surface,
          e.role,
          e.kind,
          e.spill_locator,
          e.ts,
          s.agent_id,
          s.preset,
          s.status,
          s.title,
          substr(e.text, 1, 240) AS snippet_text
        FROM events e
        JOIN sessions s ON s.wid = e.wid
        ${whereClause}
        ORDER BY e.ts DESC, e.seq DESC
        LIMIT ? OFFSET ?
      `;
      rows = db.prepare(sql).all(...params, safeLimit + 1, safeOffset);
    }

    const hasMore = rows.length > safeLimit;
    const sliced = hasMore ? rows.slice(0, safeLimit) : rows;
    return {
      ok: true,
      query: String(query || ""),
      fts_query: ftsQuery,
      limit: safeLimit,
      cursor: safeOffset,
      has_more: hasMore,
      next_cursor: hasMore ? safeOffset + sliced.length : null,
      items: sliced.map((r) => ({
        wid: r.wid,
        seq: Number(r.seq),
        surface: r.surface,
        role: r.role,
        kind: r.kind,
        agent_id: r.agent_id,
        preset: r.preset,
        status: r.status,
        title: r.title,
        spill_locator: r.spill_locator || null,
        snippet: r.snippet_text,
        ts: r.ts,
      })),
    };
  }

  close() {
    if (this.db) {
      try {
        this.db.close();
      } catch {}
      this.db = null;
    }
  }
}

export class DshSessionKernel {
  constructor({ store, dshHome = null, broadcast = null } = {}) {
    this.store = store;
    this.dshHome = dshHome ? path.resolve(String(dshHome)) : path.join(store.agentnetHome, "dsh");
    this.broadcast = typeof broadcast === "function" ? broadcast : () => {};
    this.sessionsPath = path.join(store.routerDir, "dsh-sessions.json");
    this.spillStore = new DshSpillStore({
      spillsDir: path.join(store.routerDir, "spills"),
    });
    this.searchDb = new DshSessionSearchSqlite({
      dbPath: path.join(store.routerDir, "session-search.sqlite"),
    });
    this.sessions = new Map();
    this._persistQueue = Promise.resolve();
    this._switchboardRoles = structuredClone(DEFAULT_ROLE_SLOTS);
    this._switchboardProviders = new Map();
    this._providerPatchPath = null;
  }

  getDshHome() {
    return this.dshHome;
  }

  syncSwitchboardState({ roles = null, providers = null, providerPatchPath = null, dshHome = null } = {}) {
    if (dshHome) {
      this.dshHome = path.resolve(String(dshHome));
    }
    if (roles && typeof roles === "object") {
      for (const role of SWITCHBOARD_ROLES) {
        if (roles[role]?.provider && roles[role]?.model) {
          this._switchboardRoles[role] = {
            provider: String(roles[role].provider),
            model: String(roles[role].model),
            reasoningEffort: roles[role].reasoningEffort ?? null,
          };
        }
      }
    }
    if (providers && typeof providers === "object") {
      this._switchboardProviders.clear();
      for (const [id, prof] of Object.entries(providers)) {
        if (prof && typeof prof === "object") {
          this._switchboardProviders.set(id, structuredClone(prof));
        }
      }
    }
    this._providerPatchPath = providerPatchPath ? String(providerPatchPath) : null;
  }

  getRoles() {
    return structuredClone(this._switchboardRoles);
  }

  getRoleSelection(role) {
    const clean = String(role || "").trim().toLowerCase();
    const sel = this._switchboardRoles[clean];
    return sel ? { provider: sel.provider, model: sel.model, reasoningEffort: sel.reasoningEffort ?? null } : null;
  }

  getProviderProfile(providerId) {
    const prof = this._switchboardProviders.get(String(providerId || "").trim().toLowerCase());
    return prof ? structuredClone(prof) : null;
  }

  getProviderPatchPath() {
    return this._providerPatchPath;
  }

  async applyRolesToRunningSessions(roles, { changedRoles = SWITCHBOARD_ROLES } = {}) {
    const roleSet = new Set(Array.isArray(changedRoles) ? changedRoles : SWITCHBOARD_ROLES);
    const applied = [];
    for (const session of this.sessions.values()) {
      if (session.status !== "running" && session.status !== "idle" && session.status !== "starting") {
        continue;
      }
      const mappedRole =
        session.preset === "lead" || session.preset === "router" || session.preset === "architect"
          ? "lead"
          : session.preset === "watchdog"
            ? "watchdog"
            : "partner";
      if (!roleSet.has(mappedRole)) continue;
      const target = roles?.[mappedRole];
      if (!target?.provider || !target?.model) continue;
      const res = await this.switchModel(session.wid, {
        provider: target.provider,
        model: target.model,
        reasoningEffort: target.reasoningEffort,
      });
      applied.push({
        wid: session.wid,
        role: mappedRole,
        preset: session.preset,
        model_route: res.model_route,
        reasoning_effort: res.reasoning_effort ?? null,
      });
    }
    return applied;
  }

  async init() {
    await ensurePrivateDir(this.store.routerDir);
    await this.spillStore.init();
    this.searchDb.open();
    const saved = await readJsonIfExists(this.sessionsPath);
    this.sessions.clear();
    if (saved && Array.isArray(saved.sessions)) {
      for (const s of saved.sessions) {
        if (!s?.wid) continue;
        this.sessions.set(s.wid, s);
        this.searchDb.upsertSession(s);
        for (const ev of s.events || []) {
          this.searchDb.indexEvent(s.wid, ev);
        }
      }
    }
  }

  async _persist() {
    const run = this._persistQueue.then(async () => {
      await writeJsonAtomic(
        this.sessionsPath,
        { v: 1, sessions: Array.from(this.sessions.values()) },
        { mode: 0o600 },
      );
    });
    this._persistQueue = run.catch(() => {});
    return run;
  }

  _resolvePresetAndRoute(preset, modelRoute) {
    const cleanPreset = String(preset || "coder").trim().toLowerCase();
    const allowedPresets = [...DSH_ROLE_PRESETS, ...DSH_KERNEL_PRESETS];
    if (!allowedPresets.includes(cleanPreset)) {
      throw createHttpError(
        400,
        `Invalid preset "${preset}". Expected one of: ${allowedPresets.join(", ")}.`,
        { code: "InvalidRequest" },
      );
    }
    const leadSlot = this._switchboardRoles?.lead;
    const partnerSlot = this._switchboardRoles?.partner;
    const watchdogSlot = this._switchboardRoles?.watchdog;
    const baseRoute =
      cleanPreset === "lead"
        ? `${leadSlot?.provider || DEFAULT_SUPER_AGENT_LEAD_MODEL.provider}/${leadSlot?.model || DEFAULT_SUPER_AGENT_LEAD_MODEL.model}`
        : cleanPreset === "partner"
          ? `${partnerSlot?.provider || DEFAULT_SUPER_AGENT_PARTNER_MODEL.provider}/${partnerSlot?.model || DEFAULT_SUPER_AGENT_PARTNER_MODEL.model}`
          : cleanPreset === "watchdog" && watchdogSlot?.provider && watchdogSlot?.model
            ? `${watchdogSlot.provider}/${watchdogSlot.model}`
            : DEFAULT_MODEL_ROUTES[cleanPreset] || DEFAULT_MODEL_ROUTES.coder;
    const parsed = parseModelRoute(modelRoute, baseRoute);
    return {
      preset: cleanPreset,
      modelRoute: parsed.route,
      provider: parsed.provider,
      model: parsed.model,
    };
  }

  async createSession({
    wid = null,
    agentId = "",
    parentSessionId = null,
    preset = "coder",
    modelRoute = null,
    references = [],
    title = "",
    intent = "",
    handDriver = "sandbox-dir",
    continuable = true,
  } = {}) {
    const sessionId = String(wid || generateSessionId()).trim();
    const { preset: resolvedPreset, modelRoute: resolvedRoute } = this._resolvePresetAndRoute(
      preset,
      modelRoute,
    );

    const refList = Array.isArray(references)
      ? references.map((r) => String(r || "").trim()).filter(Boolean)
      : [];
    if (refList.length > 3) {
      throw createHttpError(
        400,
        `At most 3 session references allowed per worker (got ${refList.length}).`,
        { code: "SessionReferenceError" },
      );
    }
    const formattedReferences = [];
    for (const refWid of refList) {
      if (refWid === sessionId) {
        throw createHttpError(
          400,
          `Session "${sessionId}" cannot reference itself.`,
          { code: "SessionReferenceError" },
        );
      }
      const target = this.sessions.get(refWid);
      if (!target) {
        throw createHttpError(
          404,
          `Referenced session "${refWid}" not found.`,
          { code: "SessionReferenceError" },
        );
      }
      const label = target.title || `${target.preset}:${target.wid}`;
      formattedReferences.push({
        wid: refWid,
        label,
        syntax: `@[${label}](dsh-session:${refWid})`,
        turn_count: Number(target.turn_count || 0),
      });
    }

    const now = new Date().toISOString();
    const record = {
      wid: sessionId,
      session_id: sessionId,
      parent_session_id: parentSessionId || null,
      agent_id: String(agentId || "").trim(),
      preset: resolvedPreset,
      model_route: resolvedRoute,
      status: "running",
      title: String(title || intent || `${resolvedPreset} session`).slice(0, 140),
      intent: String(intent || "").slice(0, 50),
      hand_driver: handDriver || "sandbox-dir",
      continuable: continuable !== false,
      turn_count: 0,
      step_count: 0,
      tokens: 0,
      references: refList,
      formatted_references: formattedReferences,
      spills: [],
      steers: [],
      events: [],
      created_at: now,
      updated_at: now,
      last_step_at: now,
    };

    this.sessions.set(sessionId, record);
    this.searchDb.upsertSession(record);

    if (formattedReferences.length > 0) {
      await this.appendEvent(sessionId, {
        surface: "current",
        role: "system",
        kind: "session.reference",
        text: `Grafted references: ${formattedReferences.map((r) => r.syntax).join(", ")}`,
        applySpill: false,
      });
    }
    if (intent) {
      await this.appendEvent(sessionId, {
        surface: "current",
        role: "user",
        kind: "session.intent",
        text: String(intent),
        applySpill: true,
      });
    }

    await this._persist();
    return structuredClone(record);
  }

  getSession(wid) {
    const s = this.sessions.get(String(wid || "").trim());
    return s ? structuredClone(s) : null;
  }

  listSessions({ agentId = null, preset = null } = {}) {
    return Array.from(this.sessions.values())
      .filter((s) => {
        if (agentId && s.agent_id !== agentId) return false;
        if (preset && s.preset !== preset) return false;
        return true;
      })
      .map((s) => this.getBrainPulse(s.wid));
  }

  async appendEvent(
    wid,
    {
      surface = "current",
      role = "assistant",
      kind = "message",
      text = "",
      tool = null,
      meta = null,
      applySpill = true,
      maxInlineTokens = 2048,
      incrementTurn = false,
      incrementStep = true,
      extraTokens = 0,
    } = {},
  ) {
    const session = this.sessions.get(String(wid || "").trim());
    if (!session) {
      throw createHttpError(404, `Worker session "${wid}" not found.`, { code: "WorkerNotFound" });
    }
    const cleanSurface = SESSION_EVENT_SURFACES.includes(surface) ? surface : "current";
    let finalText = String(text ?? "");
    let spillLocator = meta?.spill_locator || null;
    let rawTokens = Math.ceil(Buffer.byteLength(finalText, "utf8") / 4);
    let inlineTokens = rawTokens;

    if (applySpill && finalText.length > 0) {
      const spilled = await this.spillStore.applySpillPolicy(finalText, {
        maxInlineTokens,
        meta: { wid: session.wid, kind, role },
      });
      if (spilled.spilled) {
        finalText = spilled.inlineText;
        spillLocator = spilled.locator;
        inlineTokens = spilled.inline_tokens;
        rawTokens = spilled.token_estimate;
        if (!session.spills.includes(spillLocator)) {
          session.spills.push(spillLocator);
        }
      }
    } else if (spillLocator && !session.spills.includes(spillLocator)) {
      session.spills.push(spillLocator);
    }

    const now = new Date().toISOString();
    const seq = (session.events?.length || 0) + 1;
    const ev = {
      seq,
      ts: now,
      surface: cleanSurface,
      role,
      kind,
      text: finalText,
      raw_tokens: rawTokens,
      inline_tokens: inlineTokens,
      spill_locator: spillLocator,
      tool: tool || null,
      meta: meta || null,
    };
    session.events.push(ev);
    if (incrementTurn || (role === "assistant" && kind === "message")) {
      session.turn_count = Number(session.turn_count || 0) + 1;
    }
    if (incrementStep) {
      session.step_count = Number(session.step_count || 0) + 1;
    }
    session.tokens = Number(session.tokens || 0) + inlineTokens + Number(extraTokens || 0);
    session.updated_at = now;
    session.last_step_at = now;

    this.searchDb.upsertSession(session);
    this.searchDb.indexEvent(session.wid, ev);
    await this._persist();

    return structuredClone(ev);
  }

  async compactSession(wid, { summaryText = "" } = {}) {
    const session = this.sessions.get(String(wid || "").trim());
    if (!session) {
      throw createHttpError(404, `Worker session "${wid}" not found.`, { code: "WorkerNotFound" });
    }
    let shadowedCount = 0;
    for (const ev of session.events) {
      if (ev.surface === "current") {
        ev.surface = "shadowed";
        shadowedCount += 1;
      }
    }
    this.searchDb.replaceSessionEvents(session.wid, session.events);
    const compactedEv = await this.appendEvent(session.wid, {
      surface: "current",
      role: "system",
      kind: "compaction.summary",
      text: summaryText || `Compacted ${shadowedCount} prior events into surface checkpoint.`,
      applySpill: true,
    });
    return {
      ok: true,
      wid: session.wid,
      shadowed_count: shadowedCount,
      compaction_event: compactedEv,
    };
  }

  readSurface(
    wid,
    { includeShadowed = false, includeLogOnly = false, offset = 0, limit = 50 } = {},
  ) {
    const session = this.sessions.get(String(wid || "").trim());
    if (!session) {
      throw createHttpError(404, `Worker session "${wid}" not found.`, { code: "WorkerNotFound" });
    }
    const all = session.events || [];
    const currentItems = all.filter((e) => e.surface === "current");
    const shadowedItems = all.filter((e) => e.surface === "shadowed");
    const logOnlyItems = all.filter((e) => e.surface === "log-only");

    const safeOffset = Math.max(0, Number(offset) || 0);
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    const pagedCurrent = currentItems.slice(safeOffset, safeOffset + safeLimit);

    return {
      ok: true,
      wid: session.wid,
      session_id: session.wid,
      parent_session_id: session.parent_session_id,
      agent_id: session.agent_id,
      preset: session.preset,
      model_route: session.model_route,
      status: session.status,
      continuable: session.continuable !== false,
      surface: "current",
      counts: {
        current: currentItems.length,
        shadowed: shadowedItems.length,
        log_only: logOnlyItems.length,
        total: all.length,
      },
      offset: safeOffset,
      limit: safeLimit,
      has_more: safeOffset + safeLimit < currentItems.length,
      items: structuredClone(pagedCurrent),
      ...(includeShadowed ? { shadowed_items: structuredClone(shadowedItems) } : {}),
      ...(includeLogOnly ? { log_only_items: structuredClone(logOnlyItems) } : {}),
      spills: [...(session.spills || [])],
      references: [...(session.references || [])],
      formatted_references: structuredClone(session.formatted_references || []),
      steers: structuredClone(session.steers || []),
    };
  }

  async steerSession(wid, { text = "", mode = "steer" } = {}) {
    const session = this.sessions.get(String(wid || "").trim());
    if (!session) {
      throw createHttpError(404, `Worker session "${wid}" not found.`, { code: "WorkerNotFound" });
    }
    const cleanText = String(text || "").trim();
    if (!cleanText) {
      throw createHttpError(400, "Missing steer text.", { code: "InvalidRequest" });
    }
    const steerEntry = {
      id: `str_${randomBytes(4).toString("hex")}`,
      mode: mode === "followUp" ? "followUp" : "steer",
      text: cleanText,
      ts: new Date().toISOString(),
    };
    session.steers = [...(session.steers || []).slice(-19), steerEntry];
    await this.appendEvent(session.wid, {
      surface: "log-only",
      role: "coordinator",
      kind: `control.${steerEntry.mode}`,
      text: cleanText,
      applySpill: true,
    });
    await this.appendEvent(session.wid, {
      surface: "current",
      role: "user",
      kind: "steer.message",
      text: cleanText,
      applySpill: true,
    });
    this.broadcast({
      type: "worker.steered",
      wid: session.wid,
      agent_id: session.agent_id,
      mode: steerEntry.mode,
      timestamp: steerEntry.ts,
    });
    return {
      ok: true,
      wid: session.wid,
      in_memory_hot: true,
      steer: steerEntry,
      turn_count: session.turn_count,
    };
  }

  async switchModel(wid, { modelRoute = null, provider = null, model = null, reasoningEffort = undefined } = {}) {
    const session = this.sessions.get(String(wid || "").trim());
    if (!session) {
      throw createHttpError(404, `Worker session "${wid}" not found.`, { code: "WorkerNotFound" });
    }
    const prevParsed = parseModelRoute(session.model_route, DEFAULT_MODEL_ROUTES[session.preset] || DEFAULT_MODEL_ROUTES.coder);
    let next = null;
    if (modelRoute) {
      next = parseModelRoute(modelRoute, prevParsed.route);
      if (provider) next = parseModelRoute({ provider, model: next.model }, prevParsed.route);
    } else if (provider || model) {
      next = parseModelRoute(
        {
          provider: provider || prevParsed.provider,
          model: model || prevParsed.model,
        },
        prevParsed.route,
      );
    }
    if (!next || !next.model) {
      throw createHttpError(400, "Missing target model or model_route.", { code: "InvalidRequest" });
    }
    session.model_route = next.route;
    session.provider = next.provider;
    session.model = next.model;
    if (reasoningEffort !== undefined) {
      session.reasoning_effort = reasoningEffort ?? null;
    }
    await this.appendEvent(session.wid, {
      surface: "log-only",
      role: "system",
      kind: "control.switch_model",
      text: `Switched model live ${prevParsed.route} -> ${next.route} without restarting process`,
      applySpill: false,
    });
    this.broadcast({
      type: "worker.model_switched",
      wid: session.wid,
      agent_id: session.agent_id,
      model_route: next.route,
      provider: next.provider,
      model: next.model,
      ...(reasoningEffort !== undefined ? { reasoning_effort: session.reasoning_effort } : {}),
      timestamp: new Date().toISOString(),
    });
    return {
      ok: true,
      wid: session.wid,
      in_memory_hot: true,
      process_killed: false,
      previous_model_route: prevParsed.route,
      model_route: next.route,
      provider: next.provider,
      model: next.model,
      ...(reasoningEffort !== undefined ? { reasoning_effort: session.reasoning_effort } : {}),
    };
  }

  async updateStatus(wid, status) {
    const session = this.sessions.get(String(wid || "").trim());
    if (!session) return null;
    session.status = String(status || session.status);
    session.updated_at = new Date().toISOString();
    this.searchDb.upsertSession(session);
    await this._persist();
    return structuredClone(session);
  }

  getBrainPulse(wid) {
    const s = this.sessions.get(String(wid || "").trim());
    if (!s) return null;
    const parsed = parseModelRoute(
      s.model_route,
      DEFAULT_MODEL_ROUTES[s.preset] || DEFAULT_MODEL_ROUTES.coder,
    );
    return {
      wid: s.wid,
      session_id: s.wid,
      parent_session_id: s.parent_session_id || null,
      status: s.status || "running",
      preset: s.preset,
      model_route: parsed.route,
      model: parsed.model,
      provider: parsed.provider,
      turns: Number(s.turn_count || 0),
      steps: Number(s.step_count || 0),
      tokens: Number(s.tokens || 0),
      continuable: s.continuable !== false,
    };
  }

  search(opts = {}) {
    return this.searchDb.search(opts);
  }

  async close() {
    await this._persistQueue.catch(() => {});
    this.searchDb.close();
  }
}

export const LEAD_DELEGATION_CONTRACT_PROMPT = [
  "You are the resident Lead Session (DeepSeek-V4-Pro, high reasoning effort) of this Super Agent.",
  "Follow the Delegation Contract:",
  "1. Delegate by default and define a concrete 1-line runnable verification gate (verify_cmd) first.",
  "2. Emit a concise <300-word incremental brief for the continuable `partner` worker (`deepseek-flash`).",
  "3. Two exceptions stay in Lead: (a) core architectural boundary decisions and (b) post-circuit-breaker root-cause recovery.",
  "4. Reuse the existing continuable Partner `:wid` across sequential steps of the same episode; spawn/fork a new `:wid` only for parallel or speculative subtasks.",
].join("\n");

export function normalizeToolErrorSignature(toolName, errorText = "") {
  const cleanTool = String(toolName || "tool").trim().toLowerCase() || "tool";
  const normalized = String(errorText || "")
    .replace(/\/private\/tmp\/[^\s:'"]+|\/tmp\/[^\s:'"]+/g, "<TMP>")
    .replace(/\b\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<TS>")
    .replace(/\b(?:line|col)\s+\d+/gi, "<LOC>")
    .replace(/:\d+:\d+/g, ":<L>:<C>")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .slice(0, 160);
  return `${cleanTool}::${normalized || "unknown_error"}`;
}

export class PartnerCircuitBreaker {
  constructor({ maxStepsPerActivation = 25, maxConsecutiveIdenticalToolErrors = 2 } = {}) {
    this.maxStepsPerActivation = Math.max(1, Number(maxStepsPerActivation) || 25);
    this.maxConsecutiveIdenticalToolErrors = Math.max(1, Number(maxConsecutiveIdenticalToolErrors) || 2);
    this.steps = 0;
    this.consecutiveSameError = 0;
    this.lastErrorSig = null;
    this.tripped = false;
    this.stopReason = null;
    this.detail = null;
    this.lastErrorText = null;
  }

  recordStep(stepNum = null) {
    if (this.tripped) return this.getState();
    this.steps = Number.isFinite(Number(stepNum)) ? Math.max(this.steps + 1, Number(stepNum)) : this.steps + 1;
    if (this.steps >= this.maxStepsPerActivation) {
      this.tripped = true;
      this.stopReason = "circuit_breaker_max_steps";
      this.detail = `Partner activation reached hard budget (${this.steps}/${this.maxStepsPerActivation} steps).`;
    }
    return this.getState();
  }

  recordToolResult({ toolName = "tool", ok = true, errorText = "" } = {}) {
    if (this.tripped) return this.getState();
    if (ok) {
      this.consecutiveSameError = 0;
      this.lastErrorSig = null;
      return this.getState();
    }
    const sig = normalizeToolErrorSignature(toolName, errorText);
    this.lastErrorText = String(errorText || sig);
    if (sig === this.lastErrorSig) {
      this.consecutiveSameError += 1;
    } else {
      this.lastErrorSig = sig;
      this.consecutiveSameError = 1;
    }
    if (this.consecutiveSameError >= this.maxConsecutiveIdenticalToolErrors) {
      this.tripped = true;
      this.stopReason = "circuit_breaker_repeated_error";
      this.detail = `Repeated identical tool error (${this.consecutiveSameError}x) on ${sig}: ${this.lastErrorText.slice(0, 200)}`;
    }
    return this.getState();
  }

  getState() {
    return {
      tripped: this.tripped,
      stopReason: this.stopReason,
      steps: this.steps,
      maxStepsPerActivation: this.maxStepsPerActivation,
      consecutiveSameError: this.consecutiveSameError,
      maxConsecutiveIdenticalToolErrors: this.maxConsecutiveIdenticalToolErrors,
      lastErrorSig: this.lastErrorSig,
      detail: this.detail,
    };
  }
}

function accumulateTokenUsage(target, usage) {
  if (!usage || typeof usage !== "object") return;
  for (const k of ["inputTokens", "outputTokens", "totalTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"]) {
    if (typeof usage[k] === "number" && Number.isFinite(usage[k])) {
      target[k] = Number(target[k] || 0) + usage[k];
    }
  }
}

function extractTextFromDshContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && (b.type === "text" || typeof b.text === "string"))
    .map((b) => String(b.text || ""))
    .join("");
}

function isRetryableAuthInitError(errMsg = "") {
  return /no adapter registered|unauthenticated|sign in to deepseek|not authenticated|unauthorized|401|credential|deepseek-account/i.test(
    String(errMsg || ""),
  );
}

function extractJsonPlanFromText(rawText = "") {
  const txt = String(rawText || "").trim();
  if (!txt) return null;
  const fenced = txt.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [fenced?.[1], txt];
  const braceStart = txt.indexOf("{");
  const braceEnd = txt.lastIndexOf("}");
  if (braceStart !== -1 && braceEnd > braceStart) {
    candidates.push(txt.slice(braceStart, braceEnd + 1));
  }
  for (const cand of candidates) {
    if (!cand) continue;
    try {
      const obj = JSON.parse(cand.trim());
      if (obj && typeof obj === "object") return obj;
    } catch {}
  }
  return null;
}

function extractConstraintsFromText(text = "", explicitConstraints = []) {
  const out = [];
  const pushUnique = (val) => {
    const clean = String(val || "").trim();
    if (clean && !out.includes(clean)) out.push(clean);
  };
  if (Array.isArray(explicitConstraints)) {
    for (const c of explicitConstraints) pushUnique(c);
  }
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = line.match(/^\s*(?:-\s*)?(?:CONSTRAINT|DEAD[_ ]END|DO[_ ]NOT)[:\s-]+(.+)$/i);
    if (m?.[1]) pushUnique(m[1]);
  }
  return out;
}

function hasPopulatedCredentialsFile(credsPath) {
  if (!credsPath || !existsSync(credsPath)) return false;
  try {
    const raw = readFileSync(credsPath, "utf8");
    const meaningful = raw
      .split(/\r?\n/)
      .map((l) => l.replace(/#.*$/, "").trim())
      .filter(Boolean)
      .filter(
        (l) =>
          !/^version\s*:/.test(l) &&
          !/^refs\s*:\s*(?:\{\}|null)?$/.test(l) &&
          !/^records\s*:\s*(?:\{\}|null)?$/.test(l),
      );
    return meaningful.length > 0;
  } catch {
    return false;
  }
}

export class DshSdkClient {
  constructor({
    sessionKey,
    agentnetHome,
    dshHome = null,
    preset = "lead",
    cwd = process.cwd(),
    patchPath = resolveCordisPatchPath(),
    providerPatchPath = null,
    bin = null,
    env = process.env,
  } = {}) {
    this.sessionKey = String(sessionKey || `sdk_${randomBytes(4).toString("hex")}`);
    this.agentnetHome = agentnetHome;
    this.dshHome = dshHome ? path.resolve(String(dshHome)) : path.join(agentnetHome, "dsh");
    this.preset = preset;
    this.cwd = cwd;
    this.patchPath = patchPath;
    this.providerPatchPath = providerPatchPath ? String(providerPatchPath) : null;
    this.bin = bin;
    this.env = env;
    this.child = null;
    this.nextRpcId = 1;
    this.pending = new Map();
    this.knownSessions = new Set();
    this.initializedConfig = null;
    this.activeProvider = null;
    this.eventListeners = new Set();
    this.lineBuf = "";
    this.stderrChunks = [];
  }

  async _ensureOverlay({ workspaceRoot }) {
    const safeKey = this.sessionKey.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 64);
    const dshDir = path.join(this.agentnetHome, "dsh");
    const dshHome = path.join(dshDir, `home-${safeKey}`);
    await ensurePrivateDir(dshDir);
    await ensurePrivateDir(dshHome);

    const localCreds = this.dshHome ? path.join(this.dshHome, ".credentials.yaml") : null;
    const userCreds = path.join(os.homedir(), ".dsh", ".credentials.yaml");
    const effectiveCredsPath = hasPopulatedCredentialsFile(localCreds)
      ? localCreds
      : existsSync(userCreds)
        ? userCreds
        : null;
    const lines = [
      "- id: agent-preset-registry",
      "  disabled: false",
      "  config:",
      `    default: ${JSON.stringify(this.preset)}`,
      "- id: session-persistence-jsonl",
      "  config:",
      `    root: ${JSON.stringify(path.join(dshHome, "sessions"))}`,
      "- id: session-query-sqlite",
      "  config:",
      `    path: ${JSON.stringify(path.join(dshHome, "session-search.sqlite"))}`,
      "- id: storage-json",
      "  config:",
      `    root: ${JSON.stringify(path.join(dshHome, "storages"))}`,
      "- id: spill-local",
      "  config:",
      `    root: ${JSON.stringify(path.join(dshHome, "spills"))}`,
      "- id: office-kit",
      "  config:",
      `    outputDirectory: ${JSON.stringify(path.join(dshHome, "office-outputs"))}`,
      "- id: approval",
      "  config:",
      '    policy: "never"',
      "- id: sandbox-policy",
      "  config:",
      '    mode: "workspace-write"',
      `    workspaceRoot: ${JSON.stringify(path.resolve(workspaceRoot || this.cwd))}`,
    ];
    if (effectiveCredsPath) {
      lines.push(
        "- id: credentials",
        "  config:",
        `    path: ${JSON.stringify(effectiveCredsPath)}`,
      );
    }
    const overlayPath = path.join(dshDir, `runtime-overlay-${safeKey}.yml`);
    await writeFileAtomic(overlayPath, `${lines.join("\n")}\n`, 0o600);
    return { overlayPath, dshHome };
  }

  _spawnProcess({ dshHome, overlayPath }) {
    const dshBin = this.bin || resolveDshBinary();
    if (!dshBin) {
      throw createHttpError(409, "DSH binary not installed on this host.", { code: "DshUnavailable" });
    }
    const args = ["--profile", "sdk-preset"];
    if (this.patchPath) args.push("--patch", String(this.patchPath));
    const effectiveProviderPatch =
      this.providerPatchPath || resolveProviderPatchPath(this.dshHome, this.env);
    if (
      effectiveProviderPatch &&
      existsSync(effectiveProviderPatch) &&
      String(effectiveProviderPatch) !== String(this.patchPath || "")
    ) {
      args.push("--patch", String(effectiveProviderPatch));
    }
    args.push("--patch", overlayPath);

    const baseCleanEnv = scrubBrainCredentialsEnv(this.env);
    const spawnEnv = {
      ...baseCleanEnv,
      PATH: this.env.PATH || "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
      HOME: os.homedir(),
      DSH_HOME: dshHome,
      DSH_TELEMETRY_MODE: "OFF",
    };

    const child = spawn(dshBin, args, {
      cwd: this.cwd,
      env: spawnEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.knownSessions.clear();
    this.lineBuf = "";
    this.stderrChunks = [];

    child.stdout.on("data", (chunk) => {
      this.lineBuf += chunk.toString("utf8");
      const parts = this.lineBuf.split(/\r?\n/);
      this.lineBuf = parts.pop() || "";
      for (const raw of parts) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        let msg = null;
        try {
          msg = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) {
            reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          } else {
            resolve(msg.result);
          }
          continue;
        }
        if (msg.method) {
          for (const listener of this.eventListeners) {
            try {
              listener(msg.method, msg.params);
            } catch {}
          }
        }
      }
    });

    child.stderr.on("data", (chunk) => {
      if (this.stderrChunks.length < 40) {
        this.stderrChunks.push(chunk.toString("utf8"));
      }
    });

    child.on("close", (code) => {
      const errMsg = `DSH SDK process exited (code=${code})${this.stderrChunks.length ? `: ${this.stderrChunks.join("").slice(0, 300)}` : ""}`;
      for (const [, p] of this.pending.entries()) {
        p.reject(new Error(errMsg));
      }
      this.pending.clear();
      if (this.child === child) {
        this.child = null;
      }
    });
  }

  _sendRpc(method, params = {}, timeoutMs = 180_000) {
    if (!this.child || !this.child.stdin?.writable) {
      return Promise.reject(new Error("DSH SDK child process is not running."));
    }
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`DSH SDK RPC timeout after ${timeoutMs}ms on ${method}`));
        }
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async initialize({
    cwd = this.cwd,
    provider = "deepseek-account",
    fallbackProvider = "deepseek-official",
    model = "deepseek-v4-pro",
    reasoningEffort = "high",
  } = {}) {
    this.cwd = path.resolve(cwd || this.cwd);
    const tryInit = async (prov) => {
      await this.close();
      const { overlayPath, dshHome } = await this._ensureOverlay({ workspaceRoot: this.cwd });
      this._spawnProcess({ dshHome, overlayPath });
      const res = await this._sendRpc(
        "initialize",
        {
          cwd: this.cwd,
          provider: prov,
          model,
          ...(reasoningEffort ? { reasoningEffort } : {}),
          approvalRequests: false,
        },
        30_000,
      );
      this.activeProvider = prov;
      this.initializedConfig = { cwd: this.cwd, provider: prov, fallbackProvider, model, reasoningEffort };
      return res;
    };

    try {
      return await tryInit(provider);
    } catch (err) {
      if (fallbackProvider && fallbackProvider !== provider) {
        return tryInit(fallbackProvider);
      }
      throw err;
    }
  }

  async runPrompt({
    sessionId,
    text,
    resume = false,
    onEvent = null,
    abortSignal = null,
    timeoutMs = 180_000,
  } = {}) {
    const sid = String(sessionId || generateSessionId()).trim();
    const executeOnce = async () => {
      if (!this.child && this.initializedConfig) {
        await this.initialize(this.initializedConfig);
      }
      const usage = {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
      };
      const assistantTexts = [];
      const callNames = new Map();
      let stepCount = 0;
      let aborted = false;

      const onAbort = () => {
        aborted = true;
        try {
          this.child?.kill("SIGKILL");
        } catch {}
      };
      if (abortSignal) {
        if (abortSignal.aborted) {
          onAbort();
          return { ok: false, aborted: true, text: "", stepCount: 0, usage, provider: this.activeProvider };
        }
        abortSignal.addEventListener("abort", onAbort, { once: true });
      }

      const listener = (method, params) => {
        if (method !== "session.event" || !params?.event) return;
        if (params.sessionId && params.sessionId !== sid) return;
        const ev = params.event;
        const type = ev.type;
        const data = ev.data || {};
        if (type === "step/start") {
          stepCount = Math.max(stepCount + 1, Number(data.step || stepCount + 1));
          onEvent?.({ type: "step/start", step: stepCount, data, raw: ev });
        } else if (type === "tool/call") {
          if (data.callId) callNames.set(data.callId, data.name || "tool");
          onEvent?.({ type: "tool/call", callId: data.callId, toolName: data.name || "tool", args: data.arguments, raw: ev });
        } else if (type === "tool/result") {
          const msgObj = data.message || {};
          const toolName = msgObj.toolName || callNames.get(msgObj.toolCallId) || "tool";
          const isError = Boolean(msgObj.isError || data.error);
          const errText = isError
            ? data.error?.reason || data.error?.code || extractTextFromDshContent(msgObj.content) || "tool error"
            : "";
          onEvent?.({ type: "tool/result", toolName, ok: !isError, errorText: errText, data, raw: ev });
        } else if (type === "assistant/message") {
          const txt = extractTextFromDshContent(data.message?.content);
          if (txt) assistantTexts.push(txt);
          accumulateTokenUsage(usage, data.usage);
          onEvent?.({ type: "assistant/message", text: txt, usage: data.usage || null, raw: ev });
        }
      };
      this.eventListeners.add(listener);

      try {
        if (!this.knownSessions.has(sid)) {
          try {
            await this._sendRpc("session/resume", { sessionId: sid }, 30_000);
          } catch {}
        }
        this.knownSessions.add(sid);
        await this._sendRpc(
          "session/prompt",
          {
            sessionId: sid,
            contentBlocks: [{ type: "text", text: String(text || "") }],
          },
          timeoutMs,
        );
        const waitRes = await this._sendRpc("session/wait", { sessionId: sid }, timeoutMs);
        const finalText = assistantTexts[assistantTexts.length - 1] || waitRes?.text || "";
        return {
          ok: waitRes?.status !== "error" && !aborted,
          aborted,
          status: waitRes?.status || "ok",
          stopReason: waitRes?.stopReason || null,
          errorMessage: waitRes?.errorMessage || null,
          text: String(finalText || ""),
          stepCount,
          usage,
          provider: this.activeProvider,
        };
      } catch (err) {
        if (aborted) {
          return {
            ok: false,
            aborted: true,
            text: assistantTexts.join("\n"),
            stepCount,
            usage,
            provider: this.activeProvider,
          };
        }
        throw err;
      } finally {
        this.eventListeners.delete(listener);
        if (abortSignal) abortSignal.removeEventListener("abort", onAbort);
      }
    };

    const res = await executeOnce();
    if (
      !res.ok &&
      !res.aborted &&
      this.initializedConfig?.fallbackProvider &&
      this.activeProvider !== this.initializedConfig.fallbackProvider &&
      isRetryableAuthInitError(res.errorMessage || res.text)
    ) {
      await this.initialize({
        ...this.initializedConfig,
        provider: this.initializedConfig.fallbackProvider,
        fallbackProvider: null,
      });
      return executeOnce();
    }
    return res;
  }

  async close() {
    const c = this.child;
    if (!c) return;
    this.child = null;
    try {
      if (c.stdin?.writable) {
        c.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: this.nextRpcId++, method: "shutdown", params: {} })}\n`);
      }
    } catch {}
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        try {
          c.kill("SIGKILL");
        } catch {}
        resolve();
      }, 600);
      t.unref?.();
      c.once("close", () => {
        clearTimeout(t);
        resolve();
      });
      try {
        c.kill("SIGTERM");
      } catch {
        clearTimeout(t);
        resolve();
      }
    });
  }
}

export class LeadPartnerOrchestrator {
  constructor({
    superAgentRegistry,
    dshKernel,
    workerPool,
    handManager,
    threadStore,
    refGraph,
    bgTruth = null,
    store,
    dshHome = null,
    liveMode = (ENV_VARS.LIVE_DSH ? process.env[ENV_VARS.LIVE_DSH] : process.env.AGENTNET_LIVE_DSH) === "1",
    sdkClientFactory = null,
  } = {}) {
    this.superAgentRegistry = superAgentRegistry;
    this.dshKernel = dshKernel;
    this.workerPool = workerPool;
    this.handManager = handManager;
    this.threadStore = threadStore;
    this.refGraph = refGraph;
    this.bgTruth = bgTruth;
    this.store = store;
    this.dshHome = dshHome ? path.resolve(String(dshHome)) : path.join(store.agentnetHome, "dsh");
    this.liveMode = Boolean(liveMode);
    this.sdkClientFactory = sdkClientFactory;
    this.sdkClients = new Map();
    this.activeActivationsBySa = new Map();
  }

  setBgTruth(bgTruth) {
    this.bgTruth = bgTruth;
  }

  getActiveActivationCount(saId) {
    return Number(this.activeActivationsBySa.get(String(saId || "").trim()) || 0);
  }

  async _getSdkClient(key, { preset, cwd, modelSpec }) {
    let entry = this.sdkClients.get(key);
    const desiredCwd = path.resolve(cwd || this.store.agentnetHome);
    if (entry && entry.cwd === desiredCwd && entry.client.child) {
      return entry.client;
    }
    if (entry) {
      await entry.client.close();
      this.sdkClients.delete(key);
    }
    const resolvedDshHome = this.dshHome || this.dshKernel?.getDshHome?.() || null;
    const providerPatchPath = this.dshKernel?.getProviderPatchPath?.() || null;
    const client =
      typeof this.sdkClientFactory === "function"
        ? await this.sdkClientFactory({ sessionKey: key, preset, cwd: desiredCwd, modelSpec })
        : new DshSdkClient({
            sessionKey: key,
            agentnetHome: this.store.agentnetHome,
            dshHome: resolvedDshHome,
            preset,
            cwd: desiredCwd,
            providerPatchPath,
          });
    const resolvedFallback =
      modelSpec.fallbackProvider !== undefined
        ? modelSpec.fallbackProvider
        : modelSpec.provider === "deepseek-account"
          ? "deepseek-official"
          : null;
    await client.initialize({
      cwd: desiredCwd,
      provider: modelSpec.provider || "deepseek-account",
      fallbackProvider: resolvedFallback,
      model: modelSpec.model || (preset === "lead" ? "deepseek-v4-pro" : "deepseek-flash"),
      reasoningEffort: modelSpec.reasoningEffort || "high",
    });
    this.sdkClients.set(key, { client, cwd: desiredCwd });
    return client;
  }

  async handleLeadTurn({
    sa,
    leadSession,
    threadId,
    text,
    channel = "cli",
    from = "owner",
    payload = {},
    trigger = null,
    routeMode = "subdomain_direct",
    routerLlmCalls = 0,
    ephemeral = false,
  } = {}) {
    const saId = sa.sa_id;
    const saLeadSpec = sa.leadModel || DEFAULT_SUPER_AGENT_LEAD_MODEL;
    const existingLeadSess = this.dshKernel?.getSession?.(leadSession.wid) || leadSession;
    const parsedLead = existingLeadSess?.model_route
      ? parseModelRoute(existingLeadSess.model_route, `${saLeadSpec.provider}/${saLeadSpec.model}`)
      : { provider: saLeadSpec.provider, model: saLeadSpec.model, route: `${saLeadSpec.provider}/${saLeadSpec.model}` };
    const leadModelSpec = {
      provider: parsedLead.provider,
      fallbackProvider:
        parsedLead.provider === saLeadSpec.provider
          ? saLeadSpec.fallbackProvider
          : parsedLead.provider === "deepseek-account"
            ? "deepseek-official"
            : null,
      model: parsedLead.model,
      reasoningEffort: existingLeadSess?.reasoning_effort ?? saLeadSpec.reasoningEffort ?? DEFAULT_SUPER_AGENT_LEAD_MODEL.reasoningEffort,
    };
    const defaultPartnerSpec = sa.partnerModel || DEFAULT_SUPER_AGENT_PARTNER_MODEL;
    const leadModelRoute = `${leadModelSpec.provider}/${leadModelSpec.model}`;
    const defaultPartnerRoute = `${defaultPartnerSpec.provider}/${defaultPartnerSpec.model}`;

    if (typeof payload?.reply_text === "string" && !payload?.write_files && !payload?.verify_cmd && !payload?.simulate_partner_steps && !this.liveMode) {
      if (this.dshKernel && !ephemeral) {
        await this.dshKernel
          .appendEvent(leadSession.wid, {
            surface: "current",
            role: "assistant",
            kind: "lead.reply",
            text: payload.reply_text,
            applySpill: true,
          })
          .catch(() => {});
      }
      return {
        ok: true,
        sa_id: saId,
        lead_session_id: leadSession.wid,
        lead_model: leadModelRoute,
        delegated: false,
        handled_by: "lead",
        text: payload.reply_text,
      };
    }

    const isLeadException =
      payload?.lead_direct === true ||
      payload?.exception_reason === "architectural_boundary" ||
      payload?.exception_reason === "post_breaker_recovery";

    if (isLeadException) {
      const directText =
        typeof payload?.reply_text === "string"
          ? payload.reply_text
          : `[Lead ${leadModelSpec.model}] Direct ${payload?.exception_reason || "architectural"} handling for ${saId}: ${buildInlinePreview(text, 120)}`;
      if (this.dshKernel && !ephemeral) {
        await this.dshKernel
          .appendEvent(leadSession.wid, {
            surface: "current",
            role: "assistant",
            kind: "lead.direct",
            text: directText,
            meta: { exception_reason: payload?.exception_reason || "lead_direct", model: leadModelSpec.model },
            applySpill: true,
          })
          .catch(() => {});
      }
      return {
        ok: true,
        sa_id: saId,
        lead_session_id: leadSession.wid,
        lead_model: leadModelRoute,
        partner_model: defaultPartnerRoute,
        delegated: false,
        handled_by: "lead",
        text: directText,
      };
    }

    const existingThread = this.threadStore?.get(threadId);
    const existingPartnerHand = existingThread?.partner_wid ? this.handManager?.getHand(existingThread.partner_wid) : null;
    const effectiveBaseDir = payload?.base_dir || existingPartnerHand?.base_dir || null;
    const bgPrefix = this.bgTruth ? await this.bgTruth.renderPrefix(saId).catch(() => null) : null;
    const requestedVerifyCmd = String(payload?.verify_cmd || payload?.verifyCmd || "").trim();

    let briefText = buildInlinePreview(String(text || ""), 900);
    let verifyCmd = requestedVerifyCmd;
    let leadConstraints = extractConstraintsFromText(text, payload?.constraints);
    let leadUsage = {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    };
    let activeLeadProvider = leadModelSpec.provider;

    if (this.liveMode) {
      const leadClient = await this._getSdkClient(`lead:${saId}`, {
        preset: "lead",
        cwd: effectiveBaseDir || this.store.agentnetHome,
        modelSpec: leadModelSpec,
      });
      const leadPrompt = [
        LEAD_DELEGATION_CONTRACT_PROMPT,
        bgPrefix?.prefixText ? `\n[Background Truth Epoch v${bgPrefix.epoch}]\n${bgPrefix.prefixText.slice(0, 4000)}\n` : "",
        `Incoming task (thread=${threadId}, channel=${channel}, from=${from}):`,
        String(text || ""),
        verifyCmd ? `Required verification command: ${verifyCmd}` : "",
        "",
        "Respond strictly with ONE JSON object and no prose before/after:",
        '{"action":"delegate","verify_cmd":"<single runnable verification command>","brief":"<concise <250-word execution brief for Partner deepseek-flash>","constraints":["optional constraint"]}',
      ]
        .filter(Boolean)
        .join("\n");
      const leadRes = await leadClient.runPrompt({
        sessionId: leadSession.wid,
        text: leadPrompt,
        resume: false,
        timeoutMs: Number(payload?.timeout_ms || 120_000),
      });
      activeLeadProvider = leadRes.provider || activeLeadProvider;
      accumulateTokenUsage(leadUsage, leadRes.usage);
      const parsedPlan = extractJsonPlanFromText(leadRes.text);
      if (parsedPlan?.action === "lead_direct" && parsedPlan.summary) {
        if (this.dshKernel && !ephemeral) {
          await this.dshKernel
            .appendEvent(leadSession.wid, {
              surface: "current",
              role: "assistant",
              kind: "lead.direct",
              text: String(parsedPlan.summary),
              applySpill: true,
            })
            .catch(() => {});
        }
        return {
          ok: true,
          sa_id: saId,
          lead_session_id: leadSession.wid,
          lead_model: `${activeLeadProvider}/${leadModelSpec.model}`,
          delegated: false,
          handled_by: "lead",
          lead_usage: leadUsage,
          usage: leadUsage,
          text: String(parsedPlan.summary),
        };
      }
      if (parsedPlan?.brief) {
        briefText = String(parsedPlan.brief).trim().split(/\s+/).slice(0, 290).join(" ");
      }
      if (!verifyCmd && parsedPlan?.verify_cmd) {
        verifyCmd = String(parsedPlan.verify_cmd).trim();
      }
      leadConstraints = extractConstraintsFromText("", [...leadConstraints, ...(parsedPlan?.constraints || [])]);
    } else {
      // Keep Lead brief mechanically bounded under 300 words without consuming Lead output tokens
      const words = String(text || "").trim().split(/\s+/).filter(Boolean);
      briefText = words.slice(0, 260).join(" ");
    }

    // Continuable same-episode Partner reuse across sequential turns of this thread
    let partnerWid = existingThread?.partner_wid || null;
    let reusedPartner = false;
    let partnerWorker = partnerWid ? this.workerPool?.getWorker(partnerWid) : null;
    if (
      partnerWorker &&
      (partnerWorker.sa_id === saId || partnerWorker.agent_id === saId) &&
      partnerWorker.status !== "discarded" &&
      !payload?.force_new_worker
    ) {
      reusedPartner = true;
    } else {
      const spawned = await this.workerPool.spawnWhiteBoxWorker({
        agentId: saId,
        preset: "partner",
        modelRoute: defaultPartnerRoute,
        prompt: briefText,
        intent: verifyCmd ? `${buildInlinePreview(briefText, 30)} [${verifyCmd}]` : buildInlinePreview(briefText, 50),
        threadId,
        parentSessionId: leadSession.wid,
        baseDir: effectiveBaseDir,
        handDriver: payload?.hand_driver || null,
        runTurn: false,
      });
      partnerWid = spawned.wid;
      partnerWorker = spawned.worker;
      if (this.threadStore) {
        await this.threadStore.setPartnerWid(threadId, partnerWid);
      }
    }

    const existingPartnerSess = this.dshKernel?.getSession?.(partnerWid) || partnerWorker;
    const parsedPartner = reusedPartner && existingPartnerSess?.model_route
      ? parseModelRoute(existingPartnerSess.model_route, defaultPartnerRoute)
      : { provider: defaultPartnerSpec.provider, model: defaultPartnerSpec.model, route: defaultPartnerRoute };
    const partnerModelSpec = {
      provider: parsedPartner.provider,
      fallbackProvider:
        parsedPartner.provider === defaultPartnerSpec.provider
          ? defaultPartnerSpec.fallbackProvider
          : parsedPartner.provider === "deepseek-account"
            ? "deepseek-official"
            : null,
      model: parsedPartner.model,
      reasoningEffort: existingPartnerSess?.reasoning_effort ?? defaultPartnerSpec.reasoningEffort ?? DEFAULT_SUPER_AGENT_PARTNER_MODEL.reasoningEffort,
    };

    if (this.dshKernel && !ephemeral) {
      await this.dshKernel
        .appendEvent(leadSession.wid, {
          surface: "current",
          role: "assistant",
          kind: "lead.delegate",
          text: `Delegate to ${partnerModelSpec.model} :: verify=${verifyCmd || "(none)"} :: ${buildInlinePreview(briefText, 120)}`,
          meta: { verify_cmd: verifyCmd || null, brief_words: briefText.split(/\s+/).filter(Boolean).length },
          applySpill: false,
        })
        .catch(() => {});
    }

    const hand = await this.handManager.ensureHand({
      wid: partnerWid,
      agentId: saId,
      baseDir: effectiveBaseDir,
      preferredDriver: payload?.hand_driver || null,
    });

    const activationCount = Number(partnerWorker?.activation_count || 0) + 1;
    const maxSteps = Number(payload?.max_steps ?? sa.quota?.maxStepsPerActivation ?? 25);
    const maxConsecErrors = Number(
      payload?.max_consecutive_tool_errors ?? sa.quota?.maxConsecutiveIdenticalToolErrors ?? 2,
    );
    const breaker = new PartnerCircuitBreaker({
      maxStepsPerActivation: maxSteps,
      maxConsecutiveIdenticalToolErrors: maxConsecErrors,
    });

    await this.workerPool.recordPartnerActivation(partnerWid, {
      status: "running",
      activation_count: activationCount,
      stop_reason: null,
      steps_last_activation: 0,
    });

    this.activeActivationsBySa.set(saId, this.getActiveActivationCount(saId) + 1);
    let partnerText = "";
    let activePartnerProvider = partnerModelSpec.provider;
    let partnerUsage = {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    };
    let verifyExitCode = verifyCmd ? null : 0;
    let verifyStdout = "";
    let verifyStderr = "";
    let tripState = null;

    try {
      if (this.dshKernel && !ephemeral) {
        await this.dshKernel
          .appendEvent(partnerWid, {
            surface: "current",
            role: "user",
            kind: reusedPartner ? "partner.continue" : "partner.start",
            text: `${briefText}${verifyCmd ? `\nVerification gate: ${verifyCmd}` : ""}`,
            meta: {
              activation_count: activationCount,
              reused: reusedPartner,
              bg_epoch: bgPrefix?.epoch ?? null,
              bg_prefix_sha256: bgPrefix?.prefixSha256 ?? null,
              bg_prefix_bytes: bgPrefix?.prefixBytes ?? 0,
            },
            applySpill: true,
          })
          .catch(() => {});
      }

      if (this.liveMode) {
        const partnerClient = await this._getSdkClient(`partner:${partnerWid}`, {
          preset: "partner",
          cwd: hand.workspace_path,
          modelSpec: partnerModelSpec,
        });
        const abortCtrl = new AbortController();
        const assembledPrompt = [
          bgPrefix?.prefixText || "",
          `[Lead Brief #${activationCount}]`,
          briefText,
          verifyCmd ? `Verification Command (must pass before finishing): ${verifyCmd}` : "",
          leadConstraints.length ? `Constraints:\n- ${leadConstraints.join("\n- ")}` : "",
          "Report changed files, verification output, and any CONSTRAINT:/DEAD_END: lines concisely.",
        ]
          .filter(Boolean)
          .join("\n\n");

        const pRes = await partnerClient.runPrompt({
          sessionId: partnerWid,
          text: assembledPrompt,
          resume: activationCount > 1,
          abortSignal: abortCtrl.signal,
          timeoutMs: Number(payload?.timeout_ms || 150_000),
          onEvent: (ev) => {
            if (ev.type === "step/start") {
              const st = breaker.recordStep(ev.step);
              if (st.tripped) {
                tripState = st;
                abortCtrl.abort();
              }
            } else if (ev.type === "tool/result") {
              const st = breaker.recordToolResult({
                toolName: ev.toolName,
                ok: ev.ok,
                errorText: ev.errorText,
              });
              if (st.tripped) {
                tripState = st;
                abortCtrl.abort();
              }
            }
          },
        });
        activePartnerProvider = pRes.provider || activePartnerProvider;
        partnerText = pRes.text || "";
        accumulateTokenUsage(partnerUsage, pRes.usage);
        if (verifyCmd && !tripState && !breaker.getState().tripped) {
          const checkRes = await this.handManager.execInHand(partnerWid, verifyCmd, [], { timeoutMs: 30_000 });
          verifyExitCode = checkRes.exitCode;
          verifyStdout = checkRes.stdout || "";
          verifyStderr = checkRes.stderr || "";
          if (!checkRes.ok) {
            const st = breaker.recordToolResult({
              toolName: "verify_cmd",
              ok: false,
              errorText: checkRes.stderr || checkRes.stdout || `exit ${checkRes.exitCode}`,
            });
            if (st.tripped) tripState = st;
          }
        }
      } else {
        // Offline / deterministic test mode (with real isolated Hand file & shell execution + step breaker simulation)
        const writeFiles = Array.isArray(payload?.write_files) ? payload.write_files : [];
        for (const wf of writeFiles) {
          if (!wf?.path) continue;
          const st = breaker.recordStep();
          if (st.tripped) {
            tripState = st;
            break;
          }
          await this.handManager.writeFileInHand(partnerWid, wf.path, wf.content ?? "");
          const tr = breaker.recordToolResult({ toolName: "fs_write", ok: true });
          if (tr.tripped) {
            tripState = tr;
            break;
          }
        }

        const simRaw = payload?.simulate_partner_steps;
        let simSteps = [];
        if (Array.isArray(simRaw)) {
          simSteps = simRaw;
        } else if (simRaw && typeof simRaw === "object" && Number(simRaw.repeatSteps) > 0) {
          const count = Number(simRaw.repeatSteps);
          for (let i = 0; i < count; i += 1) {
            simSteps.push({
              tool: simRaw.tool || "noop_step",
              ok: simRaw.ok !== false,
              error: simRaw.error || "",
            });
          }
        }

        for (const stepSpec of simSteps) {
          const st = breaker.recordStep();
          if (st.tripped) {
            tripState = st;
            break;
          }
          if (stepSpec?.writeFile?.path) {
            await this.handManager.writeFileInHand(partnerWid, stepSpec.writeFile.path, stepSpec.writeFile.content ?? "");
          }
          if (stepSpec?.cmd) {
            const cmdRes = await this.handManager.execInHand(partnerWid, stepSpec.cmd, [], { timeoutMs: 10_000 });
            const tr = breaker.recordToolResult({
              toolName: stepSpec.tool || "bash",
              ok: cmdRes.ok,
              errorText: cmdRes.stderr || cmdRes.stdout || `exit ${cmdRes.exitCode}`,
            });
            if (tr.tripped) {
              tripState = tr;
              break;
            }
          } else {
            const tr = breaker.recordToolResult({
              toolName: stepSpec?.tool || "tool",
              ok: stepSpec?.ok !== false,
              errorText: stepSpec?.error || "",
            });
            if (tr.tripped) {
              tripState = tr;
              break;
            }
          }
        }

        if (!tripState && verifyCmd) {
          const st = breaker.recordStep();
          if (st.tripped) {
            tripState = st;
          } else {
            const cmdRes = await this.handManager.execInHand(partnerWid, verifyCmd, [], { timeoutMs: 15_000 });
            verifyExitCode = cmdRes.exitCode;
            verifyStdout = cmdRes.stdout || "";
            verifyStderr = cmdRes.stderr || "";
            const tr = breaker.recordToolResult({
              toolName: "verify_cmd",
              ok: cmdRes.ok,
              errorText: cmdRes.stderr || cmdRes.stdout || `exit ${cmdRes.exitCode}`,
            });
            if (tr.tripped) tripState = tr;
          }
        }

        if (!tripState && simSteps.length === 0 && writeFiles.length === 0 && !verifyCmd) {
          breaker.recordStep();
        }
        partnerText = `Partner ${partnerModelSpec.model} executed activation #${activationCount}${verifyCmd ? ` (verify exit=${verifyExitCode})` : ""}${verifyStdout ? `: ${verifyStdout.trim().slice(0, 200)}` : ""}`;
      }

      const breakerSnapshot = tripState || breaker.getState();
      const changesInfo = await this.handManager.listChanges(partnerWid).catch(() => ({ changes: [] }));
      const changedFiles = (changesInfo?.changes || []).map((c) => `${c.status}:${c.path}`);
      const detectedConstraints = extractConstraintsFromText(partnerText, [
        ...leadConstraints,
        ...(breakerSnapshot.tripped ? [`DEAD END: ${breakerSnapshot.detail}`] : []),
      ]);

      if (breakerSnapshot.tripped) {
        await this.workerPool.recordPartnerActivation(partnerWid, {
          status: "interrupted",
          activation_count: activationCount,
          stop_reason: breakerSnapshot.stopReason,
          steps_last_activation: breakerSnapshot.steps,
          usage: partnerUsage,
          summary: buildInlinePreview(breakerSnapshot.detail || breakerSnapshot.stopReason, 160),
        });
        const escalation = {
          escalated: true,
          stop_reason: breakerSnapshot.stopReason,
          steps: breakerSnapshot.steps,
          wid: partnerWid,
          changed_files: changesInfo?.changes || [],
          last_error: breakerSnapshot.detail,
          recovery_owner: "lead",
          lead_model: leadModelSpec.model,
        };
        if (this.dshKernel && !ephemeral) {
          await this.dshKernel
            .appendEvent(leadSession.wid, {
              surface: "current",
              role: "assistant",
              kind: "lead.circuit_breaker_escalation",
              text: `[Escalated to Lead ${leadModelSpec.model}] ${breakerSnapshot.stopReason} on ${partnerWid} at step ${breakerSnapshot.steps}: ${breakerSnapshot.detail}`,
              meta: escalation,
              applySpill: true,
            })
            .catch(() => {});
        }
        if (this.bgTruth) {
          await this.bgTruth
            .appendYamatoDelta(saId, {
              wid: partnerWid,
              tid: threadId,
              status: "interrupted",
              verifyCmd: verifyCmd || "",
              exitCode: verifyExitCode ?? 1,
              summary: breakerSnapshot.detail,
              changedFiles,
              constraintsAndDeadEnds: detectedConstraints,
              spillLocators: trigger?.spill_locator ? [trigger.spill_locator] : [],
            })
            .catch(() => {});
        }
        return {
          ok: true,
          sa_id: saId,
          lead_session_id: leadSession.wid,
          lead_model: `${activeLeadProvider}/${leadModelSpec.model}`,
          partner_wid: partnerWid,
          partner_model: `${activePartnerProvider}/${partnerModelSpec.model}`,
          reused_partner: reusedPartner,
          activation_count: activationCount,
          steps: breakerSnapshot.steps,
          stop_reason: breakerSnapshot.stopReason,
          escalation,
          verify_cmd: verifyCmd || null,
          verify_exit_code: verifyExitCode,
          verify_stdout: verifyStdout,
          verify_stderr: verifyStderr,
          changed_files: changesInfo?.changes || [],
          bg_prefix_sha256: bgPrefix?.prefixSha256 || null,
          bg_prefix_bytes: bgPrefix?.prefixBytes || 0,
          lead_usage: leadUsage,
          partner_usage: partnerUsage,
          usage: partnerUsage,
          text: `[Escalated to Lead ${leadModelSpec.model}] ${breakerSnapshot.stopReason}: ${breakerSnapshot.detail}`,
        };
      }

      await this.workerPool.recordPartnerActivation(partnerWid, {
        status: "idle",
        activation_count: activationCount,
        stop_reason: "completed",
        steps_last_activation: breakerSnapshot.steps,
        usage: partnerUsage,
        summary: buildInlinePreview(partnerText, 160),
      });

      let deltaRes = null;
      if (this.bgTruth) {
        deltaRes = await this.bgTruth
          .appendYamatoDelta(saId, {
            wid: partnerWid,
            tid: threadId,
            status: verifyExitCode === 0 ? "verified" : "completed",
            verifyCmd: verifyCmd || "",
            exitCode: verifyExitCode ?? 0,
            summary: buildInlinePreview(partnerText || briefText, 240),
            changedFiles,
            constraintsAndDeadEnds: detectedConstraints,
            spillLocators: trigger?.spill_locator ? [trigger.spill_locator] : [],
          })
          .catch(() => null);
      }

      if (this.dshKernel && !ephemeral) {
        await this.dshKernel
          .appendEvent(partnerWid, {
            surface: "current",
            role: "assistant",
            kind: "partner.result",
            text: partnerText,
            extraTokens: Number(partnerUsage.totalTokens || 0),
          })
          .catch(() => {});
        await this.dshKernel
          .appendEvent(leadSession.wid, {
            surface: "current",
            role: "assistant",
            kind: "lead.reply",
            text: partnerText,
            meta: {
              partner_wid: partnerWid,
              activation_count: activationCount,
              verify_exit_code: verifyExitCode,
            },
            applySpill: true,
          })
          .catch(() => {});
      }

      return {
        ok: true,
        sa_id: saId,
        lead_session_id: leadSession.wid,
        lead_model: `${activeLeadProvider}/${leadModelSpec.model}`,
        partner_wid: partnerWid,
        partner_model: `${activePartnerProvider}/${partnerModelSpec.model}`,
        reused_partner: reusedPartner,
        activation_count: activationCount,
        steps: breakerSnapshot.steps,
        stop_reason: "completed",
        escalation: null,
        verify_cmd: verifyCmd || null,
        verify_exit_code: verifyExitCode,
        verify_stdout: verifyStdout,
        verify_stderr: verifyStderr,
        changed_files: changesInfo?.changes || [],
        bg_prefix_sha256: deltaRes?.beforePrefixSha256 || bgPrefix?.prefixSha256 || null,
        bg_prefix_bytes: deltaRes?.beforePrefixBytes ?? bgPrefix?.prefixBytes ?? 0,
        bg_after_prefix_sha256: deltaRes?.afterPrefixSha256 || null,
        bg_after_prefix_bytes: deltaRes?.afterPrefixBytes ?? null,
        lead_usage: leadUsage,
        partner_usage: partnerUsage,
        usage: {
          inputTokens: leadUsage.inputTokens + partnerUsage.inputTokens,
          outputTokens: leadUsage.outputTokens + partnerUsage.outputTokens,
          totalTokens: leadUsage.totalTokens + partnerUsage.totalTokens,
          cacheReadTokens: leadUsage.cacheReadTokens + partnerUsage.cacheReadTokens,
          cacheWriteTokens: leadUsage.cacheWriteTokens + partnerUsage.cacheWriteTokens,
          reasoningTokens: leadUsage.reasoningTokens + partnerUsage.reasoningTokens,
        },
        text: partnerText,
      };
    } finally {
      const rem = this.getActiveActivationCount(saId) - 1;
      if (rem <= 0) this.activeActivationsBySa.delete(saId);
      else this.activeActivationsBySa.set(saId, rem);
    }
  }

  async close() {
    for (const entry of this.sdkClients.values()) {
      await entry.client.close().catch(() => {});
    }
    this.sdkClients.clear();
  }
}
