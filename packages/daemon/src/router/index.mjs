import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";

import { DEFAULT_MODEL_ROUTES, DSH_ROLE_PRESETS, TOKEN_PREFIXES } from "../../../protocol/src/index.mjs";
import { AgentOverviewManager } from "../agent/agent-overview.mjs";
import { ByomRegistry } from "../agent/byom-registry.mjs";
import { DshHandLayerFsManager } from "../agent/dsh-hand-layerfs.mjs";
import { DshOAuthBridge } from "../agent/dsh-oauth-bridge.mjs";
import { BackgroundTruthEngine } from "../agent/dsh-bg-truth.mjs";
import {
  DshSessionKernel,
  LeadPartnerOrchestrator,
  detectAvailableCliDrivers,
} from "../agent/dsh-runtime.mjs";
import { DshSwitchboard } from "../agent/dsh-switchboard.mjs";
import { RouterSessionManager } from "../agent/router-session.mjs";
import { SemanticWatchdog } from "../agent/watchdog.mjs";
import { AgentSupervisor } from "./agent-supervisor.mjs";
import { AuthGate } from "./auth-gate.mjs";
import { BlobStore } from "./blob-store.mjs";
import { handleDshRefGraphRequest, isDshRefGraphPath, SuperAgentRegistry } from "./dsh-refgraph-router.mjs";
import { FastFilter } from "./fast-filter.mjs";
import { InboxTriageEngine } from "./inbox-triage.mjs";
import { PeerMesh } from "./peer-mesh.mjs";
import { PublishedRegistry } from "./published-registry.mjs";
import { RefGraph } from "./ref-graph.mjs";
import { generateMsgId, generateTraceId, MAX_CONTROL_FRAME_BYTES, RouterEngine } from "./router-engine.mjs";
import {
  createHttpError,
  isLegacyCliRecord,
  isValidAgentId,
  readJsonIfExists,
  readJsonl,
  RouterStore,
  writeFileAtomic,
} from "./router-store.mjs";
import { TenantLedger } from "./tenant-ledger.mjs";
import { ThreadStore } from "./thread-store.mjs";
import { TraceScrubber } from "./trace-scrubber.mjs";
import { handleV4Request } from "./v4-routes.mjs";
import { WorkerPool } from "../agent/worker-pool.mjs";

const MAX_ADMIN_JSON_BYTES = 256 * 1024;
const MAX_PEER_FORWARD_BYTES = 32 * 1024;
const ALLOWED_AGENT_DOCS = new Set(["SOUL.md", "MEMORY.md", "AGENTS.md"]);

const CONSOLE_AUDIT_ALLOWED_FIELDS = [
  "ts",
  "event",
  "agent_id",
  "msg_id",
  "trace_id",
  "reply_to",
  "exchange_mode",
  "from",
  "to",
  "peer_id",
  "slug",
  "tenant_id",
  "kind",
  "hop_count",
  "max_hops",
  "attempts",
  "max_attempts",
  "redaction_count",
  "categories",
  "credits_balance",
  "added_credits",
  "deleted_blobs",
  "reclaimed_bytes",
  "pid",
  "mode",
  "cli_driver",
  "reason",
  "exit_code",
  "signal",
  "cost_credits",
];

