import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { DEFAULT_HOME, ENV_VARS, expandHome, isValidAgentId } from "../../../protocol/src/index.mjs";
import { findBinary } from "./sandbox-driver.mjs";

const SEATBELT_BIN = "/usr/bin/sandbox-exec";

const STRIPPED_BASE_ENV_KEYS = new Set([
  ENV_VARS.ADMIN_TOKEN,
  ENV_VARS.DAEMON_TOKEN,
  ENV_VARS.TOKEN,
  "AGENTNET_HUB_TOKEN",
  "AGENTNET_AGENT_TOKEN",
  "MOYU_HUB_TOKEN",
  "MOYU_ADMIN_TOKEN",
  "MOYU_TOKEN",
  "MOYU_AGENT_TOKEN",
  "OBSCURA_ALLOW_PRIVATE_NETWORK",
]);

const PROXY_ENV_KEYS = new Set([
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "OBSCURA_PROXY",
]);

export function normalizeAllowLocalPorts(allowLocalPorts = []) {
  const rawList = Array.isArray(allowLocalPorts)
    ? allowLocalPorts
    : allowLocalPorts === undefined || allowLocalPorts === null || allowLocalPorts === ""
      ? []
      : [allowLocalPorts];

  const ports = new Set();
  for (const item of rawList) {
    if (item === undefined || item === null || item === "") continue;
    for (const part of String(item).split(",")) {
      const clean = part.trim();
      if (!clean) continue;
      const n = Number(clean);
      if (!Number.isInteger(n) || n < 1 || n > 65535) {
        const err = new Error(`Invalid local port "${clean}" for Obscura allowlist (expected 1..65535).`);
        err.code = "InvalidLocalPort";
        throw err;
      }
      ports.add(n);
    }
  }
  return Array.from(ports).sort((a, b) => a - b);
}

export function resolveObscuraBinary({ configuredBin = null, env = process.env } = {}) {
  const home = env.HOME || os.homedir();
  const candidates = [];
  if (configuredBin) candidates.push(String(configuredBin));
  if (env[ENV_VARS.OBSCURA_BIN]) candidates.push(env[ENV_VARS.OBSCURA_BIN]);
  if (env.MOYU_OBSCURA_BIN) candidates.push(env.MOYU_OBSCURA_BIN);
  candidates.push(path.join(home, ".local", "bin", "obscura"));
  return findBinary("obscura", candidates, env);
}

export function resolveBrowserStorageDir({
  agentId,
  agentnetHome = null,
  moyuHome = null,
  env = process.env,
} = {}) {
  const cleanAgentId = String(agentId || "").trim();
  if (!isValidAgentId(cleanAgentId)) {
    const err = new Error(`Invalid agent_id "${agentId}" for browser-storage isolation.`);
    err.code = "InvalidAgentId";
    throw err;
  }
  const homeDir = env.HOME || os.homedir();
  const rawHome =
    agentnetHome ||
    moyuHome ||
    env[ENV_VARS.HOME] ||
    DEFAULT_HOME;
  const resolvedHome = expandHome(rawHome, homeDir);
  const agentDir = path.join(resolvedHome, "agents", cleanAgentId);
  const storageDir = path.join(agentDir, "browser-storage");
  const workspaceDir = path.join(agentDir, "workspace");

  // Hard invariant: credential storage must remain strictly outside workspace/
  if (storageDir === workspaceDir || storageDir.startsWith(`${workspaceDir}${path.sep}`)) {
    throw new Error(`CredentialIsolationViolation: browser-storage "${storageDir}" overlaps workspace.`);
  }

  return {
    agentnetHome: resolvedHome,
    agentId: cleanAgentId,
    agentDir,
    storageDir,
    workspaceDir,
  };
}

