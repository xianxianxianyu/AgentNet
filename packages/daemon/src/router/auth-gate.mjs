import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, readFile } from "node:fs/promises";

import { TOKEN_PREFIXES } from "../../../protocol/src/index.mjs";
import {
  extractForwardedClientIp,
  isLoopbackAddress,
  isTailnetIngressSocket,
  isTailnetIp,
  resolveTailscaleWhois,
} from "./network-ingress.mjs";
import { createHttpError, ensurePrivateDir, writeFileAtomic } from "./router-store.mjs";

export function sha256Hex(value) {
  return createHash("sha256").update(String(value), "utf8").digest("hex");
}

function sha256Buf(value) {
  return createHash("sha256").update(String(value), "utf8").digest();
}

/**
 * Constant-time string comparison using fixed-width SHA-256 digests so lengths never leak.
 */
export function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  return timingSafeEqual(sha256Buf(a), sha256Buf(b));
}

export function constantTimeHexEqual(hexA, hexB) {
  if (typeof hexA !== "string" || typeof hexB !== "string") return false;
  if (hexA.length !== 64 || hexB.length !== 64) return false;
  try {
    const bufA = Buffer.from(hexA, "hex");
    const bufB = Buffer.from(hexB, "hex");
    if (bufA.length !== 32 || bufB.length !== 32) return false;
    return timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

export function generateAdminToken() {
  return `${TOKEN_PREFIXES.ADMIN}${randomBytes(24).toString("hex")}`;
}

export function generateTailnetIngressSecret() {
  return randomBytes(32).toString("hex");
}

export function generateAgentToken(agentId) {
  const secret = randomBytes(24).toString("hex");
  const token = `${TOKEN_PREFIXES.AGENT}${agentId}_${secret}`;
  return {
    token,
    sha256: sha256Hex(token),
    prefix: `${TOKEN_PREFIXES.AGENT}${agentId}_${secret.slice(0, 6)}...`,
  };
}

function extractBearerToken(req) {
  const raw = String(req?.headers?.authorization || "").trim();
  if (!raw) return "";
  const match = raw.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

function extractQueryToken(req) {
  try {
    const u = new URL(String(req?.url || "/"), "http://127.0.0.1");
    return String(u.searchParams.get("token") || "").trim();
  } catch {
    return "";
  }
}

function parseHostHeaderHostname(hostHeader) {
  const first = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;
  const raw = String(first || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  if (!raw) return "";
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    return end >= 0 ? raw.slice(0, end + 1) : raw;
  }
  return raw.split(":")[0];
}

function assertTailnetBrowserCsrf(req) {
  const secFetchSite = String(req?.headers?.["sec-fetch-site"] || "").trim().toLowerCase();
  if (secFetchSite === "cross-site") {
    throw createHttpError(403, "Forbidden: cross-site Tailnet request rejected.", {
      code: "CrossOriginForbidden",
      fix: "Access Dashboard directly from your Tailnet Serve HTTPS origin.",
    });
  }

  const rawOrigin = req?.headers?.origin;
  const originHeader = String(Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin || "").trim();
  if (!originHeader) return;

  if (originHeader.toLowerCase() === "null") {
    throw createHttpError(403, "Forbidden: null Origin rejected on Tailnet ingress.", {
      code: "CrossOriginForbidden",
    });
  }

  let originHost = "";
  try {
    const parsedOrigin = new URL(originHeader);
    if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") {
      throw new Error("Invalid protocol");
    }
    originHost = parsedOrigin.hostname.toLowerCase();
  } catch {
    throw createHttpError(403, `Forbidden: invalid Origin header (${originHeader}).`, {
      code: "CrossOriginForbidden",
    });
  }

  const rawHost = req?.headers?.["x-forwarded-host"] || req?.headers?.host || "";
  const targetHost = parseHostHeaderHostname(rawHost);
  if (!originHost || !targetHost || originHost !== targetHost) {
    throw createHttpError(
      403,
      `Forbidden: cross-origin Tailnet request rejected (${originHeader}).`,
      {
        code: "CrossOriginForbidden",
        fix: "Access Dashboard directly from your Tailnet Serve HTTPS origin.",
      },
    );
  }
}

function hasSpoofedTailscaleHeader(req) {
  if (!req?.headers) return false;
  return Boolean(
    req.headers["tailscale-user-login"] ||
      req.headers["tailscale-user-name"] ||
      req.headers["tailscale-user-profile-pic"],
  );
}

function normalizeTrustedUsers(trustedTailnetUsers) {
  if (Array.isArray(trustedTailnetUsers)) {
    return trustedTailnetUsers.map((u) => String(u || "").trim()).filter(Boolean);
  }
  if (typeof trustedTailnetUsers === "string") {
    return trustedTailnetUsers
      .split(",")
      .map((u) => u.trim())
      .filter(Boolean);
  }
  return [];
}

function parseExactOrigin(rawUrl) {
  const raw = String(rawUrl || "").trim();
  if (!raw || raw === "null") return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.origin.toLowerCase();
  } catch {
    return null;
  }
}

export function evaluateLoopbackSameOriginUi(req, authCtx = null) {
  const ctx = authCtx || req?._agentnetAuthCtx;
  const port = Number(ctx?.daemonPort || 0);
  if (!ctx || !Number.isInteger(port) || port <= 0) {
    return { ok: false, forbidden: false, reason: "MissingLoopbackContext" };
  }
  if (ctx.lanGuardActive || ctx.isEdge || ctx.isTailnet || ctx.originPullRequired) {
    return { ok: false, forbidden: false, reason: "NonLoopbackOrGuardedIngress" };
  }
  if (!isLoopbackAddress(req?.socket?.remoteAddress)) {
    return { ok: false, forbidden: false, reason: "NonLoopbackSocket" };
  }

  const allowedOrigins = new Set([
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    `http://[::1]:${port}`,
  ]);
  const allowedHosts = new Set([
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `[::1]:${port}`,
  ]);
  if (port === 80) {
    allowedOrigins.add("http://127.0.0.1");
    allowedOrigins.add("http://localhost");
    allowedOrigins.add("http://[::1]");
    allowedHosts.add("127.0.0.1");
    allowedHosts.add("localhost");
    allowedHosts.add("[::1]");
  }

  const hostHeader = String(req?.headers?.host || "").trim().toLowerCase();
  const isSubdomainLocalhost =
    port === 80
      ? /^[a-z0-9-]+\.localhost$/.test(hostHeader)
      : new RegExp(`^[a-z0-9-]+\\.localhost:${port}$`).test(hostHeader);
  if (isSubdomainLocalhost) {
    allowedHosts.add(hostHeader);
    allowedOrigins.add(`http://${hostHeader}`);
  }
  if (hostHeader && !allowedHosts.has(hostHeader)) {
    return { ok: false, forbidden: true, reason: "HostHeaderRejected" };
  }

  const originHeader = String(req?.headers?.origin || "").trim();
  if (originHeader) {
    const parsedOrigin = parseExactOrigin(originHeader);
    if (!parsedOrigin || !allowedOrigins.has(parsedOrigin)) {
      return { ok: false, forbidden: true, reason: "CrossOriginForbidden" };
    }
    if (isSubdomainLocalhost && parsedOrigin !== `http://${hostHeader}`) {
      return { ok: false, forbidden: true, reason: "CrossOriginForbidden" };
    }
  }

  const secFetchSite = String(req?.headers?.["sec-fetch-site"] || "").trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin") {
    return { ok: false, forbidden: true, reason: "CrossSiteFetchForbidden" };
  }

  const refererHeader = String(req?.headers?.referer || "").trim();
  if (!originHeader && refererHeader) {
    const parsedReferer = parseExactOrigin(refererHeader);
    if (!parsedReferer || !allowedOrigins.has(parsedReferer)) {
      return { ok: false, forbidden: true, reason: "CrossOriginForbidden" };
    }
    if (isSubdomainLocalhost && parsedReferer !== `http://${hostHeader}`) {
      return { ok: false, forbidden: true, reason: "CrossOriginForbidden" };
    }
  }

  const uiHeader = String(req?.headers?.["x-agentnet-ui"] || "").trim();
  if (uiHeader !== "1") {
    return { ok: false, forbidden: false, reason: "MissingUiHeader" };
  }

  if (!originHeader && !refererHeader) {
    return { ok: false, forbidden: false, reason: "MissingSameOriginHeader" };
  }

  return { ok: true, via: "loopback_same_origin_ui" };
}

