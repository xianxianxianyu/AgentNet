import { spawnSync } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync, statSync } from "node:fs";
import path from "node:path";

import { DEFAULT_PORT, ENV_VARS } from "../../protocol/src/index.mjs";

export const MACOS_TAILSCALE_APP_BIN = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

function isExecutableFile(candidate, pathExists = existsSync) {
  if (!candidate || !pathExists(candidate)) return false;
  if (pathExists !== existsSync) return true;
  try {
    const st = statSync(candidate);
    if (!st.isFile()) return false;
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Locate the Tailscale CLI binary on PATH or standard macOS app bundle location.
 */
export function findTailscaleBinary({
  env = process.env,
  platform = process.platform,
  pathExists = existsSync,
} = {}) {
  const override = String(env[ENV_VARS.TAILSCALE_BIN] || env.MOYU_TAILSCALE_BIN || "").trim();
  if (override && isExecutableFile(override, pathExists)) {
    return override;
  }

  const exeName = platform === "win32" ? "tailscale.exe" : "tailscale";
  const rawPath = String(env.PATH || "");
  const dirs = rawPath.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, exeName);
    if (isExecutableFile(candidate, pathExists)) {
      return candidate;
    }
  }

  if (platform === "darwin") {
    const fallbacks = [
      MACOS_TAILSCALE_APP_BIN,
      "/opt/homebrew/bin/tailscale",
      "/usr/local/bin/tailscale",
    ];
    for (const candidate of fallbacks) {
      if (isExecutableFile(candidate, pathExists)) {
        return candidate;
      }
    }
  }

  return null;
}

/**
 * Query `tailscale status --json` using the detected Tailscale binary.
 */
export function getTailscaleStatus(binPath = findTailscaleBinary(), { timeoutMs = 2500 } = {}) {
  if (!binPath) {
    return { available: false, binPath: null, dnsName: null, error: "Tailscale CLI not found" };
  }
  const res = spawnSync(binPath, ["status", "--json"], {
    encoding: "utf8",
    timeout: timeoutMs,
  });
  if (res.error || res.status !== 0) {
    return {
      available: false,
      binPath,
      dnsName: null,
      error: res.error?.message || (res.stderr || res.stdout || "").trim() || `exit ${res.status}`,
    };
  }
  let dnsName = null;
  try {
    const parsed = JSON.parse(res.stdout || "{}");
    const raw = String(parsed?.Self?.DNSName || "").replace(/\.$/, "").trim();
    if (raw) dnsName = raw;
  } catch {
    // ignore JSON parse issues
  }
  return { available: true, binPath, dnsName, error: null };
}

/**
 * Parse `tailscale serve status` output to find the active HTTPS origin serving `targetPort`.
 */
export function parseTailscaleServeUrl(serveOutput, targetPort = DEFAULT_PORT) {
  const text = String(serveOutput || "").trim();
  if (!text || /No serve config/i.test(text)) {
    return null;
  }

  const portStr = String(targetPort);
  const proxyPattern = new RegExp(
    `proxy\\s+https?://(?:127\\.0\\.0\\.1|localhost|0\\.0\\.0\\.0|\\[::1\\]):${portStr}(?:[/?#\\s]|$)`,
    "i",
  );
  const lines = text.split(/\r?\n/);

  let currentOrigin = null;
  let originMatchingPort = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      currentOrigin = null;
      continue;
    }
    const headerMatch = line.match(/^(https:\/\/[A-Za-z0-9.\-:\[\]]+)/i);
    if (headerMatch) {
      currentOrigin = headerMatch[1].replace(/\/+$/, "");
      if (currentOrigin.endsWith(`:${portStr}`)) {
        originMatchingPort = currentOrigin;
      }
      continue;
    }
    if (currentOrigin && proxyPattern.test(line)) {
      return currentOrigin;
    }
  }

  return originMatchingPort;
}

/**
 * Query `tailscale serve status` and return raw text + detected HTTPS URL for `port`.
 */
export function getTailscaleServeStatus(
  binPath = findTailscaleBinary(),
  port = DEFAULT_PORT,
  { timeoutMs = 2500 } = {},
) {
  if (!binPath) {
    return { available: false, binPath: null, raw: "", tailscaleUrl: null };
  }
  const res = spawnSync(binPath, ["serve", "status"], {
    encoding: "utf8",
    timeout: timeoutMs,
  });
  if (res.error || res.status !== 0) {
    return {
      available: false,
      binPath,
      raw: (res.stderr || res.stdout || "").trim(),
      tailscaleUrl: null,
    };
  }
  const raw = (res.stdout || "").trim();
  const tailscaleUrl = parseTailscaleServeUrl(raw, port);
  return { available: true, binPath, raw, tailscaleUrl };
}
