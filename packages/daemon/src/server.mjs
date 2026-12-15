import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  DEFAULT_PUBLIC_DOMAIN,
  ENV_VARS,
  TOKEN_PREFIXES,
  expandHome,
  parseSubdomainAgent,
  resolveAgentNetHome,
} from "../../protocol/src/index.mjs";
import { getDaemonCapabilities } from "./capabilities.mjs";
import { constantTimeEqual } from "./router/auth-gate.mjs";
import { createAgentRouter } from "./router/index.mjs";
import {
  createTailnetUdsServer,
  isLoopbackAddress,
  isLoopbackHost,
  isTailnetIngressSocket,
  verifyOriginPullHeader,
} from "./router/network-ingress.mjs";
import { getTailscaleServeStatus } from "./tailscale.mjs";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "../../..");

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(body);
}

function sendError(res, err) {
  const status = Number(err?.statusCode || err?.status) || 500;
  const code = err?.code || (status === 404 ? "NotFound" : "InternalError");
  const payload = {
    ok: false,
    code,
    error: err?.message || "Internal server error",
  };
  if (err?.details && typeof err.details === "object") {
    payload.details = err.details;
  }
  sendJson(res, status, payload);
}

function parseBearerToken(req) {
  const raw = String(req?.headers?.authorization || "").trim();
  if (!raw.toLowerCase().startsWith("bearer ")) return "";
  return raw.slice(7).trim();
}

function isPubBearer(req) {
  const token = parseBearerToken(req);
  if (!token) return false;
  return token.startsWith(TOKEN_PREFIXES.TENANT) || token.startsWith("moyu_pub_");
}

function isAgentBearer(token) {
  return Boolean(token) && (token.startsWith(TOKEN_PREFIXES.AGENT) || token.startsWith("moyu_agt_"));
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

function isAllowedPublishedRoute(method, urlPath) {
  const m = String(method || "GET").toUpperCase();
  const stripped = urlPath.replace(/^\/agents\/[^/]+(?=\/)/, "");
  if (m === "GET" && (stripped === "/api/published" || stripped === "/profile" || stripped === "/api/profile")) return true;
  if (
    m === "POST" &&
    (/^\/api\/published\/[^/]+\/invoke$/.test(urlPath) ||
      stripped === "/v1/triggers" ||
      stripped === "/api/v1/triggers")
  ) {
    return true;
  }
  if (m === "GET" && (/^\/v1\/threads\/[^/]+$/.test(stripped) || /^\/api\/v1\/threads\/[^/]+$/.test(stripped))) {
    return true;
  }
  return false;
}

function resolveStaticFile(distDir, pathname) {
  const normalized = decodeURIComponent(pathname || "/");
  const rel = normalized === "/" ? "index.html" : normalized.replace(/^\/+/, "");
  const resolvedRoot = path.resolve(distDir);
  const candidate = path.resolve(resolvedRoot, rel);
  if (candidate !== resolvedRoot && !candidate.startsWith(resolvedRoot + path.sep)) {
    return { status: 403 };
  }
  if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
    return { status: 200, filePath: candidate };
  }
  const hasExt = Boolean(path.extname(path.basename(rel)));
  if (!hasExt) {
    const indexPath = path.join(resolvedRoot, "index.html");
    if (fs.existsSync(indexPath) && fs.statSync(indexPath).isFile()) {
      return { status: 200, filePath: indexPath };
    }
    return { status: 503, missingIndex: true };
  }
  return { status: 404 };
}

function serveStaticFile(res, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || "application/octet-stream";
  const body = fs.readFileSync(filePath);
  res.writeHead(200, {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

async function readSettingsJsonBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (statusCode, code, message) => {
      if (settled) return;
      settled = true;
      const err = new Error(message);
      err.statusCode = statusCode;
      err.code = code;
      reject(err);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        fail(413, "PayloadTooLarge", `Request body exceeded ${maxBytes} bytes limit.`);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          fail(400, "InvalidJson", "Expected JSON object body.");
          return;
        }
        resolve(parsed);
      } catch {
        fail(400, "InvalidJson", "Invalid JSON body.");
      }
    });
    req.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

/**
 * Start the standalone AgentNet HTTP + optional Tailnet UDS daemon server.
 */