export class AuthGate {
  constructor({
    store,
    daemonToken = "",
    hubToken = "",
    trustedTailnetUsers = [],
    whoisResolver = null,
  }) {
    this.store = store;
    this.daemonToken = String(daemonToken || hubToken || "").trim();
    this.trustedTailnetUsers = normalizeTrustedUsers(trustedTailnetUsers);
    this.whoisResolver = typeof whoisResolver === "function" ? whoisResolver : null;
    this.adminToken = "";
    this.tailnetIngressSecret = "";
  }

  setTailnetSocketPath(socketPath) {
    this.store.setTailnetSocketPath(socketPath);
  }

  async init() {
    await ensurePrivateDir(this.store.routerDir);
    let existing = "";
    try {
      existing = (await readFile(this.store.adminTokenPath, "utf8")).trim();
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }

    if (existing) {
      this.adminToken = existing;
      try {
        await chmod(this.store.adminTokenPath, 0o600);
      } catch {
        // ignore
      }
    } else {
      this.adminToken = generateAdminToken();
      await writeFileAtomic(this.store.adminTokenPath, `${this.adminToken}\n`, { mode: 0o600 });
    }

    let existingSecret = "";
    try {
      existingSecret = (await readFile(this.store.tailnetIngressSecretPath, "utf8")).trim();
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }

    if (existingSecret) {
      this.tailnetIngressSecret = existingSecret;
      try {
        await chmod(this.store.tailnetIngressSecretPath, 0o600);
      } catch {
        // ignore
      }
    } else {
      this.tailnetIngressSecret = generateTailnetIngressSecret();
      await writeFileAtomic(
        this.store.tailnetIngressSecretPath,
        `${this.tailnetIngressSecret}\n`,
        { mode: 0o600 },
      );
    }

    return this.adminToken;
  }

