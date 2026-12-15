import { execFile } from "node:child_process";
import { chmod, unlink } from "node:fs/promises";
import http from "node:http";
import { isIPv4, isIPv6 } from "node:net";
import path from "node:path";
import { promisify } from "node:util";

import { findTailscaleBinary } from "../tailscale.mjs";
import { constantTimeEqual } from "./auth-gate.mjs";
import { ensurePrivateDir, expandHome } from "./router-store.mjs";

const execFileAsync = promisify(execFile);

const DEFAULT_WHOIS_TTL_MS = 60_000;
const DEFAULT_WHOIS_MAX_ENTRIES = 256;

const whoisCache = new Map();

export function clearTailscaleWhoisCache() {
  whoisCache.clear();
}

export function isLoopbackHost(host) {
  const raw = String(host || "").trim().toLowerCase();
  if (!raw) return false;
  if (raw === "127.0.0.1" || raw === "localhost" || raw === "::1" || raw === "[::1]") {
    return true;
  }
  return /^127\.(?:\d{1,3})\.(?:\d{1,3})\.(?:\d{1,3})$/.test(raw);
}

export function isLoopbackAddress(addr) {
  const raw = String(addr || "").trim().toLowerCase();
  if (!raw) return false;
  if (raw === "127.0.0.1" || raw === "::1" || raw === "::ffff:127.0.0.1") {
    return true;
  }
  if (/^127\.(?:\d{1,3})\.(?:\d{1,3})\.(?:\d{1,3})$/.test(raw)) {
    return true;
  }
  if (/^::ffff:127\.(?:\d{1,3})\.(?:\d{1,3})\.(?:\d{1,3})$/.test(raw)) {
    return true;
  }
  return false;
}

export function normalizeIpCandidate(raw) {
  let ip = String(raw || "").trim();
  if (!ip) return "";

  if (ip.startsWith("[")) {
    const closeIdx = ip.indexOf("]");
    if (closeIdx === -1) return "";
    ip = ip.slice(1, closeIdx);
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(ip)) {
    ip = ip.slice(0, ip.lastIndexOf(":"));
  }

  const zoneIdx = ip.indexOf("%");
  if (zoneIdx !== -1) {
    ip = ip.slice(0, zoneIdx);
  }

  if (ip.toLowerCase().startsWith("::ffff:")) {
    const v4Candidate = ip.slice(7);
    if (isIPv4(v4Candidate)) {
      ip = v4Candidate;
    }
  }

  return ip;
}

export function extractForwardedClientIp(req) {
  const rawHeader = req?.headers?.["x-forwarded-for"];
  const firstHeader = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  const firstEntry = String(firstHeader || "")
    .split(",")[0]
    .trim();
  return normalizeIpCandidate(firstEntry);
}

export function isTailnetIp(rawIp) {
  const ip = normalizeIpCandidate(rawIp);
  if (!ip) return false;
  if (isIPv4(ip)) {
    const octets = ip.split(".").map((part) => Number(part));
    return octets.length === 4 && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
  }
  if (isIPv6(ip)) {
    const parts = ip.toLowerCase().split(":");
    if (parts.length < 3 || !parts[0] || !parts[1] || !parts[2]) return false;
    return (
      parseInt(parts[0], 16) === 0xfd7a &&
      parseInt(parts[1], 16) === 0x115c &&
      parseInt(parts[2], 16) === 0xa1e0
    );
  }
  return false;
}

/**
 * Verifies that the HTTP request arrived through the exact bound Tailnet UDS ingress server,
 * never via localhost TCP or any other socket.
 */
export function isTailnetIngressSocket(req, expectedSocketPath) {
  if (!expectedSocketPath) return false;
  const server = req?.socket?.server;
  if (!server) return false;
  if (server._pipeName && server._pipeName === expectedSocketPath) {
    return true;
  }
  if (typeof server.address === "function") {
    try {
      const addr = server.address();
      if (typeof addr === "string" && addr === expectedSocketPath) {
        return true;
      }
    } catch {
      // ignore address() errors on closing server
    }
  }
  return false;
}

/**
 * Constant-time check of the public edge Origin-Pull shared secret header (`X-AgentNet-Origin-Pull`).
 */
export function verifyOriginPullHeader(req, expectedSecret) {
  const expected = String(expectedSecret || "").trim();
  if (!expected) {
    return {
      ok: false,
      code: "OriginShieldRejected",
      error: "Origin-Pull secret is not configured on this daemon.",
    };
  }
  const providedRaw = req?.headers?.["x-agentnet-origin-pull"];
  const provided = Array.isArray(providedRaw) ? providedRaw[0] : providedRaw;
  if (!provided || !constantTimeEqual(String(provided).trim(), expected)) {
    return {
      ok: false,
      code: "OriginShieldRejected",
      error: "Forbidden: missing or invalid X-AgentNet-Origin-Pull header.",
    };
  }
  return { ok: true };
}