export async function createDaemonServer(options = {}) {
  const agentnetHome = resolveAgentNetHome(
    options.agentnetHome || options.home || process.env[ENV_VARS.HOME]
  );
  const rawDshHome = options.dshHome ?? process.env[ENV_VARS.DSH_HOME] ?? process.env.DSH_HOME ?? "";
  const dshHome = rawDshHome ? expandHome(rawDshHome) : "";
  const repoRoot = path.resolve(options.repoRoot || DEFAULT_REPO_ROOT);
  const dashboardDistDir = path.resolve(
    options.dashboardDistDir ||
      options.uiDistDir ||
      path.join(repoRoot, "packages", "dashboard", "dist")
  );
  const noUi = Boolean(options.noUi);
  const bindLan = Boolean(options.bindLan);
  const requestedHost = String(
    options.host || (bindLan ? "0.0.0.0" : process.env[ENV_VARS.HOST] || DEFAULT_HOST)
  ).trim();
  const host = bindLan && isLoopbackHost(requestedHost) ? "0.0.0.0" : requestedHost;
  const requestedPort =
    options.port !== undefined && options.port !== null
      ? Number(options.port)
      : Number(process.env[ENV_VARS.PORT] || DEFAULT_PORT);

  const lanGuardActive = !isLoopbackHost(host);
  const daemonToken = String(
    options.token ??
      options.daemonToken ??
      options.adminToken ??
      process.env.AGENTNET_DAEMON_TOKEN ??
      process.env.AGENTNET_ADMIN_TOKEN ??
      process.env[ENV_VARS.TOKEN] ??
      ""
  ).trim();

  const originPullSecret = String(
    options.originPullSecret ?? process.env[ENV_VARS.ORIGIN_PULL_SECRET] ?? ""
  ).trim();
  const originPullRequired =
    options.originPullRequired !== undefined
      ? Boolean(options.originPullRequired)
      : process.env.AGENTNET_ORIGIN_PULL_REQUIRED === "1" ||
        process.env.AGENTNET_ORIGIN_PULL_REQUIRED === "true";

  const rawTailnetSocket =
    options.tailnetSocketPath !== undefined
      ? String(options.tailnetSocketPath || "").trim()
      : String(process.env.AGENTNET_TAILNET_SOCKET || "").trim();
  const tailnetSocketPath =
    rawTailnetSocket && rawTailnetSocket.toLowerCase() !== "off"
      ? expandHome(rawTailnetSocket)
      : options.enableTailnetSocket
      ? path.join(agentnetHome, "run", "tailnet.sock")
      : "";

  const trustedTailnetUsers = Array.isArray(options.trustedTailnetUsers)
    ? options.trustedTailnetUsers
    : String(process.env[ENV_VARS.TRUSTED_TAILNET_USERS] || "")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);

  const sseClients = new Set();
  const broadcast = (eventOrPayload, maybeData = undefined) => {
    let payloadObj;
    if (eventOrPayload && typeof eventOrPayload === "object" && !Array.isArray(eventOrPayload)) {
      payloadObj = eventOrPayload;
    } else {
      const base =
        maybeData && typeof maybeData === "object" && !Array.isArray(maybeData)
          ? maybeData
          : { data: maybeData };
      payloadObj = {
        type: String(eventOrPayload || "message"),
        ...base,
      };
    }
    const line = `data: ${JSON.stringify(payloadObj)}\n\n`;
    for (const client of sseClients) {
      if (client.writableEnded) {
        sseClients.delete(client);
        continue;
      }
      try {
        client.write(line);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  const agentRouter = createAgentRouter({
    agentnetHome,
    moyuHome: options.moyuHome || null,
    dshHome: dshHome || null,
    repoRoot,
    daemonToken,
    broadcast,
    tailnetSocketPath,
    trustedTailnetUsers,
    whoisResolver: options.whoisResolver || null,
    nodeId: options.nodeId || process.env[ENV_VARS.NODE_ID] || "",
  });

  await agentRouter.init();

  async function isVerifiedInternalRunner(req) {
    if (!isLoopbackAddress(req.socket?.remoteAddress)) return false;
    const token = parseBearerToken(req);
    if (!isAgentBearer(token)) return false;
    try {
      const actor = await agentRouter.authGate.authenticate(req, { require: true });
      return actor?.role === "agent" && Boolean(actor?.agentId);
    } catch {
      return false;
    }
  }

  async function verifyConsoleAccess(req, { isTailnet, allowQueryToken = false }) {
    const secFetchSite = String(req.headers?.["sec-fetch-site"] || "").trim().toLowerCase();
    if (secFetchSite === "cross-site") {
      const err = new Error("Cross-site console request rejected");
      err.statusCode = 403;
      err.code = "CrossOriginForbidden";
      throw err;
    }

    const rawOrigin = req.headers?.origin;
    const originHeader = String(Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin || "").trim();
    if (originHeader) {
      if (originHeader.toLowerCase() === "null") {
        const err = new Error("Cross-origin request rejected from null Origin");
        err.statusCode = 403;
        err.code = "CrossOriginForbidden";
        throw err;
      }
      let originUrl;
      let originHost = "";
      try {
        originUrl = new URL(originHeader);
        if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") {
          throw new Error("Invalid protocol");
        }
        originHost = originUrl.hostname.toLowerCase();
      } catch {
        const err = new Error(`Cross-origin request rejected from ${originHeader}`);
        err.statusCode = 403;
        err.code = "CrossOriginForbidden";
        throw err;
      }

      if (isTailnet) {
        const targetHost = parseHostHeaderHostname(req.headers?.["x-forwarded-host"] || req.headers?.host);
        if (!originHost || !targetHost || originHost !== targetHost) {
          const err = new Error(`Cross-origin request rejected from ${originHeader}`);
          err.statusCode = 403;
          err.code = "CrossOriginForbidden";
          throw err;
        }
      } else {
        const reqHost = parseHostHeaderHostname(req.headers?.host);
        const originPort = originUrl.port || (originUrl.protocol === "https:" ? "443" : "80");
        if (isLoopbackHost(originHost) && Number(originPort) !== actualPort) {
          const err = new Error(`Cross-origin request rejected from ${originHeader}`);
          err.statusCode = 403;
          err.code = "CrossOriginForbidden";
          throw err;
        }
        if (!isLoopbackHost(originHost) && originHost !== reqHost) {
          const err = new Error(`Cross-origin request rejected from ${originHeader}`);
          err.statusCode = 403;
          err.code = "CrossOriginForbidden";
          throw err;
        }
      }
    }

    if (isTailnet) {
      return await agentRouter.authGate.authenticate(req, { require: true, allowQueryToken });
    }
    if (lanGuardActive) {
      const actor = await agentRouter.authGate.authenticate(req, { require: true, allowQueryToken });
      if (actor?.role !== "admin") {
        const err = new Error("Admin bearer token required on LAN interface");
        err.statusCode = 403;
        err.code = "AdminRequired";
        throw err;
      }
      return actor;
    }
    try {
      return await agentRouter.authGate.authenticate(req, { require: true, allowQueryToken });
    } catch (err) {
      if (err?.code === "CrossOriginForbidden" || err?.code === "TailscaleHeaderRejected") {
        throw err;
      }
      return null;
    }
  }

  function handleSse(req, res) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(
      `retry: 3000\ndata: ${JSON.stringify({
        type: "connected",
        ok: true,
        service: "agentnetd",
        time: new Date().toISOString(),
      })}\n\n`
    );
    sseClients.add(res);
    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        clearInterval(heartbeat);
        sseClients.delete(res);
        return;
      }
      try {
        res.write(": ping\n\n");
      } catch {
        clearInterval(heartbeat);
        sseClients.delete(res);
      }
    }, 25000);
    if (typeof heartbeat.unref === "function") heartbeat.unref();
    res._agentnetHeartbeat = heartbeat;
    req.on("close", () => {
      clearInterval(heartbeat);
      sseClients.delete(res);
    });
  }

  let actualPort = requestedPort;
  let actualTailnetSocketPath = "";

  const handleRequest = async (req, res) => {
    try {
      const parsedUrl = new URL(req.url || "/", `http://${req.headers?.host || "127.0.0.1"}`);
      let urlPath = parsedUrl.pathname;
      const method = String(req.method || "GET").toUpperCase();
      const isTailnetUds = isTailnetIngressSocket(req, actualTailnetSocketPath || tailnetSocketPath);
      let tailnetSecretMatched = false;

      if (urlPath === "/_ts" || urlPath.startsWith("/_ts/")) {
        const afterPrefix = urlPath.startsWith("/_ts/") ? urlPath.slice(5) : "";
        const slashIdx = afterPrefix.indexOf("/");
        const providedSegment = slashIdx === -1 ? afterPrefix : afterPrefix.slice(0, slashIdx);
        const expectedSecret = agentRouter.authGate.getTailnetIngressSecret();
        const isTrustedLoopback = isLoopbackAddress(req.socket?.remoteAddress);
        const secretValid =
          isTrustedLoopback &&
          Boolean(expectedSecret) &&
          Boolean(providedSegment) &&
          constantTimeEqual(providedSegment, expectedSecret);

        if (!secretValid) {
          sendJson(res, 403, {
            ok: false,
            code: "TailnetIngressRejected",
            error: "Forbidden: invalid Tailnet ingress token path.",
          });
          return;
        }

        tailnetSecretMatched = true;
        urlPath =
          slashIdx === -1 ? "/" : afterPrefix.slice(slashIdx).replace(/^\/+/, "/") || "/";
        parsedUrl.pathname = urlPath;
        const rawReqUrl = String(req.url || "/");
        const qIdx = rawReqUrl.indexOf("?");
        const rawQuery = qIdx === -1 ? "" : rawReqUrl.slice(qIdx);
        req.url = `${urlPath}${rawQuery}`;
      }

      const isTailnet = isTailnetUds || tailnetSecretMatched;
      const isEdge = urlPath === "/api/edge" || urlPath.startsWith("/api/edge/");

      if (isEdge) {
        if (originPullSecret && !verifyOriginPullHeader(req, originPullSecret).ok) {
          sendJson(res, 403, {
            ok: false,
            code: "OriginShieldRejected",
            error: "Invalid or missing origin-pull secret",
          });
          return;
        }
        const edgeRest = urlPath.slice("/api/edge".length);
        urlPath = !edgeRest || edgeRest === "/" ? "/" : edgeRest.startsWith("/api/") ? edgeRest : `/api${edgeRest}`;
        parsedUrl.pathname = urlPath;
      } else if (originPullRequired && !isTailnet && urlPath !== "/api/health") {
        const directOriginOk = Boolean(
          originPullSecret && verifyOriginPullHeader(req, originPullSecret).ok,
        );
        if (!directOriginOk && !(await isVerifiedInternalRunner(req))) {
          sendJson(res, 403, {
            ok: false,
            code: "OriginShieldRejected",
            error: "Direct ingress disabled when origin-pull is required",
          });
          return;
        }
      }

      const loopbackAutoAuth = Boolean(!lanGuardActive && !originPullRequired && !isTailnet);
      req._agentnetAuthCtx = {
        daemonPort: actualPort,
        lanGuardActive,
        isEdge,
        isTailnet,
        originPullRequired,
      };

      if (urlPath === "/api/health" && method === "GET") {
        sendJson(res, 200, {
          ok: true,
          service: "agentnetd",
          status: "ok",
          port: actualPort,
          host,
          agentnetHome,
          uiEnabled: !noUi,
          tailnetSocketPath: actualTailnetSocketPath || null,
          lanGuarded: lanGuardActive,
          loopbackAutoAuth,
          originShieldEnabled: Boolean(originPullSecret),
          originPullRequired,
          nodeId: agentRouter.peerMesh?.getIdentity?.()?.node_id || null,
          uptimeSec: Math.round(process.uptime()),
        });
        return;
      }

      // Resolve Super Agent addressing from Subdomain Host, /agents/:sa_id/... path, or X-AgentNet-Agent header
      const publicDomain = process.env[ENV_VARS.PUBLIC_DOMAIN] || DEFAULT_PUBLIC_DOMAIN;
      const rawHostHeader = String(req.headers?.["x-forwarded-host"] || req.headers?.host || "")
        .split(",")[0]
        .trim();
      const subAddr = parseSubdomainAgent(rawHostHeader, publicDomain);
      const pathAgentMatch = urlPath.match(/^\/agents\/([^/]+)(?:\/.*)?$/);
      const headerAgent = String(req.headers?.["x-agentnet-agent"] || "").trim();
      const explicitCandidate =
        subAddr?.agentId ||
        (pathAgentMatch ? decodeURIComponent(pathAgentMatch[1]) : "") ||
        headerAgent ||
        "";

      if (explicitCandidate) {
        const resolvedSa = await agentRouter.superAgentRegistry.resolveOrSyncAgent(explicitCandidate);
        if (!resolvedSa) {
          sendJson(res, 404, {
            ok: false,
            code: "UnknownSuperAgent",
            error: `Unknown Super Agent "${explicitCandidate}".`,
          });
          return;
        }
        req.saId = resolvedSa.sa_id;
        req.saScopeExplicit = true;
        req.saSubdomain = subAddr;
      } else {
        const isInboxRoute = urlPath === "/v1/inbox" || urlPath === "/api/v1/inbox";
        req.saId = isInboxRoute ? null : agentRouter.superAgentRegistry.getPrimarySaId();
        req.saScopeExplicit = false;
        req.saSubdomain = null;
      }

      if (isPubBearer(req) && !isAllowedPublishedRoute(method, urlPath)) {
        sendJson(res, 403, {
          ok: false,
          code: "TenantScopeForbidden",
          error: "Published tenant bearer tokens may only access External Delivery Plane or /api/published endpoints",
        });
        return;
      }

      if ((urlPath === "/events" || /^\/workers\/[^/]+\/events$/.test(urlPath)) && method === "GET") {
        sendJson(res, 404, {
          ok: false,
          code: "LegacyEventsRemoved",
          error: "Legacy raw events.jsonl stdout-tee endpoints are retired; use GET /workers/:wid/context and GET /spills/:locator.",
        });
        return;
      }

      if (urlPath === "/api/capabilities" && method === "GET") {
        await verifyConsoleAccess(req, { isTailnet });
        sendJson(res, 200, getDaemonCapabilities());
        return;
      }

      if (urlPath === "/api/events" && method === "GET") {
        await verifyConsoleAccess(req, { isTailnet, allowQueryToken: true });
        handleSse(req, res);
        return;
      }

      if (urlPath === "/api/console/agentnet" && method === "GET") {
        const viewerAuth = await verifyConsoleAccess(req, { isTailnet });
        const snapshot = await agentRouter.getConsoleSnapshot({ loopbackAutoAuth, viewerAuth });
        sendJson(res, 200, {
          ok: true,
          ...snapshot,
        });
        return;
      }

      if (urlPath === "/api/console/agentnet/traces" && method === "GET") {
        await verifyConsoleAccess(req, { isTailnet });
        const limitRaw = parsedUrl.searchParams.get("limit");
        const limit = limitRaw ? Number(limitRaw) : undefined;
        const onlyErrors =
          parsedUrl.searchParams.get("only_errors") === "1" ||
          parsedUrl.searchParams.get("only_errors") === "true" ||
          parsedUrl.searchParams.get("onlyErrors") === "true";
        const result = await agentRouter.getConsoleTraces({ limit, onlyErrors });
        sendJson(res, 200, {
          ok: true,
          ...result,
        });
        return;
      }

      const agentDetailMatch = urlPath.match(/^\/api\/console\/agentnet\/agents\/([^/]+)$/);
      if (agentDetailMatch && method === "GET") {
        await verifyConsoleAccess(req, { isTailnet });
        const agentId = decodeURIComponent(agentDetailMatch[1]);
        const limitRaw = parsedUrl.searchParams.get("limit");
        const msgLimitRaw =
          parsedUrl.searchParams.get("message_limit") || parsedUrl.searchParams.get("messageLimit");
        const detail = await agentRouter.getConsoleAgentDetail(agentId, {
          limit: limitRaw ? Number(limitRaw) : undefined,
          messageLimit: msgLimitRaw ? Number(msgLimitRaw) : undefined,
        });
        sendJson(res, 200, {
          ok: true,
          ...detail,
        });
        return;
      }

      if (
        urlPath === "/profile" ||
        urlPath === "/api/profile" ||
        urlPath === "/node/agents" ||
        urlPath.startsWith("/node/agents/") ||
        urlPath === "/api/node/agents" ||
        urlPath.startsWith("/api/node/agents/") ||
        urlPath.startsWith("/agents/") ||
        urlPath.startsWith("/v1/") ||
        urlPath.startsWith("/api/v1/") ||
        urlPath === "/auth/flows" ||
        urlPath.startsWith("/auth/flows/") ||
        urlPath === "/api/auth/flows" ||
        urlPath.startsWith("/api/auth/flows/") ||
        urlPath === "/workers" ||
        urlPath.startsWith("/workers/") ||
        urlPath.startsWith("/spills/") ||
        urlPath.startsWith("/api/spills/") ||
        urlPath === "/sessions/search" ||
        urlPath === "/api/sessions/search" ||
        urlPath === "/api/router" ||
        urlPath.startsWith("/api/router/") ||
        urlPath === "/api/agents" ||
        urlPath.startsWith("/api/agents/") ||
        urlPath === "/api/published" ||
        urlPath.startsWith("/api/published/") ||
        urlPath === "/api/threads" ||
        urlPath.startsWith("/api/threads/") ||
        urlPath === "/api/workers" ||
        urlPath.startsWith("/api/workers/") ||
        urlPath === "/api/refgraph" ||
        urlPath.startsWith("/api/refgraph/") ||
        urlPath === "/api/watchdog" ||
        urlPath.startsWith("/api/watchdog/") ||
        urlPath === "/api/byom" ||
        urlPath.startsWith("/api/byom/")
      ) {
        const handled = await agentRouter.handleRequest(req, res, parsedUrl, {
          lanGuardActive,
          isTailnetIngress: isTailnet,
        });
        if (!handled && !res.writableEnded) {
          sendJson(res, 404, {
            ok: false,
            code: "NotFound",
            error: `Route not found: ${method} ${urlPath}`,
          });
        }
        return;
      }

      if (urlPath === "/api/settings/switchboard" || urlPath.startsWith("/api/settings/")) {
        await verifyConsoleAccess(req, { isTailnet });
        const principal = await agentRouter.authGate.authenticate(req, {
          authCtx: req._agentnetAuthCtx,
        });
        agentRouter.authGate.requireAdmin(principal);

        if (method === "GET" && urlPath === "/api/settings/switchboard") {
          sendJson(res, 200, await agentRouter.switchboard.getSwitchboardView());
          return;
        }
        if (method === "POST" && urlPath === "/api/settings/providers/probe") {
          const body = await readSettingsJsonBody(req);
          sendJson(res, 200, await agentRouter.switchboard.probeDraft(body));
          return;
        }
        const probeMatch = urlPath.match(/^\/api\/settings\/providers\/([^/]+)\/probe$/);
        if (method === "POST" && probeMatch) {
          const id = decodeURIComponent(probeMatch[1]);
          const body = await readSettingsJsonBody(req);
          sendJson(res, 200, await agentRouter.switchboard.probeSavedProvider(id, body));
          return;
        }
        const providerMatch = urlPath.match(/^\/api\/settings\/providers\/([^/]+)$/);
        if (providerMatch) {
          const id = decodeURIComponent(providerMatch[1]);
          if (method === "PUT") {
            const body = await readSettingsJsonBody(req);
            sendJson(res, 200, await agentRouter.switchboard.upsertProvider(id, body));
            return;
          }
          if (method === "DELETE") {
            const body = await readSettingsJsonBody(req);
            const expectedRevision =
              parsedUrl.searchParams.get("expectedRevision") ?? body.expectedRevision;
            sendJson(
              res,
              200,
              await agentRouter.switchboard.deleteProvider(id, { expectedRevision }),
            );
            return;
          }
        }
        if (method === "PUT" && urlPath === "/api/settings/roles") {
          const body = await readSettingsJsonBody(req);
          sendJson(res, 200, await agentRouter.switchboard.updateRoles(body));
          return;
        }
        sendJson(res, 404, {
          ok: false,
          code: "NotFound",
          error: `Settings route not found: ${method} ${urlPath}`,
        });
        return;
      }

      if (urlPath.startsWith("/api/")) {
        sendJson(res, 404, {
          ok: false,
          code: "NotFound",
          error: `API route not found: ${method} ${urlPath}`,
        });
        return;
      }

      if (noUi) {
        sendJson(res, 404, {
          ok: false,
          code: "UiDisabled",
          error: "AgentNet dashboard UI is disabled (--no-ui)",
        });
        return;
      }

      if (method !== "GET" && method !== "HEAD") {
        sendJson(res, 405, {
          ok: false,
          code: "MethodNotAllowed",
          error: "Only GET/HEAD allowed for static dashboard routes",
        });
        return;
      }

      const resolved = resolveStaticFile(dashboardDistDir, urlPath);
      if (resolved.status === 200) {
        if (method === "HEAD") {
          const ext = path.extname(resolved.filePath).toLowerCase();
          res.writeHead(200, {
            "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          });
          res.end();
        } else {
          serveStaticFile(res, resolved.filePath);
        }
        return;
      }
      if (resolved.status === 503) {
        sendJson(res, 503, {
          ok: false,
          code: "DashboardNotBuilt",
          error: `Dashboard dist index.html missing at ${dashboardDistDir}. Run packages/dashboard/build.mjs.`,
        });
        return;
      }
      sendJson(res, resolved.status || 404, {
        ok: false,
        code: resolved.status === 403 ? "Forbidden" : "NotFound",
        error: `Asset not found: ${urlPath}`,
      });
    } catch (err) {
      sendError(res, err);
    }
  };

  const server = http.createServer((req, res) => {
    void handleRequest(req, res);
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;
  const connectHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const url = `http://${connectHost}:${actualPort}`;

  let tailnetServer = null;
  if (tailnetSocketPath) {
    tailnetServer = await createTailnetUdsServer({
      socketPath: tailnetSocketPath,
      requestHandler: (req, res) => {
        void handleRequest(req, res);
      },
    });
    actualTailnetSocketPath = tailnetSocketPath;
  }

  await agentRouter.onServerListening(url);

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    for (const client of sseClients) {
      if (client._agentnetHeartbeat) clearInterval(client._agentnetHeartbeat);
      try {
        client.end();
        client.destroy?.();
      } catch {}
    }
    sseClients.clear();
    if (tailnetServer?.close) {
      await tailnetServer.close().catch(() => {});
    }
    await agentRouter.close().catch(() => {});
    await new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
    });
  };

  return {
    server,
    port: actualPort,
    host,
    url,
    agentnetHome,
    dashboardDistDir,
    noUi,
    uiEnabled: !noUi,
    authRequired: Boolean(lanGuardActive || daemonToken),
    lanGuarded: lanGuardActive,
    tailnetSocketPath: actualTailnetSocketPath || null,
    originShieldEnabled: Boolean(originPullSecret),
    originPullRequired,
    adminToken: agentRouter.authGate.getAdminToken(),
    tailnetIngressSecret: agentRouter.authGate.getTailnetIngressSecret(),
    agentRouter,
    switchboard: agentRouter.switchboard,
    broadcast,
    close,
  };
}