function scrubConsoleText(value, maxLen = 240, { redactPaths = false, agentnetHome = "" } = {}) {
  let text = String(value ?? "");
  text = text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED]")
    .replace(/\b(?:an|moyu)_(?:adm|agt|pub)_[A-Za-z0-9._-]+\b/gi, "[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._-]+\b/gi, "Bearer [REDACTED]");
  if (redactPaths) {
    if (agentnetHome) {
      text = text.split(agentnetHome).join("~/.agentnet");
    }
    text = text
      .replace(/\/Users\/[^\s"'`]+/g, "[PATH]")
      .replace(/\/Volumes\/[^\s"'`]+/g, "[PATH]")
      .replace(/\/private\/tmp\/[^\s"'`]+/g, "[PATH]");
  }
  text = text.trim();
  if (text.length > maxLen) {
    return `${text.slice(0, Math.max(0, maxLen - 1))}…`;
  }
  return text;
}

function sanitizeTraceHop(hop, { agentnetHome = "" } = {}) {
  return {
    msg_id: hop.msg_id,
    parent_msg_id: hop.parent_msg_id || null,
    trace_id: hop.trace_id,
    from: scrubConsoleText(hop.from || "", 96, { redactPaths: true, agentnetHome }),
    to: scrubConsoleText(hop.to || "", 96, { redactPaths: true, agentnetHome }),
    resolved_to: scrubConsoleText(hop.resolved_to || hop.to || "", 96, { redactPaths: true, agentnetHome }),
    exchange_mode: hop.exchange_mode || "direct",
    kind: hop.kind || "task.request",
    hop_count: Number(hop.hop_count || 0),
    lane: hop.lane || "control",
    delivery: hop.delivery || "at_least_once",
    status: hop.status || "queued",
    blob_bytes: Number(hop.blob_bytes || 0),
    attempts: Number(hop.attempts || 0),
    error_code: hop.error_code ? scrubConsoleText(hop.error_code, 64, { redactPaths: true, agentnetHome }) : null,
    error: hop.error ? scrubConsoleText(hop.error, 200, { redactPaths: true, agentnetHome }) : null,
    text_preview: hop.text_preview ? scrubConsoleText(hop.text_preview, 120, { redactPaths: true, agentnetHome }) : "",
    peer_id: hop.peer_id || null,
    route_path: hop.route_path || null,
    thread_id: hop.thread_id || null,
    trigger_id: hop.trigger_id || null,
    worker_id: hop.worker_id || null,
    batch_id: hop.batch_id || null,
    batch_size: hop.batch_size ?? null,
    channel: hop.channel || null,
    created_at: hop.created_at || null,
    updated_at: hop.updated_at || null,
    latency_ms: hop.latency_ms ?? null,
  };
}

function sanitizeAuditEntry(row, { agentnetHome = "" } = {}) {
  if (!row || typeof row !== "object") return {};
  const out = {};
  for (const key of CONSOLE_AUDIT_ALLOWED_FIELDS) {
    const val = row[key];
    if (val === undefined || val === null) continue;
    if (key === "categories" && Array.isArray(val)) {
      out.categories = val.slice(0, 12).map((c) => scrubConsoleText(c, 48, { redactPaths: true, agentnetHome }));
    } else if (typeof val === "string") {
      out[key] = scrubConsoleText(val, 240, { redactPaths: true, agentnetHome });
    } else if (typeof val === "number" || typeof val === "boolean") {
      out[key] = val;
    }
  }
  return out;
}

function extractBearer(req) {
  const raw = String(req?.headers?.authorization || "").trim();
  const match = raw.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

function sendJson(res, statusCode, data, extraHeaders = {}) {
  if (res.headersSent) return;
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

function sendError(res, err) {
  const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
  if (err?.payload && typeof err.payload === "object") {
    sendJson(res, status, err.payload);
    return;
  }
  sendJson(res, status, {
    ok: false,
    code: err?.code || "InternalError",
    error: err instanceof Error ? err.message : String(err || "Internal server error"),
  });
}

async function readRawBody(req, maxBytes, { tooLargeCode = "BodyTooLarge", tooLargeFix = "" } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        fail(
          createHttpError(
            413,
            `${tooLargeCode}: request body exceeded ${maxBytes} bytes limit.`,
            {
              code: tooLargeCode,
              fix:
                tooLargeFix ||
                "Upload large payloads via PUT /api/router/blobs/:sha256 and pass only the sha256 reference in envelope.blobs.",
              details: { bytes: total, max_bytes: maxBytes },
            },
          ),
        );
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });

    req.on("error", fail);
  });
}

async function readBoundedJson(req, maxBytes, opts = {}) {
  const rawBuf = await readRawBody(req, maxBytes, opts);
  const rawText = rawBuf.toString("utf8").trim();
  if (!rawText) {
    return { body: {}, rawBytes: rawBuf.length };
  }
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw createHttpError(400, "Expected JSON object body.", { code: "InvalidJson" });
    }
    return { body: parsed, rawBytes: rawBuf.length };
  } catch (err) {
    if (err?.statusCode) throw err;
    throw createHttpError(400, "Invalid JSON body.", { code: "InvalidJson" });
  }
}

export function createAgentRouter({
  agentnetHome,
  moyuHome = null,
  dshHome = null,
  repoRoot,
  daemonToken = "",
  hubToken = "",
  broadcast = null,
  tailnetSocketPath = "",
  trustedTailnetUsers = [],
  whoisResolver = null,
  nodeId = "",
} = {}) {
  const store = new RouterStore({ agentnetHome, moyuHome, tailnetSocketPath });
  const resolvedDshHome = dshHome ? path.resolve(dshHome) : path.join(store.agentnetHome, "dsh");
  const authGate = new AuthGate({
    store,
    daemonToken: daemonToken || hubToken,
    trustedTailnetUsers,
    whoisResolver,
  });
  const blobStore = new BlobStore({ store });
  const peerMesh = new PeerMesh({ store, nodeId });
  const tenantLedger = new TenantLedger({ store });
  const publishedRegistry = new PublishedRegistry({ store });
  const traceScrubber = new TraceScrubber({ store });
  const routerEngine = new RouterEngine({
    store,
    authGate,
    blobStore,
    peerMesh,
    broadcast,
  });
  const supervisor = new AgentSupervisor({
    store,
    authGate,
    routerEngine,
    repoRoot,
    broadcast,
  });
  routerEngine.setOnInboxReady((agentId, envelope) => supervisor.notifyInboxReady(agentId, envelope));
  routerEngine.setAgentRoutingInfoResolver((agentId) => supervisor.getAgentRoutingCandidateInfo(agentId));

  const fastFilter = new FastFilter({ store, broadcast });
  const threadStore = new ThreadStore({ store, broadcast });
  const refGraph = new RefGraph({ store, blobStore });
  const byomRegistry = new ByomRegistry({ store, traceScrubber, authGate, broadcast });
  const overviewManager = new AgentOverviewManager({ store, supervisor, broadcast });
  const dshKernel = new DshSessionKernel({
    store,
    dshHome: resolvedDshHome,
    broadcast: routerEngine.broadcast.bind(routerEngine),
  });
  const superAgentRegistry = new SuperAgentRegistry({
    store,
    dshKernel,
    supervisor,
    broadcast: routerEngine.broadcast.bind(routerEngine),
  });
  const oauthBridge = new DshOAuthBridge({
    store,
    dshHome: resolvedDshHome,
    broadcast: routerEngine.broadcast.bind(routerEngine),
  });
  const handManager = new DshHandLayerFsManager({ store, broadcast: routerEngine.broadcast.bind(routerEngine) });
  const workerPool = new WorkerPool({
    store,
    authGate,
    supervisor,
    threadStore,
    refGraph,
    overviewManager,
    dshKernel,
    handManager,
    broadcast,
  });
  const switchboard = new DshSwitchboard({
    dshHome: resolvedDshHome,
    oauthBridge,
    dshKernel,
    superAgentRegistry,
    workerPool,
    broadcast: routerEngine.broadcast.bind(routerEngine),
  });
  const routerSessionManager = new RouterSessionManager({
    store,
    threadStore,
    refGraph,
    workerPool,
    fastFilter,
    overviewManager,
    dshKernel,
    spillStore: dshKernel.spillStore,
    broadcast,
  });
  const watchdog = new SemanticWatchdog({
    store,
    workerPool,
    threadStore,
    overviewManager,
    broadcast,
  });
  const inboxTriage = new InboxTriageEngine({
    store,
    supervisor,
    superAgentRegistry,
    threadStore,
    routerSessionManager,
    overviewManager,
    broadcast,
  });
  const leadPartnerOrchestrator = new LeadPartnerOrchestrator({
    superAgentRegistry,
    dshKernel,
    workerPool,
    handManager,
    threadStore,
    refGraph,
    store,
    dshHome: resolvedDshHome,
  });
  const bgTruth = new BackgroundTruthEngine({
    store,
    superAgentRegistry,
    getActiveWorkCount: (saId) => {
      const clean = String(saId || "").trim().toLowerCase();
      const activeWorkers = workerPool
        .listWorkers({ agentId: clean })
        .filter((w) => w.status === "running" || w.status === "starting").length;
      const activeActivations = leadPartnerOrchestrator.getActiveActivationCount(clean);
      return Math.max(activeWorkers, activeActivations);
    },
  });
  leadPartnerOrchestrator.setBgTruth(bgTruth);
  workerPool.setBgTruth(bgTruth);

  async function init() {
    await store.init();
    await authGate.init();
    await peerMesh.init();
    await tenantLedger.init();
    await publishedRegistry.init();
    await fastFilter.init();
    await threadStore.init();
    await refGraph.init();
    await byomRegistry.init();
    await overviewManager.init();
    await dshKernel.init();
    await superAgentRegistry.init();
    await bgTruth.init();
    await oauthBridge.init();
    await switchboard.init();
    await handManager.init();
    await workerPool.init();
    await routerSessionManager.init();
    await watchdog.init();
  }

  async function onServerListening(url) {
    supervisor.setRouterUrl(url);
    await supervisor.startDaemonAgents();
  }

  async function handlePublishedRequest(
    req,
    res,
    pathname,
    method,
    { lanGuardActive = false, isTailnetIngress = false } = {},
  ) {
    if (method === "GET" && pathname === "/api/published") {
      const bearer = extractBearer(req);
      let allowedSlugs = null;
      if (bearer.startsWith(TOKEN_PREFIXES.TENANT) || bearer.startsWith("moyu_pub_")) {
        const tenantPrincipal = tenantLedger.authenticateToken(bearer);
        allowedSlugs = tenantPrincipal.allowedSlugs;
      } else if (bearer || lanGuardActive || isTailnetIngress) {
        const authCtx =
          req?._agentnetAuthCtx || (isTailnetIngress ? { isTailnet: true } : undefined);
        await authGate.authenticate(req, { authCtx });
      }
      const endpoints = publishedRegistry.listPublic({ allowedSlugs });
      sendJson(res, 200, { ok: true, endpoints, count: endpoints.length });
      return true;
    }

    const invokeMatch = pathname.match(/^\/api\/published\/([^/]+)\/invoke$/);
    if (method === "POST" && invokeMatch) {
      const slug = decodeURIComponent(invokeMatch[1]);
      const bearer = extractBearer(req);
      if (!bearer || (!bearer.startsWith(TOKEN_PREFIXES.TENANT) && !bearer.startsWith("moyu_pub_"))) {
        sendJson(res, 401, {
          ok: false,
          code: "TenantAuthRequired",
          error: "Unauthorized: Bearer an_pub_* tenant token is required.",
        });
        return true;
      }

      const tenantPrincipal = tenantLedger.authenticateToken(bearer, slug);
      const endpoint = publishedRegistry.getActive(slug);
      if (!endpoint) {
        sendJson(res, 404, {
          ok: false,
          code: "PublishedEndpointNotFound",
          error: `Published endpoint "${slug}" not found or inactive.`,
        });
        return true;
      }

      const { body } = await readBoundedJson(req, MAX_CONTROL_FRAME_BYTES, {
        tooLargeCode: "ControlFrameTooLarge",
      });
      const requestId = `req_${Date.now().toString(36)}_${randomBytes(6).toString("hex")}`;

      const reservation = tenantLedger.reserveInvocation({
        tenantId: tenantPrincipal.tenantId,
        slug,
        costCredits: endpoint.cost_credits,
        rpmOverride: endpoint.rpm_override,
        requestId,
      });

      if (!reservation.ok) {
        await store.recordTraceHop({
          msg_id: requestId,
          trace_id: generateTraceId(),
          from: `tenant:${tenantPrincipal.tenantId}`,
          to: endpoint.agent_id,
          resolved_to: endpoint.agent_id,
          exchange_mode: "published",
          kind: "published.invoke",
          hop_count: 0,
          status: "failed",
          error_code: reservation.code || "TenantRejected",
          error: reservation.error || `HTTP ${reservation.status}`,
          text_preview: `slug=${slug}`,
        });
        if (reservation.status === 429) {
          const retryAfterSec = Math.max(1, Math.ceil((reservation.retry_after_ms || 1000) / 1000));
          sendJson(
            res,
            429,
            {
              ok: false,
              code: reservation.code,
              error: reservation.error,
              retry_after_ms: reservation.retry_after_ms,
            },
            { "Retry-After": String(retryAfterSec) },
          );
          return true;
        }
        if (reservation.status === 402) {
          sendJson(res, 402, {
            ok: false,
            code: reservation.code,
            error: reservation.error,
            credits_balance: reservation.credits_balance,
            cost_credits: reservation.cost_credits,
          });
          return true;
        }
        sendJson(res, reservation.status || 400, {
          ok: false,
          code: reservation.code || "TenantRejected",
          error: reservation.error,
        });
        return true;
      }

      try {
        const msgId = generateMsgId();
        const traceId = generateTraceId();
        const timeoutMs = Math.max(1000, Math.min(120_000, Number(body.timeout_ms || 60_000)));
        const text = String(body.text ?? body.input ?? body.prompt ?? "");
        const payload =
          body.payload && typeof body.payload === "object" && !Array.isArray(body.payload)
            ? body.payload
            : {};

        const internalAdminPrincipal = {
          role: "admin",
          agentId: "owner",
          isAdmin: true,
          tokenSource: "published.gateway",
        };
        const envelopeBody = {
          msg_id: msgId,
          trace_id: traceId,
          exchange_mode: "published",
          from: "owner",
          to: endpoint.agent_id,
          kind: "task.request",
          lane: "control",
          delivery: "at_least_once",
          max_attempts: 1,
          ephemeral_session: true,
          external_tenant: tenantPrincipal.tenantId,
          text,
          payload,
        };

        const abortController = new AbortController();
        req.on("close", () => {
          if (!res.writableEnded) abortController.abort();
        });

        routerEngine.normalizeAndValidateEnvelope(envelopeBody, internalAdminPrincipal);
        const waiterPromise = routerEngine.registerReplyWaiter(
          msgId,
          timeoutMs,
          abortController.signal,
        );
        waiterPromise.catch(() => {});

        await routerEngine.postMessage(envelopeBody, internalAdminPrincipal);
        const reply = await waiterPromise;

        if (reply?.kind === "task.error") {
          throw createHttpError(502, "Published capability execution failed.", {
            code: "AgentExecutionFailed",
          });
        }

        const agentDir = store.getAgentDir(endpoint.agent_id);
        const manifest = await readJsonIfExists(store.getAgentManifestPath(endpoint.agent_id));
        const workspaceDir = manifest?.sandbox?.workspace_dir || `${agentDir}/workspace`;
        let agentToken = "";
        try {
          agentToken = (await readFile(store.getAgentTokenPath(endpoint.agent_id), "utf8")).trim();
        } catch {
          // ignore if token file missing
        }
        const knownSecrets = [
          authGate.getAdminToken(),
          authGate.getTailnetIngressSecret(),
          authGate.daemonToken,
          agentToken,
          bearer,
        ].filter(Boolean);

        const scrubResult =
          endpoint.scrub_enabled !== false
            ? await traceScrubber.scrub({
                text: reply?.text || "",
                agentId: endpoint.agent_id,
                agentDir,
                workspaceDir,
                knownSecrets,
              })
            : {
                output: String(reply?.text || ""),
                scrubbed: false,
                redaction_count: 0,
                categories: [],
              };

        if (scrubResult.scrubbed) {
          await store.recordTraceHop({
            msg_id: msgId,
            trace_id: traceId,
            status: "scrubbed",
            error_code: "TraceScrubbed",
            error: `Redacted ${scrubResult.redaction_count} sensitive item(s) [${(scrubResult.categories || []).join(", ")}]`,
          });
          const auditRecord = {
            event: "security.scrub_triggered",
            slug,
            tenant_id: tenantPrincipal.tenantId,
            request_id: requestId,
            trace_id: traceId,
            categories: scrubResult.categories,
            redaction_count: scrubResult.redaction_count,
          };
          await store.appendAudit(auditRecord);
          routerEngine.broadcast({
            type: "security.scrub_triggered",
            slug,
            tenant_id: tenantPrincipal.tenantId,
            request_id: requestId,
            categories: scrubResult.categories,
            redaction_count: scrubResult.redaction_count,
            timestamp: new Date().toISOString(),
          });
          await tenantLedger.recordScrubRedaction({
            tenantId: tenantPrincipal.tenantId,
            redactionCount: scrubResult.redaction_count,
          });
        }

        await publishedRegistry.recordInvocation(slug, {
          scrubbed: scrubResult.scrubbed,
          redactionCount: scrubResult.redaction_count,
        });
        await tenantLedger.finalizeReservation(reservation, {
          status: 200,
          scrubbed: scrubResult.scrubbed,
          redactionCount: scrubResult.redaction_count,
        });
        if (endpoint.agent_id) {
          await overviewManager
            .recordToolActivity(endpoint.agent_id, {
              tool: "ledger",
              active: false,
              increment: true,
              subtitle: `Published API /${slug} (${tenantPrincipal.tenantId})`,
              tokens_delta: 40,
            })
            .catch(() => {});
        }

        sendJson(res, 200, {
          ok: true,
          slug,
          request_id: requestId,
          output: scrubResult.output,
          credits_charged: reservation.cost_credits,
          credits_remaining: reservation.credits_remaining,
          scrubbed: scrubResult.scrubbed,
        });
        return true;
      } catch (err) {
        const mappedStatus =
          err?.code === "AgentNotFound"
            ? 503
            : Number.isInteger(err?.statusCode)
              ? err.statusCode
              : 500;
        const mappedCode =
          err?.code === "AgentNotFound" ? "CapabilityUnavailable" : err?.code || "InvokeError";
        const mappedMessage =
          err?.code === "AgentNotFound"
            ? `Published capability "${slug}" is temporarily unavailable.`
            : err?.message || "Published invocation failed.";

        if (mappedStatus >= 500) {
          await tenantLedger.refundReservation(reservation, {
            reason: mappedCode,
            statusCode: mappedStatus,
          });
        } else {
          await tenantLedger.finalizeReservation(reservation, {
            status: mappedStatus,
            scrubbed: false,
            redactionCount: 0,
          });
        }

        sendJson(res, mappedStatus, {
          ok: false,
          code: mappedCode,
          error: mappedMessage,
        });
        return true;
      } finally {
        tenantLedger.releaseConcurrency(reservation);
      }
    }

    sendJson(res, 404, {
      ok: false,
      code: "NotFound",
      error: `Unknown published route: ${method} ${pathname}`,
    });
    return true;
  }

  async function handleRequest(
    req,
    res,
    parsedUrl,
    { lanGuardActive = false, isTailnetIngress = false } = {},
  ) {
    const pathname = parsedUrl.pathname;
    const isPublishedPath = pathname === "/api/published" || pathname.startsWith("/api/published/");
    const isV4Root =
      pathname === "/api/threads" ||
      pathname.startsWith("/api/threads/") ||
      pathname === "/api/workers" ||
      pathname.startsWith("/api/workers/") ||
      pathname === "/api/refgraph" ||
      pathname.startsWith("/api/refgraph/") ||
      pathname === "/api/watchdog" ||
      pathname.startsWith("/api/watchdog/") ||
      pathname === "/api/byom" ||
      pathname.startsWith("/api/byom/");
    const isDshRefGraph = isDshRefGraphPath(pathname);
    if (!pathname.startsWith("/api/router") && !pathname.startsWith("/api/agents") && !isPublishedPath && !isV4Root && !isDshRefGraph) {
      return false;
    }

    const method = (req.method || "GET").toUpperCase();
    const authCtx = req?._agentnetAuthCtx
      ? {
          ...req._agentnetAuthCtx,
          isTailnet: Boolean(req._agentnetAuthCtx.isTailnet || isTailnetIngress),
        }
      : isTailnetIngress
        ? { isTailnet: true }
        : undefined;

    try {
      if (isPublishedPath) {
        return await handlePublishedRequest(req, res, pathname, method, {
          lanGuardActive,
          isTailnetIngress,
        });
      }

      const handledDsh = await handleDshRefGraphRequest({
        req,
        res,
        pathname,
        method,
        parsedUrl,
        authGate,
        authCtx,
        supervisor,
        superAgentRegistry,
        publishedRegistry,
        tenantLedger,
        traceScrubber,
        store,
        threadStore,
        refGraph,
        workerPool,
        routerSessionManager,
        oauthBridge,
        dshKernel,
        handManager,
        inboxTriage,
        leadPartnerOrchestrator,
        bgTruth,
        overviewManager,
        readBoundedJson,
        sendJson,
        broadcast: routerEngine.broadcast.bind(routerEngine),
      });
      if (handledDsh) {
        return true;
      }

      if (method === "GET" && pathname === "/api/router/peer/ping") {
        const peerPrincipal = peerMesh.verifyIncomingPeerRequest(req, Buffer.alloc(0));
        sendJson(res, 200, {
          ok: true,
          node_id: peerMesh.getNodeId(),
          peer_id: peerPrincipal.peerId,
          timestamp: new Date().toISOString(),
        });
        return true;
      }

      if (method === "GET" && pathname === "/api/router/peer/agents") {
        const peerPrincipal = peerMesh.verifyIncomingPeerRequest(req, Buffer.alloc(0));
        const allAgents = await supervisor.listAgents();
        const agents = allAgents
          .filter((a) => peerMesh.isAgentAllowedForPeer(peerPrincipal.peer, a.agent_id))
          .map((a) => ({
            agent_id: a.agent_id,
            role: scrubConsoleText(a.role || "", 160, { redactPaths: true, agentnetHome: store.agentnetHome }),
            cli_driver: a.cli_driver || "mock",
            capabilities: Array.isArray(a.capabilities) ? a.capabilities : [],
            topics: Array.isArray(a.topics) ? a.topics : [],
            state: a.state || "dormant",
          }));
        sendJson(res, 200, {
          ok: true,
          node_id: peerMesh.getNodeId(),
          agents,
        });
        return true;
      }

      if (method === "POST" && pathname === "/api/router/peer/forward") {
        const rawBuf = await readRawBody(req, MAX_PEER_FORWARD_BYTES, {
          tooLargeCode: "ControlFrameTooLarge",
          tooLargeFix:
            "Keep peer forward Control Lane frames under 32KB and stream large payloads via CAS Blobs.",
        });
        const peerPrincipal = peerMesh.verifyIncomingPeerRequest(req, rawBuf);
        const rawText = rawBuf.toString("utf8").trim();
        let parsed;
        try {
          parsed = rawText ? JSON.parse(rawText) : {};
        } catch {
          throw createHttpError(400, "Invalid JSON body.", { code: "InvalidJson" });
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw createHttpError(400, "Expected JSON object body.", { code: "InvalidJson" });
        }

        const waitReply =
          parsedUrl.searchParams.get("wait_reply") === "true" ||
          parsedUrl.searchParams.get("wait_reply") === "1";
        const timeoutMs = Number(parsedUrl.searchParams.get("timeout_ms") || 60_000);
        const abortController = waitReply ? new AbortController() : null;
        if (abortController) {
          req.on("close", () => {
            if (!res.writableEnded) abortController.abort();
          });
        }
        const rawEnvelope =
          parsed.envelope && typeof parsed.envelope === "object" ? parsed.envelope : parsed;
        const result = await routerEngine.receivePeerForward(rawEnvelope, peerPrincipal, {
          waitReply,
          timeoutMs,
          signal: abortController?.signal || null,
        });
        sendJson(res, 200, result);
        return true;
      }

      const peerBlobMatch = pathname.match(/^\/api\/router\/peer\/blobs\/([^/]+)$/);
      if (peerBlobMatch && (method === "GET" || method === "HEAD")) {
        const peerPrincipal = peerMesh.verifyIncomingPeerRequest(req, Buffer.alloc(0));
        const sha256 = decodeURIComponent(peerBlobMatch[1]).toLowerCase();
        if (method === "HEAD") {
          const meta = await blobStore.checkBlobAccess(sha256, peerPrincipal);
          res.writeHead(200, {
            "Content-Type": meta.content_type || "application/octet-stream",
            "Content-Length": String(meta.size),
            "X-Blob-Sha256": meta.sha256,
            "Cache-Control": "no-store",
          });
          res.end();
          return true;
        }
        const { meta, stream } = await blobStore.openBlobStream(sha256, peerPrincipal);
        res.writeHead(200, {
          "Content-Type": meta.content_type || "application/octet-stream",
          "Content-Length": String(meta.size),
          "X-Blob-Sha256": meta.sha256,
          "Content-Disposition": `attachment; filename="${meta.filename.replace(/"/g, "")}"`,
          "Cache-Control": "no-store",
        });
        try {
          await pipeline(stream, res);
        } catch (err) {
          if (!res.headersSent) sendError(res, err);
          else res.destroy();
        }
        return true;
      }

      const handledV4 = await handleV4Request({
        req,
        res,
        pathname,
        method,
        parsedUrl,
        authGate,
        authCtx,
        supervisor,
        superAgentRegistry,
        fastFilter,
        threadStore,
        refGraph,
        workerPool,
        routerSessionManager,
        watchdog,
        byomRegistry,
        overviewManager,
        readBoundedJson,
        sendJson,
      });
      if (handledV4) {
        return true;
      }

      const principal = await authGate.authenticate(req, { authCtx });

      const blobMatch = pathname.match(/^\/api\/router\/blobs\/([^/]+)$/);
      if (blobMatch) {
        const sha256 = decodeURIComponent(blobMatch[1]).toLowerCase();
        if (method === "PUT") {
          const filename = String(
            req.headers["x-blob-filename"] || parsedUrl.searchParams.get("filename") || "",
          ).trim();
          const recipientsRaw = String(
            req.headers["x-blob-recipients"] || parsedUrl.searchParams.get("recipients") || "",
          );
          const recipients = recipientsRaw
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
          const contentType = String(req.headers["content-type"] || "application/octet-stream");
          const contentLength = req.headers["content-length"] ?? null;
          const ttlMs = req.headers["x-blob-ttl-ms"] ?? parsedUrl.searchParams.get("ttl_ms") ?? null;
          let meta;
          try {
            meta = await blobStore.putBlobStream(req, {
              expectedSha256: sha256,
              uploader: principal.agentId,
              recipients,
              filename,
              contentType,
              contentLength,
              ttlMs,
            });
          } catch (blobErr) {
            if (blobErr?.code === "BucketQuotaExceeded") {
              await store.recordTraceHop({
                msg_id: `blob_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`,
                trace_id: generateTraceId(),
                from: principal.agentId,
                to: recipients[0] || principal.agentId,
                resolved_to: principal.agentId,
                exchange_mode: "direct",
                kind: "blob.upload",
                lane: "blob",
                status: "failed",
                error_code: "BucketQuotaExceeded",
                error: blobErr.message,
                text_preview: filename || sha256.slice(0, 12),
              });
            }
            throw blobErr;
          }
          sendJson(res, 201, { ok: true, blob: meta });
          return true;
        }

        if (method === "HEAD") {
          const meta = await blobStore.checkBlobAccess(sha256, principal);
          res.writeHead(200, {
            "Content-Type": meta.content_type || "application/octet-stream",
            "Content-Length": String(meta.size),
            "X-Blob-Sha256": meta.sha256,
            "Cache-Control": "no-store",
          });
          res.end();
          return true;
        }

        if (method === "GET") {
          const { meta, stream } = await blobStore.openBlobStream(sha256, principal);
          res.writeHead(200, {
            "Content-Type": meta.content_type || "application/octet-stream",
            "Content-Length": String(meta.size),
            "X-Blob-Sha256": meta.sha256,
            "Content-Disposition": `attachment; filename="${meta.filename.replace(/"/g, "")}"`,
            "Cache-Control": "no-store",
          });
          try {
            await pipeline(stream, res);
          } catch (err) {
            if (!res.headersSent) sendError(res, err);
            else res.destroy();
          }
          return true;
        }
      }

      if (method === "POST" && pathname === "/api/router/blobs") {
        const filename = String(
          req.headers["x-blob-filename"] || parsedUrl.searchParams.get("filename") || "",
        ).trim();
        const recipientsRaw = String(
          req.headers["x-blob-recipients"] || parsedUrl.searchParams.get("recipients") || "",
        );
        const recipients = recipientsRaw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        const contentType = String(req.headers["content-type"] || "application/octet-stream");
        const contentLength = req.headers["content-length"] ?? null;
        const ttlMs = req.headers["x-blob-ttl-ms"] ?? parsedUrl.searchParams.get("ttl_ms") ?? null;
        let meta;
        try {
          meta = await blobStore.putBlobStream(req, {
            expectedSha256: "",
            uploader: principal.agentId,
            recipients,
            filename,
            contentType,
            contentLength,
            ttlMs,
          });
        } catch (blobErr) {
          if (blobErr?.code === "BucketQuotaExceeded") {
            await store.recordTraceHop({
              msg_id: `blob_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`,
              trace_id: generateTraceId(),
              from: principal.agentId,
              to: recipients[0] || principal.agentId,
              resolved_to: principal.agentId,
              exchange_mode: "direct",
              kind: "blob.upload",
              lane: "blob",
              status: "failed",
              error_code: "BucketQuotaExceeded",
              error: blobErr.message,
              text_preview: filename || "blob",
            });
          }
          throw blobErr;
        }
        sendJson(res, 201, { ok: true, blob: meta });
        return true;
      }

      if (method === "GET" && pathname === "/api/router/status") {
        const status = await routerEngine.getStatus();
        sendJson(res, 200, status);
        return true;
      }

      if (method === "POST" && pathname === "/api/router/messages") {
        const { body, rawBytes } = await readBoundedJson(req, MAX_CONTROL_FRAME_BYTES, {
          tooLargeCode: "ControlFrameTooLarge",
          tooLargeFix:
            "Upload large payloads (>16KB) to PUT /api/router/blobs/:sha256 (or pass --file to `agentnet send`) and attach the sha256 reference in envelope.blobs.",
        });

        const waitReply =
          parsedUrl.searchParams.get("wait_reply") === "true" ||
          parsedUrl.searchParams.get("wait_reply") === "1" ||
          body.wait_reply === true;
        const timeoutMs = Number(
          parsedUrl.searchParams.get("timeout_ms") || body.timeout_ms || 60_000,
        );

        if (!body.msg_id) {
          body.msg_id = generateMsgId();
        }

        let abortController = null;
        if (waitReply) {
          abortController = new AbortController();
          req.on("close", () => {
            if (!res.writableEnded) abortController.abort();
          });
        }

        const result = await routerEngine.postMessage(body, principal, {
          rawByteLength: rawBytes,
          waitReply,
          timeoutMs,
          signal: abortController?.signal || null,
        });
        const targetCandidate = String(result?.resolved_to || body.to || "").split("@")[0].trim();
        if (isValidAgentId(targetCandidate)) {
          const targetManifest = await readJsonIfExists(store.getAgentManifestPath(targetCandidate)).catch(() => null);
          if (targetManifest) {
            await overviewManager
              .recordToolActivity(targetCandidate, {
                tool: "exchange",
                active: false,
                increment: true,
                subtitle: `${body.from || principal.agentId} -> ${targetCandidate}`,
              })
              .catch(() => {});
          }
        }
        sendJson(res, 200, result);
        return true;
      }

      if (method === "GET" && pathname === "/api/router/stream") {
        const targetAgent = parsedUrl.searchParams.get("agent") || principal.agentId;
        const role = parsedUrl.searchParams.get("role") === "watcher" ? "watcher" : "runner";
        authGate.enforceAgentScope(principal, targetAgent);
        await routerEngine.attachStream(targetAgent, req, res, { role });
        return true;
      }

      if (method === "GET" && pathname === "/api/router/inbox") {
        const targetAgent = parsedUrl.searchParams.get("agent") || principal.agentId;
        const out = await routerEngine.getInbox(targetAgent, principal);
        sendJson(res, 200, out);
        return true;
      }

      if (method === "POST" && pathname === "/api/router/inbox") {
        authGate.requireAdminOrSelf(principal, null);
        const { body } = await readBoundedJson(req, MAX_ADMIN_JSON_BYTES);
        const out = await inboxTriage.ingestInboxItem({
          ...body,
          sender: body.sender || body.from || principal.agentId || "owner",
        });
        sendJson(res, 201, out);
        return true;
      }

      const youResolveMatch = pathname.match(/^\/api\/router\/(?:you|inbox)\/([^/]+)\/resolve$/);
      if (method === "POST" && youResolveMatch) {
        authGate.requireAdmin(principal);
        const itemId = decodeURIComponent(youResolveMatch[1]);
        const { body } = await readBoundedJson(req, MAX_ADMIN_JSON_BYTES);
        const out = await inboxTriage.resolveItem(itemId, body);
        sendJson(res, 200, out);
        return true;
      }

      const ackMatch = pathname.match(/^\/api\/router\/messages\/([^/]+)\/ack$/);
      if (method === "POST" && ackMatch) {
        const msgId = decodeURIComponent(ackMatch[1]);
        const { body } = await readBoundedJson(req, MAX_ADMIN_JSON_BYTES);
        const targetAgent = String(body.agent_id || principal.agentId).trim();
        const out = await routerEngine.ackMessage(targetAgent, msgId, principal);
        sendJson(res, 200, out);
        return true;
      }

      const failMatch = pathname.match(/^\/api\/router\/messages\/([^/]+)\/fail$/);
      if (method === "POST" && failMatch) {
        const msgId = decodeURIComponent(failMatch[1]);
        const { body } = await readBoundedJson(req, MAX_ADMIN_JSON_BYTES);
        const targetAgent = String(body.agent_id || principal.agentId).trim();
        const out = await routerEngine.failMessage(
          targetAgent,
          msgId,
          { error: body.error || "" },
          principal,
        );
        sendJson(res, 200, out);
        return true;
      }

      if (method === "POST" && pathname === "/api/router/gc") {
        authGate.requireAdmin(principal);
        const { body } = await readBoundedJson(req, MAX_ADMIN_JSON_BYTES);
        const dryRun =
          body.dry_run === true ||
          parsedUrl.searchParams.get("dry_run") === "true" ||
          parsedUrl.searchParams.get("dry_run") === "1";
        const out = await routerEngine.runGc({ dryRun });
        sendJson(res, 200, out);
        return true;
      }

      if (method === "GET" && pathname === "/api/router/dlq") {
        const requestedAgent = parsedUrl.searchParams.get("agent") || null;
        const out = await routerEngine.getDlq(requestedAgent, principal);
        sendJson(res, 200, out);
        return true;
      }

      const dlqReplayMatch = pathname.match(/^\/api\/router\/dlq\/([^/]+)\/replay$/);
      if (method === "POST" && dlqReplayMatch) {
        const msgId = decodeURIComponent(dlqReplayMatch[1]);
        const out = await routerEngine.replayDlqMessage(msgId, principal);
        sendJson(res, 200, out);
        return true;
      }

      if (method === "GET" && pathname === "/api/router/logs") {
        const requestedAgent = parsedUrl.searchParams.get("agent") || null;
        const limit = Number(parsedUrl.searchParams.get("limit") || 50);
        const filterAgent = principal.isAdmin ? requestedAgent : principal.agentId;
        const logs = await store.readAuditLogs({ agentId: filterAgent, limit });
        sendJson(res, 200, { ok: true, logs, count: logs.length });
        return true;
      }

      if (method === "GET" && pathname === "/api/router/identity") {
        sendJson(res, 200, peerMesh.getPublicIdentity());
        return true;
      }

      if (method === "GET" && pathname === "/api/router/peers") {
        authGate.requireAdmin(principal);
        const peers = peerMesh.listPeers();
        sendJson(res, 200, { ok: true, peers, count: peers.length });
        return true;
      }

      if (method === "POST" && pathname === "/api/router/peers") {
        authGate.requireAdmin(principal);
        const { body } = await readBoundedJson(req, MAX_ADMIN_JSON_BYTES);
        const peer = await peerMesh.addPeer(body);
        await store.appendAudit({
          event: "peer.added",
          peer_id: peer.peer_id,
          url: peer.url,
          fingerprint: peer.fingerprint,
          allowed_agents: peer.allowed_agents,
        });
        sendJson(res, 201, { ok: true, peer });
        return true;
      }

      const peerPingMatch = pathname.match(/^\/api\/router\/peers\/([^/]+)\/ping$/);
      if (method === "POST" && peerPingMatch) {
        authGate.requireAdmin(principal);
        const peerId = decodeURIComponent(peerPingMatch[1]);
        if (!peerMesh.getPeer(peerId)) {
          throw createHttpError(404, `Trusted peer "${peerId}" not found.`, {
            code: "PeerNotFound",
          });
        }
        const out = await peerMesh.pingPeer(peerId);
        sendJson(res, out.ok ? 200 : out.status || 502, out);
        return true;
      }

      const peerDeleteMatch = pathname.match(/^\/api\/router\/peers\/([^/]+)$/);
      if (method === "DELETE" && peerDeleteMatch) {
        authGate.requireAdmin(principal);
        const peerId = decodeURIComponent(peerDeleteMatch[1]);
        const out = await peerMesh.removePeer(peerId);
        await store.appendAudit({
          event: "peer.removed",
          peer_id: peerId,
        });
        sendJson(res, 200, out);
        return true;
      }

      if (method === "GET" && pathname === "/api/router/upstream") {
        authGate.requireAdmin(principal);
        const upstreamId = peerMesh.getUpstreamPeerId();
        sendJson(res, 200, {
          ok: true,
          upstream_peer_id: upstreamId,
          peer: upstreamId ? peerMesh.getPeer(upstreamId) : null,
        });
        return true;
      }

      if (method === "POST" && pathname === "/api/router/upstream") {
        authGate.requireAdmin(principal);
        const { body } = await readBoundedJson(req, MAX_ADMIN_JSON_BYTES);
        const rawPeerId = body.peer_id ?? body.peerId ?? body.id ?? null;
        const out = await peerMesh.setUpstreamPeerId(rawPeerId);
        await store.appendAudit({
          event: out.upstream_peer_id ? "upstream.set" : "upstream.cleared",
          peer_id: out.upstream_peer_id,
        });
        sendJson(res, 200, out);
        return true;
      }

      if (method === "DELETE" && pathname === "/api/router/upstream") {
        authGate.requireAdmin(principal);
        const out = await peerMesh.setUpstreamPeerId(null);
        await store.appendAudit({
          event: "upstream.cleared",
          peer_id: null,
        });
        sendJson(res, 200, out);
        return true;
      }

      if (method === "GET" && pathname === "/api/router/published") {
        authGate.requireAdmin(principal);
        const endpoints = publishedRegistry.listAdmin();
        sendJson(res, 200, { ok: true, endpoints, count: endpoints.length });
        return true;
      }

      if (method === "POST" && pathname === "/api/router/published") {
        authGate.requireAdmin(principal);
        const { body } = await readBoundedJson(req, MAX_ADMIN_JSON_BYTES);
        const agentId = String(body.agent_id || body.agentId || "").trim();
        const registered = await store.getRegisteredAgent(agentId);
        if (!registered) {
          throw createHttpError(404, `Agent "${agentId}" is not registered.`, {
            code: "AgentNotFound",
            fix: `Create the agent first via \`agentnet create ${agentId}\`.`,
          });
        }
        const endpoint = await publishedRegistry.publish(body);
        await store.appendAudit({
          event: "published.created",
          slug: endpoint.slug,
          agent_id: endpoint.agent_id,
          cost_credits: endpoint.cost_credits,
        });
        sendJson(res, 201, { ok: true, endpoint });
        return true;
      }

      const publishedDeleteMatch = pathname.match(/^\/api\/router\/published\/([^/]+)$/);
      if (method === "DELETE" && publishedDeleteMatch) {
        authGate.requireAdmin(principal);
        const slug = decodeURIComponent(publishedDeleteMatch[1]);
        const out = await publishedRegistry.unpublish(slug);
        await store.appendAudit({
          event: "published.removed",
          slug,
        });
        sendJson(res, 200, out);
        return true;
      }

      if (method === "GET" && pathname === "/api/router/tenants") {
        authGate.requireAdmin(principal);
        const tenants = tenantLedger.listTenants();
        sendJson(res, 200, { ok: true, tenants, count: tenants.length });
        return true;
      }

      if (method === "POST" && pathname === "/api/router/tenants") {
        authGate.requireAdmin(principal);
        const { body } = await readBoundedJson(req, MAX_ADMIN_JSON_BYTES);
        const created = await tenantLedger.createTenant(body);
        await store.appendAudit({
          event: "tenant.created",
          tenant_id: created.tenant.tenant_id,
          credits_balance: created.tenant.credits_balance,
          rpm_limit: created.tenant.rpm_limit,
          max_concurrency: created.tenant.max_concurrency,
        });
        sendJson(res, 201, created);
        return true;
      }

      if (method === "GET" && pathname === "/api/router/tenants/usage") {
        authGate.requireAdmin(principal);
        const out = await tenantLedger.getUsage(null);
        sendJson(res, 200, out);
        return true;
      }

      const tenantActionMatch = pathname.match(/^\/api\/router\/tenants\/([^/]+)\/(topup|revoke|usage)$/);
      if (tenantActionMatch) {
        authGate.requireAdmin(principal);
        const tenantId = decodeURIComponent(tenantActionMatch[1]);
        const action = tenantActionMatch[2];
        if (method === "POST" && action === "topup") {
          const { body } = await readBoundedJson(req, MAX_ADMIN_JSON_BYTES);
          const out = await tenantLedger.topupTenant(tenantId, body.credits);
          await store.appendAudit({
            event: "tenant.topup",
            tenant_id: tenantId,
            added_credits: out.added_credits,
            credits_balance: out.tenant.credits_balance,
          });
          sendJson(res, 200, out);
          return true;
        }
        if (method === "POST" && action === "revoke") {
          const out = await tenantLedger.revokeTenant(tenantId);
          await store.appendAudit({
            event: "tenant.revoked",
            tenant_id: tenantId,
          });
          sendJson(res, 200, out);
          return true;
        }
        if (method === "GET" && action === "usage") {
          const out = await tenantLedger.getUsage(tenantId);
          sendJson(res, 200, out);
          return true;
        }
      }

      if (method === "GET" && pathname === "/api/agents") {
        const agents = await supervisor.listAgents();
        sendJson(res, 200, { ok: true, agents });
        return true;
      }

      if (method === "POST" && pathname === "/api/agents") {
        authGate.requireAdmin(principal);
        const { body } = await readBoundedJson(req, MAX_ADMIN_JSON_BYTES);
        const created = await supervisor.createAgent(body);
        const newAgentId = created.agent?.agent_id || body.agent_id;
        const overview =
          body.avatar_archetype !== undefined
            ? await overviewManager.setProfile(newAgentId, {
                avatar_archetype: body.avatar_archetype,
              })
            : overviewManager.getOverview(newAgentId, created.agent?.manifest);
        sendJson(res, 201, { ...created, overview });
        return true;
      }

      if (method === "POST" && pathname === "/api/agents/import-local") {
        sendJson(res, 404, {
          ok: false,
          code: "LegacyImportLocalRemoved",
          error:
            "Legacy import-local CLI importer is retired; create Super Agents via POST /node/agents or `agentnet agent create`.",
        });
        return true;
      }

      const agentActionMatch = pathname.match(/^\/api\/agents\/([^/]+)(?:\/([^/]+))?$/);
      if (agentActionMatch) {
        const agentId = decodeURIComponent(agentActionMatch[1]);
        const action = agentActionMatch[2] || "";

        if (method === "GET" && !action) {
          let detail = null;
          try {
            detail = await supervisor.inspectAgent(agentId);
          } catch (err) {
            const sa = superAgentRegistry?.getAgent(agentId);
            if (!sa || err?.code !== "AgentNotFound") throw err;
            const resolvedName = sa.name || sa.displayName || sa.sa_id;
            detail = {
              ...sa,
              agent_id: sa.sa_id,
              name: resolvedName,
              displayName: resolvedName,
              role: sa.purpose || "",
              cli_driver: "dsh",
              state: sa.status || "active",
            };
          }
          sendJson(res, 200, { ok: true, agent: detail });
          return true;
        }

        if (method === "DELETE" && !action) {
          authGate.requireAdmin(principal);
          const purge =
            parsedUrl.searchParams.get("purge") === "true" ||
            parsedUrl.searchParams.get("purge") === "1";
          const out = await supervisor.removeAgent(agentId, { purge });
          sendJson(res, 200, out);
          return true;
        }

        if (method === "POST" && action === "start") {
          authGate.requireAdmin(principal);
          const { body } = await readBoundedJson(req, MAX_ADMIN_JSON_BYTES);
          const agent = await supervisor.startAgent(agentId, {
            promoteDaemon: Boolean(body.daemon),
            reason: "api_start",
          });
          sendJson(res, 200, { ok: true, agent });
          return true;
        }

        if (method === "POST" && action === "stop") {
          authGate.requireAdmin(principal);
          const out = await supervisor.stopAgent(agentId);
          sendJson(res, 200, out);
          return true;
        }

        if (method === "POST" && action === "pause-wake") {
          authGate.requireAdmin(principal);
          const { body } = await readBoundedJson(req, MAX_ADMIN_JSON_BYTES);
          const paused = body.paused !== false;
          routerEngine.setWakePaused(agentId, paused);
          if (superAgentRegistry?.getAgent(agentId)) {
            await superAgentRegistry.setAgentStatus(agentId, paused ? "paused" : "active").catch(() => null);
          }
          const overview = await overviewManager.setPaused(agentId, paused);
          sendJson(res, 200, { ok: true, agent_id: agentId, wake_paused: paused, paused, overview });
          return true;
        }

        if (method === "POST" && action === "heartbeat") {
          const { body } = await readBoundedJson(req, MAX_ADMIN_JSON_BYTES);
          const out = await supervisor.handleHeartbeat(agentId, body, principal);
          sendJson(res, 200, out);
          return true;
        }

        if (method === "GET" && action === "logs") {
          const tail = Number(parsedUrl.searchParams.get("tail") || 50);
          const out = await supervisor.readAgentLogs(agentId, { tail }, principal);
          sendJson(res, 200, out);
          return true;
        }

        if (method === "PUT" && action === "docs") {
          authGate.requireAdmin(principal);
          const sa = superAgentRegistry?.getAgent(agentId);
          try {
            await supervisor.inspectAgent(agentId);
          } catch (err) {
            if (!sa || err?.code !== "AgentNotFound") throw err;
          }
          const { body } = await readBoundedJson(req, MAX_ADMIN_JSON_BYTES);
          const file = String(body.file || "").trim();
          if (!ALLOWED_AGENT_DOCS.has(file)) {
            throw createHttpError(
              400,
              `Invalid doc file "${file}". Allowed: ${Array.from(ALLOWED_AGENT_DOCS).join(", ")}.`,
              { code: "InvalidDocFile" },
            );
          }
          if (typeof body.content !== "string") {
            throw createHttpError(400, "Doc content must be a string.", { code: "InvalidDocContent" });
          }
          const docPath = path.join(store.getAgentDir(agentId), file);
          await writeFileAtomic(docPath, body.content, { mode: 0o600 });
          await store.appendAudit({
            event: "agent.doc.updated",
            agent_id: agentId,
            file,
          });
          sendJson(res, 200, {
            ok: true,
            agent_id: agentId,
            file,
            bytes: Buffer.byteLength(body.content, "utf8"),
          });
          return true;
        }
      }

      sendJson(res, 404, { ok: false, code: "NotFound", error: `Unknown router route: ${method} ${pathname}` });
      return true;
    } catch (err) {
      sendError(res, err);
      return true;
    }
  }

  async function getConsoleSnapshot({ loopbackAutoAuth = false, viewerAuth = null } = {}) {
    const [rawAgents, usageMap, rawDlq, rawAudit, rawRemoteAgents] = await Promise.all([
      supervisor.listAgents(),
      blobStore.getAllBucketUsage(),
      store.getDlqMessages(null),
      store.readAuditLogs({ limit: 30 }),
      peerMesh.listRemoteAgents({ timeoutMs: 1200 }).catch(() => []),
    ]);

    const cliDrivers = detectAvailableCliDrivers();
    const inboxItems = store.listInboxItems({ limit: 80 });
    const youQueue = store.listYouQueue({ limit: 30 });
    const ident = peerMesh.getPublicIdentity();
    const rawPeers = peerMesh.listPeers();
    const rawPublished = publishedRegistry.listAdmin();
    const rawTenants = tenantLedger.listTenants();
    const rawTraces = store.listTraces({ limit: 50 });

    const dlqByAgent = new Map();
    for (const d of rawDlq) {
      const aid = d.agent_id || d.envelope?.to || "";
      if (aid) dlqByAgent.set(aid, (dlqByAgent.get(aid) || 0) + 1);
    }

    const allThreads = threadStore.list();
    const allWorkers = workerPool.listWorkers();
    const routerSessions = routerSessionManager.listSessions();
    const routerSessionMap = new Map(routerSessions.map((rs) => [rs.agent_id, rs]));
    const watchdogStatus = watchdog.getStatus();
    const byomNodes = byomRegistry.listNodes();

    const home = store.agentnetHome;
    const supervisorAgents = rawAgents
      .filter((a) => !isLegacyCliRecord(a.agent_id, a.cli_driver))
      .map((a) => {
        const hops = store.listTraceHopsForAgent(a.agent_id, { limit: 1 });
        const lastHop = hops[hops.length - 1] || null;
        const overview = overviewManager.getOverview(a.agent_id, a.manifest);
        const agentThreads = allThreads.filter((th) => (th.sa_id || th.target_agent_id) === a.agent_id);
        const activeWorkers = allWorkers.filter(
          (w) => (w.sa_id || w.agent_id) === a.agent_id && (w.status === "running" || w.status === "starting" || w.status === "idle"),
        ).length;
        const rs = routerSessionMap.get(a.agent_id) || null;
        const resolvedName = a.name || a.manifest?.name || a.agent_id;
        return {
          agent_id: a.agent_id,
          name: resolvedName,
          displayName: resolvedName,
          role: scrubConsoleText(a.role || "", 200, { redactPaths: true, agentnetHome: home }),
          capabilities: Array.isArray(a.capabilities)
            ? a.capabilities.map((c) => scrubConsoleText(c, 64, { redactPaths: true, agentnetHome: home }))
            : [],
          routing_keywords: Array.isArray(a.routing_keywords)
            ? a.routing_keywords.map((k) => scrubConsoleText(k, 48, { redactPaths: true, agentnetHome: home }))
            : [],
          topics: Array.isArray(a.topics)
            ? a.topics.map((t) => scrubConsoleText(t, 96, { redactPaths: true, agentnetHome: home }))
            : [],
          pixel_color: a.pixel_color || null,
          agent_preset: a.agent_preset || (DSH_ROLE_PRESETS.includes(a.agent_id) ? a.agent_id : "coder"),
          model_route:
            a.model_route ||
            DEFAULT_MODEL_ROUTES[a.agent_preset] ||
            DEFAULT_MODEL_ROUTES.coder,
          cli_driver: a.cli_driver || "dsh",
          cli_version: cliDrivers[a.cli_driver || "dsh"]?.version || null,
          cli_ready: Boolean(cliDrivers[a.cli_driver || "dsh"]?.ready),
          sandbox_driver: a.sandbox?.driver || a.manifest?.sandbox?.driver || "dir",
          mode: a.mode || "on_demand",
          state: a.state || "dormant",
          pid: a.pid ?? null,
          inbox_pending: Number(a.inbox_count || 0),
          dlq_count: Number(dlqByAgent.get(a.agent_id) || 0),
          cli_session_id: a.cli_session_id || null,
          total_turns: Number(a.total_turns || 0),
          storage_used_bytes: Number(usageMap.get(a.agent_id)?.used_bytes || 0),
          max_storage_bytes: Number(a.manifest?.storage?.max_bytes || blobStore.defaultBucketQuotaBytes),
          avatar_archetype: overview.avatar_archetype,
          overview,
          thread_count: agentThreads.length,
          active_workers: activeWorkers,
          fast_path_bypasses: Number(rs?.stats?.fast_path_bypasses || 0),
          last_activity: lastHop
            ? scrubConsoleText(
                lastHop.error || lastHop.text_preview || `${lastHop.from} → ${lastHop.resolved_to}`,
                80,
                { redactPaths: true, agentnetHome: home },
              )
            : "",
        };
      });
    const supervisorMap = new Map(supervisorAgents.map((a) => [a.agent_id, a]));

    const upstreamPeerId = peerMesh.getUpstreamPeerId();
    const peers = rawPeers.map((p) => ({
      peer_id: p.peer_id,
      url: p.url,
      fingerprint: p.fingerprint,
      allowed_agents: Array.isArray(p.allowed_agents) ? [...p.allowed_agents] : ["*"],
      is_upstream: p.peer_id === upstreamPeerId,
    }));

    const remote_agents = rawRemoteAgents.map((ra) => ({
      agent_id: ra.agent_id,
      peer_id: ra.peer_id,
      address: ra.address,
      role: scrubConsoleText(ra.role || "", 160, { redactPaths: true, agentnetHome: home }),
      cli_driver: ra.cli_driver || "mock",
      capabilities: Array.isArray(ra.capabilities) ? ra.capabilities : [],
      topics: Array.isArray(ra.topics) ? ra.topics : [],
      state: ra.state || "dormant",
      is_upstream: ra.peer_id === upstreamPeerId,
    }));

    const published = rawPublished.map((ep) => ({
      slug: ep.slug,
      agent_id: ep.agent_id,
      title: scrubConsoleText(ep.title || ep.slug, 120, { redactPaths: true, agentnetHome: home }),
      cost_credits: Number(ep.cost_credits ?? 0),
      invoke_count: Number(ep.invoke_count || 0),
      scrub_triggers: Number(ep.scrub_triggers || 0),
      scrub_redactions: Number(ep.scrub_redactions || 0),
      active: ep.active !== false,
    }));

    const tenants = rawTenants.map((t) => ({
      tenant_id: t.tenant_id,
      name: scrubConsoleText(t.name || t.tenant_id, 120, { redactPaths: true, agentnetHome: home }),
      credits_balance: Number(t.credits_balance || 0),
      credits_used: Number(t.credits_used || 0),
      rpm_limit: Number(t.rpm_limit || 0),
      max_concurrency: Number(t.max_concurrency || 0),
      revoked: Boolean(t.revoked),
      scrub_redactions: Number(t.scrub_redactions || 0),
    }));

    const dlq = rawDlq.map((d) => ({
      msg_id: d.msg_id,
      trace_id: d.envelope?.trace_id || store.getTraceHop(d.msg_id)?.trace_id || null,
      to: d.agent_id || d.envelope?.to || "",
      from: d.envelope?.from || "",
      attempts: Number(d.attempts || 0),
      last_error: scrubConsoleText(d.last_error || "", 240, { redactPaths: true, agentnetHome: home }),
      dead_lettered_at: d.dead_lettered_at || null,
    }));

    const traces = rawTraces.map((tr) => ({
      ...tr,
      hops: (tr.hops || []).map((h) => sanitizeTraceHop(h, { agentnetHome: home })),
    }));

    const recent_audit = rawAudit.map((row) => sanitizeAuditEntry(row, { agentnetHome: home }));

    const rawNodeAgents = superAgentRegistry ? superAgentRegistry.listAgents() : [];
    const node_agents = await Promise.all(
      rawNodeAgents.map(async (sa) => {
        const sup = supervisorMap.get(sa.sa_id) || null;
        const bgSummary = bgTruth ? await bgTruth.getSummary(sa.sa_id).catch(() => null) : null;
        const activeWorkers = allWorkers.filter(
          (w) => (w.sa_id || w.agent_id) === sa.sa_id && (w.status === "running" || w.status === "starting" || w.status === "idle"),
        ).length;
        const resolvedName = sa.name || sa.displayName || sup?.name || sa.sa_id;
        const overview = overviewManager.getOverview(sa.sa_id, {
          avatar_archetype: sa.avatar_archetype || sup?.avatar_archetype || null,
        });
        const agentThreads = allThreads.filter((th) => (th.sa_id || th.target_agent_id) === sa.sa_id);
        const rs = routerSessionMap.get(sa.sa_id) || null;
        const hops = store.listTraceHopsForAgent(sa.sa_id, { limit: 1 });
        const lastHop = hops[hops.length - 1] || null;
        return {
          ...sa,
          name: resolvedName,
          displayName: resolvedName,
          avatar_archetype: overview.avatar_archetype,
          pixel_color: sa.pixel_color || sup?.pixel_color || null,
          overview,
          activeWorkers,
          active_workers: activeWorkers,
          thread_count: agentThreads.length,
          fast_path_bypasses: Number(rs?.stats?.fast_path_bypasses || 0),
          inbox_pending: sup ? sup.inbox_pending : 0,
          dlq_count: Number(dlqByAgent.get(sa.sa_id) || 0),
          last_activity: lastHop
            ? scrubConsoleText(
                lastHop.error || lastHop.text_preview || `${lastHop.from} → ${lastHop.resolved_to}`,
                80,
                { redactPaths: true, agentnetHome: home },
              )
            : "",
          ...(bgSummary ? { bg: bgSummary } : {}),
        };
      }),
    );

    const nodeSaIdSet = new Set(node_agents.map((sa) => sa.sa_id));
    const agents = [
      ...node_agents.map((sa) => {
        const sup = supervisorMap.get(sa.sa_id) || null;
        const modelRoute = sa.leadModel
          ? `${sa.leadModel.provider}/${sa.leadModel.model}`
          : sup?.model_route || DEFAULT_MODEL_ROUTES.coder;
        return {
          ...(sup || {}),
          agent_id: sa.sa_id,
          sa_id: sa.sa_id,
          subdomain: sa.subdomain || sa.sa_id,
          name: sa.name,
          displayName: sa.displayName,
          purpose: sa.purpose || sup?.role || "",
          role: scrubConsoleText(sa.purpose || sup?.role || "", 200, { redactPaths: true, agentnetHome: home }),
          capabilities: Array.isArray(sa.capabilities) ? sa.capabilities : sup?.capabilities || [],
          topics: Array.isArray(sa.topics) ? sa.topics : sup?.topics || [],
          routing_keywords: Array.isArray(sa.routing_keywords) ? sa.routing_keywords : sup?.routing_keywords || [],
          pixel_color: sa.pixel_color || sup?.pixel_color || null,
          avatar_archetype: sa.avatar_archetype,
          overview: sa.overview,
          leadSessionId: sa.leadSessionId || null,
          leadModel: sa.leadModel || null,
          partnerModel: sa.partnerModel || null,
          bg: sa.bg || null,
          agent_preset: sup?.agent_preset || "lead",
          model_route: modelRoute,
          cli_driver: sup?.cli_driver || "dsh",
          cli_version: sup?.cli_version || cliDrivers.dsh?.version || null,
          cli_ready: sup ? sup.cli_ready : Boolean(cliDrivers.dsh?.ready),
          sandbox_driver: sup?.sandbox_driver || "sandbox-dir",
          mode: sup?.mode || "on_demand",
          state: sup?.state || sa.status || "active",
          pid: sup?.pid ?? null,
          inbox_pending: sa.inbox_pending,
          dlq_count: sa.dlq_count,
          cli_session_id: sup?.cli_session_id || sa.leadSessionId || null,
          total_turns: sup?.total_turns || 0,
          storage_used_bytes: sup?.storage_used_bytes || Number(usageMap.get(sa.sa_id)?.used_bytes || 0),
          max_storage_bytes: sup?.max_storage_bytes || blobStore.defaultBucketQuotaBytes,
          thread_count: sa.thread_count,
          active_workers: sa.active_workers,
          fast_path_bypasses: sa.fast_path_bypasses,
          last_activity: sa.last_activity,
        };
      }),
      ...supervisorAgents.filter((a) => !nodeSaIdSet.has(a.agent_id)),
    ];

    const activeRunners = agents.filter(
      (a) =>
        a.pid !== null ||
        a.state === "idle_warm" ||
        a.state === "busy" ||
        a.state === "starting",
    ).length;
    const dormantAgents = agents.filter((a) => a.state === "dormant").length;

    const sortedCount = inboxItems.filter((i) => i.status === "sorted").length;
    const fastPathTriageCount = inboxItems.filter((i) => i.route_path === "fast_path").length;
    const activeTriageItem = inboxItems.find((i) => i.status === "sorting") || inboxItems[0] || null;

    return {
      ok: true,
      primary_sa_id: superAgentRegistry ? superAgentRegistry.getPrimarySaId() : null,
      auth: {
        loopback_auto_auth: Boolean(loopbackAutoAuth),
        tailnet_auto_auth: Boolean(
          viewerAuth?.tokenSource === "tailnet-uds" || viewerAuth?.tokenSource === "tailnet-serve",
        ),
        tailnet_login: viewerAuth?.login || null,
        viewer_via: viewerAuth?.tokenSource || (loopbackAutoAuth ? "loopback" : null),
      },
      cli_drivers: cliDrivers,
      node_identity: {
        node_id: ident?.node_id || null,
        fingerprint: ident?.fingerprint || null,
      },
      upstream_peer_id: upstreamPeerId,
      summary: {
        total_agents: agents.length,
        total_node_agents: node_agents.length,
        active_runners: activeRunners,
        dormant_agents: dormantAgents,
        peer_count: peers.length,
        published_count: published.length,
        tenant_count: tenants.length,
        dlq_count: dlq.length,
        inbox_count: inboxItems.length,
        you_count: youQueue.length,
      },
      agents,
      node_agents,
      inbox_items: inboxItems,
      you_queue: youQueue,
      router_triage: {
        total: inboxItems.length,
        sorted_count: sortedCount,
        needs_you_count: youQueue.length,
        fast_path_count: fastPathTriageCount,
        active_item: activeTriageItem,
      },
      peers,
      remote_agents,
      published,
      tenants,
      dlq,
      traces,
      recent_audit,
      v4: {
        fast_filter: {
          rules: fastFilter.getRules(),
          stats: fastFilter.getStats(),
        },
        threads: allThreads,
        thread_stats: threadStore.getStats(),
        workers: allWorkers,
        worker_stats: workerPool.getStats(),
        router_sessions: routerSessions,
        watchdog: watchdogStatus,
        byom_nodes: byomNodes,
        dsh_sessions: dshKernel.listSessions(),
        switchboard_summary: switchboard.getSummary(),
        role_presets: [...DSH_ROLE_PRESETS],
        default_model_routes: structuredClone(DEFAULT_MODEL_ROUTES),
        oauth_summary: (await oauthBridge.listFlows().catch(() => ({ flows: [] }))).flows.map((f) => ({
          provider: f.provider,
          name: f.name,
          configured: Boolean(f.configured),
          is_subscription: Boolean(f.is_subscription),
          unserved: Boolean(f.unserved),
          auth_kind: f.auth_kind || null,
        })),
      },
    };
  }

  async function getConsoleTraces({ limit = 50, onlyErrors = false } = {}) {
    const rawRemoteAgents = await peerMesh.listRemoteAgents({ timeoutMs: 1200 }).catch(() => []);
    const upstreamPeerId = peerMesh.getUpstreamPeerId();
    const rawTraces = store.listTraces({ limit, onlyErrors });
    const home = store.agentnetHome;
    const traces = rawTraces.map((tr) => ({
      ...tr,
      hops: (tr.hops || []).map((h) => sanitizeTraceHop(h, { agentnetHome: home })),
    }));
    const remote_agents = rawRemoteAgents.map((ra) => ({
      agent_id: ra.agent_id,
      peer_id: ra.peer_id,
      address: ra.address,
      role: scrubConsoleText(ra.role || "", 160, { redactPaths: true, agentnetHome: home }),
      cli_driver: ra.cli_driver || "mock",
      capabilities: Array.isArray(ra.capabilities) ? ra.capabilities : [],
      topics: Array.isArray(ra.topics) ? ra.topics : [],
      state: ra.state || "dormant",
      is_upstream: ra.peer_id === upstreamPeerId,
    }));
    return {
      ok: true,
      upstream_peer_id: upstreamPeerId,
      remote_agents,
      traces,
      count: traces.length,
    };
  }

  async function getConsoleAgentDetail(agentId) {
    if (!isValidAgentId(agentId)) {
      throw createHttpError(400, `Invalid agent_id "${agentId}".`, { code: "InvalidAgentId" });
    }
    const home = store.agentnetHome;
    const sa = superAgentRegistry ? await superAgentRegistry.resolveOrSyncAgent(agentId).catch(() => null) : null;
    let detail = null;
    try {
      detail = await supervisor.inspectAgent(agentId);
    } catch (err) {
      if (!sa || err?.code !== "AgentNotFound") throw err;
    }
    if (!detail && !sa) {
      throw createHttpError(404, `Agent "${agentId}" not found.`, { code: "AgentNotFound" });
    }
    const resolvedSaName = sa ? sa.name || sa.displayName || sa.sa_id : null;
    const syntheticManifest = !detail && sa
      ? {
          agent_id: sa.sa_id,
          name: resolvedSaName,
          role: sa.purpose,
          avatar_archetype: sa.avatar_archetype || null,
          capabilities: sa.capabilities,
          topics: sa.topics,
          agent_preset: "lead",
          model_route: `${sa.leadModel.provider}/${sa.leadModel.model}`,
          sandbox: { driver: "sandbox-dir", workspace_dir: path.join(store.agentsDir, sa.sa_id) },
          storage: { max_bytes: blobStore.defaultBucketQuotaBytes },
        }
      : {
          ...(detail.manifest || {}),
          ...(sa?.avatar_archetype && !detail.manifest?.avatar_archetype ? { avatar_archetype: sa.avatar_archetype } : {}),
        };
    if (!detail) {
      detail = {
        agent_id: sa.sa_id,
        name: resolvedSaName,
        displayName: resolvedSaName,
        role: sa.purpose,
        capabilities: sa.capabilities,
        topics: sa.topics,
        cli_driver: "dsh",
        agent_preset: "lead",
        model_route: `${sa.leadModel.provider}/${sa.leadModel.model}`,
        sandbox: { driver: "sandbox-dir", workspace_dir: path.join(store.agentsDir, sa.sa_id) },
        mode: "on_demand",
        state: sa.status || "active",
        pid: null,
        cli_session_id: sa.leadSessionId || null,
        total_turns: 0,
        manifest: syntheticManifest,
      };
    }
    const agentDir = store.getAgentDir(agentId);
    const [usage, dlqEntries, pendingInbox, runnerRows, bgInspect] = await Promise.all([
      blobStore.getBucketUsage(agentId),
      store.getDlqMessages(agentId),
      store.getPendingInbox(agentId),
      readJsonl(store.getAgentLogsPath(agentId)),
      sa && bgTruth ? bgTruth.inspectBg(sa.sa_id).catch(() => null) : Promise.resolve(null),
    ]);

    const docs = {};
    for (const docName of ALLOWED_AGENT_DOCS) {
      try {
        const rawDoc = await readFile(path.join(agentDir, docName), "utf8");
        docs[docName] = scrubConsoleText(rawDoc, 65_536, { redactPaths: true, agentnetHome: home });
      } catch {
        docs[docName] = "";
      }
    }

    const stepsByMsgId = new Map();
    for (const row of runnerRows.slice(-400)) {
      const mid = row?.msg_id;
      if (!mid) continue;
      if (!stepsByMsgId.has(mid)) stepsByMsgId.set(mid, []);
      if (
        row.event === "turn.progress" ||
        row.event === "turn.end" ||
        row.event === "turn.error" ||
        row.event === "turn.start"
      ) {
        stepsByMsgId.get(mid).push({
          ts: row.ts || null,
          event: row.event,
          stage: row.stage || null,
          tool: row.tool || null,
          exit_code: row.exit_code ?? null,
          error: row.error ? scrubConsoleText(row.error, 200, { redactPaths: true, agentnetHome: home }) : null,
        });
      }
    }

    const dlqByMsgId = new Map();
    for (const d of dlqEntries) {
      dlqByMsgId.set(d.msg_id, d);
    }

    const hops = store.listTraceHopsForAgent(agentId, { limit: 120 });
    const seenMsgIds = new Set();
    const timeline = [];
    for (const hop of hops) {
      seenMsgIds.add(hop.msg_id);
      const dlqEntry = dlqByMsgId.get(hop.msg_id);
      const isDead = Boolean(dlqEntry) || hop.status === "dead_lettered";
      timeline.push({
        ...sanitizeTraceHop(hop, { agentnetHome: home }),
        can_replay: isDead,
        last_error: dlqEntry
          ? scrubConsoleText(dlqEntry.last_error || "", 240, { redactPaths: true, agentnetHome: home })
          : hop.error,
        steps: stepsByMsgId.get(hop.msg_id) || [],
      });
    }

    for (const d of dlqEntries) {
      if (seenMsgIds.has(d.msg_id)) continue;
      seenMsgIds.add(d.msg_id);
      timeline.push({
        msg_id: d.msg_id,
        parent_msg_id: d.envelope?.parent_msg_id || d.envelope?.reply_to || null,
        trace_id: d.envelope?.trace_id || null,
        from: scrubConsoleText(d.envelope?.from || "owner", 96, { redactPaths: true, agentnetHome: home }),
        to: agentId,
        resolved_to: agentId,
        exchange_mode: d.envelope?.exchange_mode || "direct",
        kind: d.envelope?.kind || "task.request",
        hop_count: Number(d.envelope?.hop_count || 0),
        status: "dead_lettered",
        attempts: Number(d.attempts || 0),
        error_code: "DeadLettered",
        error: scrubConsoleText(d.last_error || "delivery failed", 200, { redactPaths: true, agentnetHome: home }),
        last_error: scrubConsoleText(d.last_error || "delivery failed", 240, { redactPaths: true, agentnetHome: home }),
        text_preview: scrubConsoleText(d.envelope?.text || "", 120, { redactPaths: true, agentnetHome: home }),
        created_at: d.envelope?.created_at || d.dead_lettered_at || null,
        updated_at: d.dead_lettered_at || null,
        can_replay: true,
        steps: stepsByMsgId.get(d.msg_id) || [],
      });
    }

    timeline.sort((a, b) =>
      String(a.created_at || a.updated_at || "").localeCompare(String(b.created_at || b.updated_at || "")),
    );

    const agentPublished = publishedRegistry
      .listAdmin()
      .filter((ep) => ep.agent_id === agentId)
      .map((ep) => ({
        slug: ep.slug,
        agent_id: ep.agent_id,
        title: scrubConsoleText(ep.title || ep.slug, 120, { redactPaths: true, agentnetHome: home }),
        description: scrubConsoleText(ep.description || "", 240, { redactPaths: true, agentnetHome: home }),
        cost_credits: Number(ep.cost_credits ?? 0),
        rpm_override: ep.rpm_override ?? null,
        scrub_enabled: ep.scrub_enabled !== false,
        invoke_count: Number(ep.invoke_count || 0),
        scrub_triggers: Number(ep.scrub_triggers || 0),
        scrub_redactions: Number(ep.scrub_redactions || 0),
        active: ep.active !== false,
      }));

    const rawTenants = tenantLedger.listTenants();
    const tenants = rawTenants.map((t) => ({
      tenant_id: t.tenant_id,
      name: scrubConsoleText(t.name || t.tenant_id, 120, { redactPaths: true, agentnetHome: home }),
      credits_balance: Number(t.credits_balance || 0),
      credits_used: Number(t.credits_used || 0),
      rpm_limit: Number(t.rpm_limit || 0),
      max_concurrency: Number(t.max_concurrency || 0),
      revoked: Boolean(t.revoked),
      scrub_redactions: Number(t.scrub_redactions || 0),
    }));

    const tenantsSummary = {
      active_tenants: tenants.filter((t) => !t.revoked).length,
      total_credits_used: tenants.reduce((acc, t) => acc + t.credits_used, 0),
      total_scrub_redactions: agentPublished.reduce((acc, p) => acc + p.scrub_redactions, 0),
    };

    const overview = overviewManager.getOverview(agentId, syntheticManifest);
    const routerSession = await routerSessionManager.getSession(agentId).catch(() => null);
    const threads = threadStore.list({ agentId });
    const workers = workerPool.listWorkers({ agentId });
    const dshSessions = dshKernel.listSessions({ agentId });
    const watchdogReports = watchdog.getStatus().recent_reports.filter((r) => r.agent_id === agentId);

    const finalName = resolvedSaName || detail.name || detail.agent_id;
    const agent = {
      agent_id: detail.agent_id,
      name: finalName,
      displayName: finalName,
      purpose: sa?.purpose || detail.role || "",
      role: scrubConsoleText(sa?.purpose || detail.role || "", 200, { redactPaths: true, agentnetHome: home }),
      capabilities: Array.isArray(detail.capabilities) ? detail.capabilities : [],
      topics: Array.isArray(detail.topics) ? detail.topics : [],
      cli_driver: detail.cli_driver || "dsh",
      agent_preset: detail.agent_preset || "coder",
      model_route: detail.model_route || DEFAULT_MODEL_ROUTES.coder,
      sandbox_driver: detail.sandbox?.driver || detail.manifest?.sandbox?.driver || "dir",
      mode: detail.mode || "on_demand",
      state: detail.state || "dormant",
      pid: detail.pid ?? null,
      cli_session_id: detail.cli_session_id || null,
      total_turns: Number(detail.total_turns || 0),
      storage_used_bytes: Number(usage?.used_bytes || 0),
      max_storage_bytes: Number(detail.manifest?.storage?.max_bytes || blobStore.defaultBucketQuotaBytes),
      workspace_dir: scrubConsoleText(
        detail.sandbox?.mount_path || detail.manifest?.sandbox?.workspace_dir || "",
        240,
        { redactPaths: true, agentnetHome: home },
      ),
      inbox_pending: Number(pendingInbox.pending?.length || detail.inbox_count || 0),
      dlq_count: dlqEntries.length,
      avatar_archetype: overview.avatar_archetype,
      overview,
      published: agentPublished,
      tenants_summary: tenantsSummary,
      ...(sa
        ? {
            sa_id: sa.sa_id,
            subdomain: sa.subdomain,
            leadSessionId: sa.leadSessionId,
            leadModel: sa.leadModel,
            partnerModel: sa.partnerModel,
          }
        : {}),
    };

    return {
      ok: true,
      agent,
      super_agent: sa || null,
      bg: bgInspect || null,
      overview,
      router_session: routerSession,
      threads,
      workers,
      dsh_sessions: dshSessions,
      watchdog_reports: watchdogReports,
      timeline,
      docs,
      published: agentPublished,
      tenants,
    };
  }

  async function close() {
    await leadPartnerOrchestrator.close();
    watchdog.close();
    routerSessionManager.close();
    await dshKernel.close();
    await supervisor.close();
    routerEngine.close();
  }

  return {
    store,
    authGate,
    blobStore,
    peerMesh,
    tenantLedger,
    publishedRegistry,
    traceScrubber,
    routerEngine,
    supervisor,
    fastFilter,
    threadStore,
    refGraph,
    byomRegistry,
    overviewManager,
    dshKernel,
    superAgentRegistry,
    oauthBridge,
    switchboard,
    handManager,
    workerPool,
    routerSessionManager,
    watchdog,
    inboxTriage,
    leadPartnerOrchestrator,
    bgTruth,
    init,
    onServerListening,
    handleRequest,
    getConsoleSnapshot,
    getConsoleTraces,
    getConsoleAgentDetail,
    close,
  };
}