/**
 * Create and bind a dedicated 0600 Unix Domain Socket ingress HTTP server inside a 0700 directory.
 */
export async function createTailnetUdsServer({ socketPath, requestHandler }) {
  const resolvedPath = path.resolve(expandHome(socketPath));
  const maxBytes = process.platform === "darwin" ? 103 : 107;
  const pathBytes = Buffer.byteLength(resolvedPath, "utf8");
  if (pathBytes > maxBytes) {
    throw new Error(
      `Tailnet UDS path "${resolvedPath}" is ${pathBytes} bytes, exceeding the ${maxBytes}-byte OS sun_path limit. Pass a shorter --tailnet-socket path (e.g. /private/tmp/agentnet-ts.sock).`,
    );
  }

  await ensurePrivateDir(path.dirname(resolvedPath));
  await unlink(resolvedPath).catch((err) => {
    if (err && err.code !== "ENOENT") throw err;
  });

  const udsServer = http.createServer(requestHandler);
  await new Promise((resolve, reject) => {
    udsServer.once("error", reject);
    udsServer.listen(resolvedPath, () => {
      udsServer.off("error", reject);
      resolve();
    });
  });

  try {
    await chmod(resolvedPath, 0o600);
  } catch (err) {
    udsServer.closeAllConnections?.();
    await new Promise((resolve) => udsServer.close(() => resolve()));
    await unlink(resolvedPath).catch(() => {});
    throw err;
  }

  return {
    server: udsServer,
    socketPath: resolvedPath,
    async close() {
      udsServer.closeAllConnections?.();
      await new Promise((resolve) => udsServer.close(() => resolve()));
      await unlink(resolvedPath).catch(() => {});
    },
  };
}

/**
 * Resolve Tailscale peer identity via `tailscale whois --json <remoteAddr>` with a 60s in-memory LRU cache.
 */
export async function resolveTailscaleWhois(
  remoteAddr,
  env = process.env,
  {
    ttlMs = DEFAULT_WHOIS_TTL_MS,
    maxEntries = DEFAULT_WHOIS_MAX_ENTRIES,
    timeoutMs = 2500,
    binPath = null,
    execFn = null,
    nowFn = Date.now,
  } = {},
) {
  const addr = String(remoteAddr || "").trim();
  if (!addr) {
    return { ok: false, login: null, name: null, node: null, cached: false, error: "Empty remoteAddr" };
  }

  const now = nowFn();
  const cachedEntry = whoisCache.get(addr);
  if (cachedEntry) {
    if (now < cachedEntry.expiresAt) {
      whoisCache.delete(addr);
      whoisCache.set(addr, cachedEntry);
      return { ...cachedEntry.value, cached: true };
    }
    whoisCache.delete(addr);
  }

  const bin = binPath || findTailscaleBinary({ env });
  if (!bin && !execFn) {
    return {
      ok: false,
      login: null,
      name: null,
      node: null,
      cached: false,
      error: "Tailscale CLI not found",
    };
  }

  let stdout = "";
  try {
    if (execFn) {
      const res = await execFn(bin || "tailscale", ["whois", "--json", addr], { timeoutMs, env });
      if (typeof res === "string") {
        stdout = res;
      } else if (res && typeof res === "object") {
        if (res.error) throw res.error;
        if (typeof res.status === "number" && res.status !== 0) {
          throw new Error((res.stderr || res.stdout || `exit ${res.status}`).trim());
        }
        stdout = String(res.stdout || "");
      }
    } else {
      const res = await execFileAsync(bin, ["whois", "--json", addr], {
        encoding: "utf8",
        timeout: timeoutMs,
        env,
      });
      stdout = String(res.stdout || "");
    }
  } catch (err) {
    return {
      ok: false,
      login: null,
      name: null,
      node: null,
      cached: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(stdout || "{}");
  } catch (err) {
    return {
      ok: false,
      login: null,
      name: null,
      node: null,
      cached: false,
      error: `Invalid tailscale whois JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const login = String(parsed?.UserProfile?.LoginName || "").trim() || null;
  const name = String(parsed?.UserProfile?.DisplayName || "").trim() || null;
  const node =
    String(parsed?.Node?.Name || parsed?.Node?.ComputedName || "")
      .replace(/\.$/, "")
      .trim() || null;

  const value = { ok: true, login, name, node, raw: parsed };
  const cap = Math.max(1, Number(maxEntries) || DEFAULT_WHOIS_MAX_ENTRIES);
  if (whoisCache.size >= cap) {
    const oldestKey = whoisCache.keys().next().value;
    if (oldestKey !== undefined) whoisCache.delete(oldestKey);
  }
  whoisCache.set(addr, {
    expiresAt: now + Math.max(0, Number(ttlMs) || DEFAULT_WHOIS_TTL_MS),
    value,
  });

  return { ...value, cached: false };
}