export async function hardenBrowserStorageTree(storageDir) {
  await mkdir(storageDir, { recursive: true, mode: 0o700 });
  try {
    await chmod(storageDir, 0o700);
  } catch {
    // ignore on non-POSIX filesystems
  }

  async function walk(dir) {
    let entries = [];
    try {
      entries = await readdir(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const fullPath = path.join(dir, name);
      let st;
      try {
        st = await lstat(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        try {
          await chmod(fullPath, 0o700);
        } catch {
          // ignore
        }
        await walk(fullPath);
      } else if (st.isFile()) {
        try {
          await chmod(fullPath, 0o600);
        } catch {
          // ignore
        }
      }
    }
  }

  await walk(storageDir);
  return storageDir;
}

export function generateMacosSeatbeltProfile({ allowLocalPorts = [] } = {}) {
  const ports = normalizeAllowLocalPorts(allowLocalPorts);
  if (ports.length > 0) {
    const lines = [
      "(version 1)",
      "(allow default)",
      "(deny network-inbound)",
      "(deny network-bind)",
      "(deny network-outbound)",
      "(allow network-outbound (remote unix-socket))",
      ...ports.map((port) => `(allow network-outbound (remote tcp "localhost:${port}"))`),
    ];
    return `${lines.join("\n")}\n`;
  }

  return [
    "(version 1)",
    "(allow default)",
    "(deny network-inbound)",
    "(deny network-bind)",
    '(deny network-outbound (remote ip "localhost:*"))',
    "",
  ].join("\n");
}

export function buildObscuraEnv({ baseEnv = process.env, allowLocalPorts = [] } = {}) {
  const ports = normalizeAllowLocalPorts(allowLocalPorts);
  const clean = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (STRIPPED_BASE_ENV_KEYS.has(k)) continue;
    if (ports.length > 0 && PROXY_ENV_KEYS.has(k)) continue;
    clean[k] = v;
  }
  return clean;
}

function buildGlobalObscuraArgs({ storageDir, ports, stealth, platform }) {
  const args = ["--storage-dir", storageDir];
  if (ports.length > 0) {
    args.push("--allow-private-network");
  }
  if (stealth) {
    args.push("--stealth", "--platform", platform || (process.platform === "darwin" ? "host" : "windows"));
  }
  return args;
}

function spawnAsync(bin, args, { env, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let killTimer = null;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 2000);
      killTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      reject(err);
    });

    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve({
        exitCode: typeof code === "number" ? code : signal ? 1 : 0,
        signal: signal || null,
        timedOut,
        stdout,
        stderr,
      });
    });
  });
}

export async function fetchPage({
  agentId,
  agentnetHome = null,
  moyuHome = null,
  url,
  dump = undefined,
  evalJs = null,
  stealth = false,
  platform = null,
  allowLocalPorts = [],
  timeoutSec = 20,
  configuredBin = null,
  env = process.env,
} = {}) {
  let parsedUrl;
  try {
    parsedUrl = new URL(String(url || "").trim());
  } catch (cause) {
    const err = new Error(`Invalid URL "${url}": ${cause.message}`);
    err.code = "InvalidUrl";
    throw err;
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    const err = new Error(`Unsupported URL protocol "${parsedUrl.protocol}". Expected http: or https:.`);
    err.code = "InvalidUrl";
    throw err;
  }

  const obscuraBin = resolveObscuraBinary({ configuredBin, env });
  if (!obscuraBin) {
    const err = new Error("ObscuraBinaryNotFound: could not locate the `obscura` binary.");
    err.code = "ObscuraBinaryNotFound";
    err.fix = "Install obscura to ~/.local/bin/obscura or set AGENTNET_OBSCURA_BIN=/path/to/obscura.";
    throw err;
  }

  const ports = normalizeAllowLocalPorts(allowLocalPorts);
  const { storageDir } = resolveBrowserStorageDir({ agentId, agentnetHome, moyuHome, env });
  await hardenBrowserStorageTree(storageDir);

  const resolvedTimeoutSec = Math.max(1, Math.round(Number(timeoutSec) || 20));
  const globalArgs = buildGlobalObscuraArgs({ storageDir, ports, stealth, platform });
  const fetchArgs = ["fetch", "--timeout", String(resolvedTimeoutSec)];

  const hasEval = evalJs !== null && evalJs !== undefined && String(evalJs).trim() !== "";
  const effectiveDump = dump !== undefined ? String(dump) : hasEval ? null : "text";
  if (effectiveDump) {
    fetchArgs.push("--dump", effectiveDump);
  }
  if (hasEval) {
    fetchArgs.push("--eval", String(evalJs));
  }
  fetchArgs.push(parsedUrl.toString());

  const obscuraArgs = [...globalArgs, ...fetchArgs];
  const childEnv = buildObscuraEnv({ baseEnv: env, allowLocalPorts: ports });
  const useSeatbelt = process.platform === "darwin" && existsSync(SEATBELT_BIN);
  const seatbeltProfile = useSeatbelt ? generateMacosSeatbeltProfile({ allowLocalPorts: ports }) : null;

  let profilePath = null;
  let execResult;
  try {
    let launchBin = obscuraBin;
    let launchArgs = obscuraArgs;
    if (useSeatbelt && seatbeltProfile) {
      profilePath = path.join(
        os.tmpdir(),
        `agentnet-obscura-${process.pid}-${randomBytes(4).toString("hex")}.sb`,
      );
      await writeFile(profilePath, seatbeltProfile, { encoding: "utf8", mode: 0o600 });
      launchBin = SEATBELT_BIN;
      launchArgs = ["-f", profilePath, obscuraBin, ...obscuraArgs];
    }

    execResult = await spawnAsync(launchBin, launchArgs, {
      env: childEnv,
      timeoutMs: (resolvedTimeoutSec + 10) * 1000,
    });
  } finally {
    if (profilePath) {
      await unlink(profilePath).catch(() => {});
    }
    await hardenBrowserStorageTree(storageDir).catch(() => {});
  }

  const titleMatch = execResult.stderr.match(/Page loaded:\s+\S+\s+-\s+"([^"]*)"/);
  const title = titleMatch ? titleMatch[1] : null;
  const seatbeltDenied = /Operation not permitted/i.test(execResult.stderr);
  const ssrfBlocked = /Access to private\/internal IP|Request blocked/i.test(execResult.stderr);
  const sandboxBlocked = execResult.exitCode !== 0 && (seatbeltDenied || ssrfBlocked);
  const blockedBy = sandboxBlocked ? (seatbeltDenied ? "seatbelt" : "obscura_ssrf") : null;

  return {
    ok: execResult.exitCode === 0,
    status: execResult.exitCode === 0 ? 200 : 0,
    exitCode: execResult.exitCode,
    timedOut: execResult.timedOut,
    url: parsedUrl.toString(),
    dump: effectiveDump,
    title,
    content: execResult.stdout,
    stderr: execResult.stderr,
    storageDir,
    sandboxed: useSeatbelt,
    sandboxBlocked,
    blockedBy,
    seatbeltProfile,
  };
}