  getAdminToken() {
    return this.adminToken;
  }

  getTailnetIngressSecret() {
    return this.tailnetIngressSecret;
  }

  async authenticate(req, opts = {}) {
    const authCtx = opts?.authCtx || req?._agentnetAuthCtx || null;
    const isTailnetUds = isTailnetIngressSocket(req, this.store.tailnetSocketPath);
    const isTailnetSecretPath = Boolean(authCtx?.isTailnet);
    const isTailnetIngress = isTailnetUds || isTailnetSecretPath;
    const spoofedTailscale = hasSpoofedTailscaleHeader(req) && !isTailnetIngress;
    let bearer = extractBearerToken(req);
    if (!bearer && opts?.allowQueryToken) {
      bearer = extractQueryToken(req);
    }

    if (!bearer) {
      if (isTailnetIngress) {
        assertTailnetBrowserCsrf(req);
        let login = String(req?.headers?.["tailscale-user-login"] || "").trim();
        if (!login) {
          const forwardedIp = extractForwardedClientIp(req);
          if (forwardedIp && isTailnetIp(forwardedIp)) {
            const resolver = this.whoisResolver || resolveTailscaleWhois;
            try {
              const whois = await resolver(forwardedIp);
              if (typeof whois === "string") {
                login = whois.trim();
              } else if (whois && typeof whois === "object" && whois.ok !== false && whois.login) {
                login = String(whois.login).trim();
              }
            } catch {
              // ignore whois lookup failure and fail closed below
            }
          }
        }
        if (!login) {
          throw createHttpError(401, "Unauthorized: unable to resolve Tailnet user identity.", {
            code: "TailnetIdentityUnavailable",
            fix: "Access via Tailscale Serve with Tailscale-User-Login or authenticate with a Bearer token.",
          });
        }
        if (this.trustedTailnetUsers.length > 0) {
          const allowed = this.trustedTailnetUsers.some(
            (u) => u.toLowerCase() === login.toLowerCase(),
          );
          if (!allowed) {
            throw createHttpError(
              403,
              `Forbidden: Tailnet user "${login}" is not in trustedTailnetUsers.`,
              {
                code: "TailnetUserNotAllowed",
                fix: "Add this Tailscale login to --trusted-tailnet-users or authenticate with a Bearer token.",
              },
            );
          }
        }
        return {
          role: "tailnet-user",
          agentId: "owner",
          login,
          isAdmin: true,
          via: isTailnetUds ? "tailnet_uds" : "tailnet_serve",
          tokenSource: isTailnetUds ? "tailnet-uds" : "tailnet-serve",
        };
      }
      if (spoofedTailscale) {
        throw createHttpError(
          401,
          "Unauthorized: Tailscale-User-Login header is not trusted on localhost TCP without a valid Bearer token.",
          {
            code: "TailscaleHeaderRejected",
            fix: "Authenticate with Authorization: Bearer <admin.token | an_agt_* token>.",
          },
        );
      }
      const uiCheck = evaluateLoopbackSameOriginUi(req, authCtx);
      if (uiCheck.forbidden) {
        throw createHttpError(
          403,
          `Forbidden: cross-origin or invalid same-origin UI request (${uiCheck.reason}).`,
          {
            code: "CrossOriginForbidden",
            fix: "Access Dashboard directly from http://127.0.0.1:<port>/ or pass a valid Authorization: Bearer token.",
          },
        );
      }
      if (uiCheck.ok) {
        return {
          role: "admin",
          agentId: "owner",
          isAdmin: true,
          via: "loopback_same_origin_ui",
          tokenSource: "loopback_same_origin_ui",
        };
      }
      throw createHttpError(401, "Unauthorized: missing Authorization Bearer token.", {
        code: "Unauthorized",
        fix: "Pass Authorization: Bearer <token> from $AGENTNET_HOME/router/admin.token or $AGENTNET_HOME/agents/<id>/token.",
      });
    }

    if (bearer.startsWith(TOKEN_PREFIXES.TENANT) || bearer.startsWith("moyu_pub_")) {
      throw createHttpError(
        403,
        "Forbidden: external tenant tokens (an_pub_*) cannot access internal router or agent endpoints.",
        {
          code: "TenantScopeForbidden",
          fix: "External tenant tokens are only accepted on GET /api/published and POST /api/published/:slug/invoke.",
        },
      );
    }

    // 1. Check admin.token or configured AGENTNET_DAEMON_TOKEN
    if (this.adminToken && constantTimeEqual(bearer, this.adminToken)) {
      return {
        role: "admin",
        agentId: "owner",
        isAdmin: true,
        tokenSource: "admin.token",
      };
    }
    if (this.daemonToken && constantTimeEqual(bearer, this.daemonToken)) {
      return {
        role: "admin",
        agentId: "owner",
        isAdmin: true,
        tokenSource: "daemon.token",
      };
    }

    // 2. Check scoped agent tokens against SHA-256 registry (constant-time across entries)
    if (bearer.startsWith(TOKEN_PREFIXES.AGENT) || bearer.startsWith("moyu_agt_")) {
      const providedHash = sha256Hex(bearer);
      const agents = await this.store.listRegisteredAgents();
      let matched = null;
      for (const entry of agents) {
        if (!entry || entry.revoked_at || !entry.token_sha256) continue;
        if (constantTimeHexEqual(providedHash, entry.token_sha256)) {
          matched = entry;
        }
      }
      if (matched) {
        return {
          role: "agent",
          agentId: matched.agent_id,
          isAdmin: false,
          tokenSource: "agent.token",
        };
      }
    }

    throw createHttpError(401, "Unauthorized: invalid or revoked Bearer token.", {
      code: "Unauthorized",
      fix: "Verify your token matches $AGENTNET_HOME/router/admin.token or $AGENTNET_HOME/agents/<id>/token.",
    });
  }