export function parseDaemonCliArgs(argv = []) {
  const args = Array.isArray(argv) ? [...argv] : [];
  const parsed = {
    help: false,
    port: undefined,
    host: undefined,
    home: undefined,
    bindLan: false,
    noUi: false,
    dashboardDistDir: undefined,
    token: undefined,
    tailnetSocketPath: undefined,
    enableTailnetSocket: false,
    trustedTailnetUsers: undefined,
    originPullSecret: undefined,
    originPullRequired: undefined,
    nodeId: undefined,
    tailscale: false,
    open: false,
  };

  const nextVal = (i, flag) => {
    if (i + 1 >= args.length) {
      throw new Error(`Missing value for ${flag}`);
    }
    return args[i + 1];
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "-h" || arg === "--help") {
      parsed.help = true;
    } else if (arg === "--port" || arg === "-p") {
      parsed.port = Number(nextVal(i, arg));
      i += 1;
    } else if (arg.startsWith("--port=")) {
      parsed.port = Number(arg.slice("--port=".length));
    } else if (arg === "--host") {
      parsed.host = nextVal(i, arg);
      i += 1;
    } else if (arg.startsWith("--host=")) {
      parsed.host = arg.slice("--host=".length);
    } else if (arg === "--home" || arg === "--agentnet-home") {
      parsed.home = nextVal(i, arg);
      i += 1;
    } else if (arg.startsWith("--home=")) {
      parsed.home = arg.slice("--home=".length);
    } else if (arg.startsWith("--agentnet-home=")) {
      parsed.home = arg.slice("--agentnet-home=".length);
    } else if (arg === "--bind-lan") {
      parsed.bindLan = true;
    } else if (arg === "--no-ui") {
      parsed.noUi = true;
    } else if (arg === "--ui-dist" || arg === "--dashboard-dist") {
      parsed.dashboardDistDir = nextVal(i, arg);
      i += 1;
    } else if (arg === "--token" || arg === "--admin-token") {
      parsed.token = nextVal(i, arg);
      i += 1;
    } else if (arg === "--tailnet-socket") {
      parsed.tailnetSocketPath = nextVal(i, arg);
      i += 1;
    } else if (arg.startsWith("--tailnet-socket=")) {
      parsed.tailnetSocketPath = arg.slice("--tailnet-socket=".length);
    } else if (arg === "--enable-tailnet-socket") {
      parsed.enableTailnetSocket = true;
    } else if (arg === "--no-tailnet-socket") {
      parsed.tailnetSocketPath = "off";
      parsed.enableTailnetSocket = false;
    } else if (arg === "--trusted-tailnet-users") {
      parsed.trustedTailnetUsers = nextVal(i, arg)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      i += 1;
    } else if (arg.startsWith("--trusted-tailnet-users=")) {
      parsed.trustedTailnetUsers = arg
        .slice("--trusted-tailnet-users=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === "--origin-pull-secret") {
      parsed.originPullSecret = nextVal(i, arg);
      i += 1;
    } else if (arg === "--origin-pull-required") {
      parsed.originPullRequired = true;
    } else if (arg === "--node-id") {
      parsed.nodeId = nextVal(i, arg);
      i += 1;
    } else if (arg === "--tailscale") {
      parsed.tailscale = true;
    } else if (arg === "--open") {
      parsed.open = true;
    } else {
      throw new Error(`Unknown agentnetd flag: ${arg}`);
    }
  }
  return parsed;
}