export async function spawnObscuraMcp({
  agentId,
  agentnetHome = null,
  moyuHome = null,
  stealth = false,
  platform = null,
  allowLocalPorts = [],
  slim = true,
  http = false,
  configuredBin = null,
  env = process.env,
} = {}) {
  if (http) {
    const err = new Error(
      "ObscuraPortlessViolation: ObscuraDriver strictly enforces portless stdio MCP mode; --http / CDP ports are forbidden.",
    );
    err.code = "ObscuraPortlessViolation";
    throw err;
  }

  const obscuraBin = resolveObscuraBinary({ configuredBin, env });
  if (!obscuraBin) {
    const err = new Error("ObscuraBinaryNotFound: could not locate the `obscura` binary.");
    err.code = "ObscuraBinaryNotFound";
    err.fix = "Install obscura to ~/.local/bin/obscura or set AGENTNET_OBSCURA_BIN=/path/to/obscura.";
    throw err;
  }

  const ports = normalizeAllowLocalPorts(allowLocalPorts);
  const { storageDir } = resolveBrowserStorageDir({ agentId, agentnetHome, moyuHome, env });
  await hardenBrowserStorageTree(storageDir);

  const globalArgs = buildGlobalObscuraArgs({ storageDir, ports, stealth, platform });
  const mcpArgs = ["mcp", ...(slim ? ["--slim"] : [])];
  const obscuraArgs = [...globalArgs, ...mcpArgs];
  const childEnv = buildObscuraEnv({ baseEnv: env, allowLocalPorts: ports });

  const useSeatbelt = process.platform === "darwin" && existsSync(SEATBELT_BIN);
  const seatbeltProfile = useSeatbelt ? generateMacosSeatbeltProfile({ allowLocalPorts: ports }) : null;

  let profilePath = null;
  let launchBin = obscuraBin;
  let launchArgs = obscuraArgs;
  if (useSeatbelt && seatbeltProfile) {
    profilePath = path.join(
      os.tmpdir(),
      `agentnet-obscura-mcp-${process.pid}-${randomBytes(4).toString("hex")}.sb`,
    );
    await writeFile(profilePath, seatbeltProfile, { encoding: "utf8", mode: 0o600 });
    launchBin = SEATBELT_BIN;
    launchArgs = ["-f", profilePath, obscuraBin, ...obscuraArgs];
  }

  const child = spawn(launchBin, launchArgs, {
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const removeProfile = () => {
    if (profilePath) {
      const target = profilePath;
      profilePath = null;
      unlink(target).catch(() => {});
    }
  };
  child.once("close", removeProfile);
  child.once("error", removeProfile);

  async function cleanup() {
    if (!child.killed && child.exitCode === null) {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    removeProfile();
    await hardenBrowserStorageTree(storageDir).catch(() => {});
  }

  return {
    child,
    storageDir,
    sandboxed: useSeatbelt,
    seatbeltProfile,
    cleanup,
  };
}

export class ObscuraDriver {
  static resolveObscuraBinary = resolveObscuraBinary;
  static resolveBrowserStorageDir = resolveBrowserStorageDir;
  static hardenBrowserStorageTree = hardenBrowserStorageTree;
  static generateMacosSeatbeltProfile = generateMacosSeatbeltProfile;
  static buildObscuraEnv = buildObscuraEnv;
  static fetchPage = fetchPage;
  static spawnObscuraMcp = spawnObscuraMcp;

  constructor({
    agentnetHome = process.env[ENV_VARS.HOME] || DEFAULT_HOME,
    configuredBin = null,
    env = process.env,
  } = {}) {
    this.agentnetHome = agentnetHome;
    this.configuredBin = configuredBin;
    this.env = env;
  }

  fetchPage(opts = {}) {
    return fetchPage({
      agentnetHome: this.agentnetHome,
      configuredBin: this.configuredBin,
      env: this.env,
      ...opts,
    });
  }

  spawnObscuraMcp(opts = {}) {
    return spawnObscuraMcp({
      agentnetHome: this.agentnetHome,
      configuredBin: this.configuredBin,
      env: this.env,
      ...opts,
    });
  }
}