  requireAdmin(principal) {
    if (!principal?.isAdmin) {
      throw createHttpError(
        403,
        `Forbidden: admin privileges required (caller is "${principal?.agentId || "unknown"}").`,
        { code: "AdminRequired" },
      );
    }
  }

  enforceSenderMatch(principal, envelopeFrom) {
    if (!principal) {
      throw createHttpError(401, "Unauthorized", { code: "Unauthorized" });
    }
    if (principal.isAdmin) {
      return envelopeFrom ? String(envelopeFrom).trim() : "owner";
    }
    const claimed = String(envelopeFrom || "").trim();
    if (!claimed || claimed !== principal.agentId) {
      throw createHttpError(
        403,
        `SenderSpoofRejected: scoped token for "${principal.agentId}" cannot send as "${claimed || "(empty)"}".`,
        {
          code: "SenderSpoofRejected",
          fix: `Set envelope.from to "${principal.agentId}" or authenticate with the target agent's own scoped token.`,
        },
      );
    }
    return principal.agentId;
  }

  enforceAgentScope(principal, targetAgentId) {
    if (principal?.isAdmin) return;
    if (!principal || principal.agentId !== targetAgentId) {
      throw createHttpError(
        403,
        `Forbidden: agent "${principal?.agentId || "unknown"}" cannot access resources belonging to "${targetAgentId}".`,
        { code: "AgentScopeViolation" },
      );
    }
  }

  requireAdminOrSelf(principal, targetAgentId = null) {
    if (!principal) {
      throw createHttpError(401, "Unauthorized", { code: "Unauthorized" });
    }
    if (principal.isAdmin) return;
    if (targetAgentId && principal.agentId === targetAgentId) return;
    if (!targetAgentId && principal.agentId) return;
    throw createHttpError(
      403,
      `Forbidden: agent "${principal.agentId || "unknown"}" cannot act for "${targetAgentId || "owner"}".`,
      { code: "AgentScopeViolation" },
    );
  }
}