function openBrowserUrl(targetUrl) {
  const cmd =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
      ? "cmd"
      : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", targetUrl] : [targetUrl];
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.unref();
  } catch {}
}

export async function runDaemonCli(argv = process.argv.slice(2)) {
  const opts = parseDaemonCliArgs(argv);
  if (opts.help) {
    console.log(
      [
        "agentnetd — standalone AgentNet MTA/Exchange daemon (:4847)",
        "",
        "Usage:",
        "  agentnetd [options]",
        "",
        "Options:",
        "  --port, -p <port>              HTTP listen port (default: 4847)",
        "  --host <addr>                  Bind address (default: 127.0.0.1)",
        "  --home, --agentnet-home <dir>  State directory (default: ~/.agentnet)",
        "  --bind-lan                     Bind 0.0.0.0 with mandatory fail-closed auth",
        "  --no-ui                        Headless mode (disable static Dashboard serving)",
        "  --ui-dist <dir>                Override static Dashboard dist directory",
        "  --token <tok>                  Override admin bearer token",
        "  --tailnet-socket <path>        Tailnet UDS ingress socket path",
        "  --enable-tailnet-socket        Enable UDS ingress at ~/.agentnet/run/tailnet.sock",
        "  --trusted-tailnet-users <csv>  Comma-separated trusted Tailscale logins",
        "  --origin-pull-secret <secret>  Require X-Origin-Pull-Secret on /api/edge/*",
        "  --origin-pull-required         Block direct non-edge HTTP traffic",
        "  --node-id <id>                 Override PeerMesh node ID",
        "  --tailscale                    Print Tailscale Serve status on startup",
        "  --open                         Open Dashboard in default browser",
      ].join("\n")
    );
    return null;
  }

  const daemon = await createDaemonServer(opts);
  const summary = {
    ok: true,
    service: "agentnetd",
    url: daemon.url,
    host: daemon.host,
    port: daemon.port,
    agentnetHome: daemon.agentnetHome,
    uiEnabled: daemon.uiEnabled,
    tailnetSocketPath: daemon.tailnetSocketPath,
  };
  console.log(`agentnetd listening on ${daemon.url} (home=${daemon.agentnetHome}, ui=${daemon.uiEnabled ? "on" : "off"})`);

  if (opts.tailscale) {
    const ts = getTailscaleServeStatus(undefined, daemon.port);
    if (ts?.tailscaleUrl) {
      console.log(`Tailscale Serve: ${ts.tailscaleUrl}`);
    } else {
      console.log(
        `Tailscale tip: tailscale serve --bg --https=${daemon.port} "http://127.0.0.1:${daemon.port}/_ts/$(cat '${daemon.agentnetHome}/router/tailnet-ingress.secret')"`,
      );
    }
  }
  if (opts.open && daemon.uiEnabled) {
    openBrowserUrl(daemon.url);
  }

  const shutdown = async () => {
    await daemon.close();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  return { daemon, summary };
}
