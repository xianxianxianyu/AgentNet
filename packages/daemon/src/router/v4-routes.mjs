import { createHttpError, isValidAgentId } from "./router-store.mjs";

const MAX_V4_JSON_BYTES = 256 * 1024;

async function resolveKnownAgent(agentId, { supervisor, superAgentRegistry = null } = {}) {
  const sa = superAgentRegistry ? superAgentRegistry.getAgent(agentId) : null;
  let info = null;
  try {
    info = await supervisor.inspectAgent(agentId);
  } catch (err) {
    if (!sa || err?.code !== "AgentNotFound") throw err;
  }
  if (!info && !sa) {
    throw createHttpError(404, `Agent "${agentId}" not found.`, { code: "AgentNotFound" });
  }
  return { sa, info };
}

export async function handleV4Request({
  req,
  res,
  pathname,
  method,
  parsedUrl,
  authGate,
  authCtx = undefined,
  supervisor,
  superAgentRegistry = null,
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
} = {}) {
  const isV4Path =
    pathname === "/api/router/filter-rules" ||
    pathname === "/api/router/trigger" ||
    pathname === "/api/threads" ||
    pathname.startsWith("/api/threads/") ||
    pathname === "/api/workers" ||
    pathname.startsWith("/api/workers/") ||
    pathname === "/api/refgraph/recall" ||
    pathname.startsWith("/api/watchdog/") ||
    pathname === "/api/byom/nodes" ||
    pathname.startsWith("/api/byom/nodes/");

  const agentV4Match = pathname.match(/^\/api\/agents\/([^/]+)(?:\/(.+))?$/);
  const agentV4Sub = agentV4Match ? agentV4Match[2] || "" : "";
  const isAgentV4 =
    Boolean(agentV4Match) &&
    ((method === "PATCH" && !agentV4Sub) ||
      agentV4Sub === "overview" ||
      agentV4Sub === "trigger" ||
      agentV4Sub === "router-session" ||
      agentV4Sub === "router-session/tool-check" ||
      agentV4Sub === "speculative" ||
      agentV4Sub === "tool-activity" ||
      agentV4Sub === "approvals" ||
      /^approvals\/[^/]+\/resolve$/.test(agentV4Sub));

  if (!isV4Path && !isAgentV4) {
    return false;
  }

  const principal = await authGate.authenticate(req, { authCtx });

  // --- Plane 1: FastFilter rules ---
  if (pathname === "/api/router/filter-rules") {
    if (method === "GET") {
      sendJson(res, 200, { ok: true, rules: fastFilter.getRules(), stats: fastFilter.getStats() });
      return true;
    }
    if (method === "POST") {
      authGate.requireAdmin(principal);
      const { body } = await readBoundedJson(req, MAX_V4_JSON_BYTES);
      const rules = await fastFilter.updateRules(body);
      sendJson(res, 200, { ok: true, rules, stats: fastFilter.getStats() });
      return true;
    }
  }

  // --- Trigger Ingestion (Plane 1 -> Plane 2A FastPath / Plane 2B Prefill Batch) ---
  if (method === "POST" && pathname === "/api/router/trigger") {
    authGate.requireAdminOrSelf(principal, null);
    const { body } = await readBoundedJson(req, MAX_V4_JSON_BYTES);
    const agentId = String(body.agent_id || body.to || "").trim();
    if (!isValidAgentId(agentId)) {
      throw createHttpError(400, `Invalid target agent_id "${agentId}".`, { code: "InvalidAgentId" });
    }
    const result = await routerSessionManager.ingestTrigger({
      agentId,
      from: body.from || body.sender || principal?.agentId || "owner",
      to: body.to || agentId,
      threadId: body.thread_id || null,
      channel: body.source_channel || body.channel || "cli",
      text: body.text ?? "",
      payload: body.payload || {},
      speculativeHint: Boolean(body.speculative_hint),
      ephemeral: Boolean(body.ephemeral),
      bypassFilter: Boolean(body.bypass_filter),
      waitReply: body.wait_reply !== false && parsedUrl.searchParams.get("wait_reply") !== "false",
      timeoutMs: Number(body.timeout_ms || 15_000),
    });
    sendJson(res, 200, result);
    return true;
  }

  // --- Plane 2A: Threads & Fast-Path Takeover ---
  if (method === "GET" && pathname === "/api/threads") {
    const agentId = parsedUrl.searchParams.get("agent_id") || parsedUrl.searchParams.get("agent") || null;
    const status = parsedUrl.searchParams.get("status") || null;
    const threads = threadStore.list({ agentId, status });
    sendJson(res, 200, { ok: true, threads, count: threads.length, stats: threadStore.getStats() });
    return true;
  }

  const threadMatch = pathname.match(/^\/api\/threads\/([^/]+)(?:\/(subscribe|unsubscribe|takeover|resume))?$/);
  if (threadMatch) {
    const threadId = decodeURIComponent(threadMatch[1]);
    const action = threadMatch[2] || "";
    if (method === "GET" && !action) {
      const thread = threadStore.get(threadId);
      if (!thread) throw createHttpError(404, `Thread "${threadId}" not found.`, { code: "ThreadNotFound" });
      const workers = workerPool.listWorkers({ threadId });
      sendJson(res, 200, { ok: true, thread, workers });
      return true;
    }
    if (method === "POST" && action === "subscribe") {
      authGate.requireAdmin(principal);
      const { body } = await readBoundedJson(req, MAX_V4_JSON_BYTES);
      const thread = await threadStore.subscribe(threadId, body.worker_id, {
        kind: body.kind || "cli",
        target_agent_id: body.agent_id || "",
      });
      sendJson(res, 200, { ok: true, thread });
      return true;
    }
    if (method === "POST" && action === "unsubscribe") {
      authGate.requireAdmin(principal);
      const { body } = await readBoundedJson(req, MAX_V4_JSON_BYTES);
      const thread = await threadStore.unsubscribe(threadId, body.worker_id);
      sendJson(res, 200, { ok: true, thread });
      return true;
    }
    if (method === "POST" && action === "takeover") {
      authGate.requireAdmin(principal);
      const { body } = await readBoundedJson(req, MAX_V4_JSON_BYTES);
      const thread = await threadStore.takeover(threadId, { reason: body.reason || "human_takeover" });
      sendJson(res, 200, { ok: true, thread });
      return true;
    }
    if (method === "POST" && action === "resume") {
      authGate.requireAdmin(principal);
      const thread = await threadStore.resume(threadId);
      sendJson(res, 200, { ok: true, thread });
      return true;
    }
  }

  // --- Plane 3: Concurrent WorkerPool ---
  if (method === "GET" && pathname === "/api/workers") {
    const agentId = parsedUrl.searchParams.get("agent_id") || parsedUrl.searchParams.get("agent") || null;
    const threadId = parsedUrl.searchParams.get("thread_id") || null;
    const status = parsedUrl.searchParams.get("status") || null;
    const workers = workerPool.listWorkers({ agentId, threadId, status });
    sendJson(res, 200, { ok: true, workers, count: workers.length, stats: workerPool.getStats() });
    return true;
  }

  const workerMatch = pathname.match(/^\/api\/workers\/([^/]+)(?:\/(stop))?$/);
  if (workerMatch) {
    const workerId = decodeURIComponent(workerMatch[1]);
    const action = workerMatch[2] || "";
    if (method === "GET" && !action) {
      const worker = workerPool.getWorker(workerId);
      if (!worker) throw createHttpError(404, `Worker "${workerId}" not found.`, { code: "WorkerNotFound" });
      sendJson(res, 200, { ok: true, worker });
      return true;
    }
    if (method === "POST" && action === "stop") {
      authGate.requireAdmin(principal);
      const { body } = await readBoundedJson(req, MAX_V4_JSON_BYTES);
      const worker = await routerSessionManager.stopWorker(workerId, {
        status: body.status || "stopped",
        reason: body.reason || "stopped",
      });
      sendJson(res, 200, { ok: true, worker });
      return true;
    }
  }

  // --- Plane 2C: RefGraph Chain-of-Recall ---
  if (method === "GET" && pathname === "/api/refgraph/recall") {
    const id = parsedUrl.searchParams.get("id") || "";
    const hops = Number(parsedUrl.searchParams.get("hops") || 2);
    const expandCas =
      parsedUrl.searchParams.get("expand_cas") === "1" ||
      parsedUrl.searchParams.get("expand_cas") === "true";
    const result = await refGraph.recall({ id, hops, expandCas });
    sendJson(res, 200, result);
    return true;
  }

  // --- Plane 2D: Semantic Watchdog ---
  if (method === "GET" && pathname === "/api/watchdog/status") {
    sendJson(res, 200, watchdog.getStatus());
    return true;
  }
  if (method === "POST" && pathname === "/api/watchdog/tick") {
    authGate.requireAdmin(principal);
    const { body } = await readBoundedJson(req, MAX_V4_JSON_BYTES);
    const result = await watchdog.tick({ nowMs: body.now_ms || Date.now() });
    sendJson(res, 200, result);
    return true;
  }
  if (method === "POST" && pathname === "/api/watchdog/ask") {
    authGate.requireAdmin(principal);
    const { body } = await readBoundedJson(req, MAX_V4_JSON_BYTES);
    const result = await watchdog.ask({
      question: body.question || "",
      policy_patch: body.policy_patch || null,
    });
    sendJson(res, 200, result);
    return true;
  }

  // --- Plane 3: BYOM Zero-Secret Registry ---
  if (pathname === "/api/byom/nodes") {
    if (method === "GET") {
      const nodes = byomRegistry.listNodes();
      sendJson(res, 200, { ok: true, nodes, count: nodes.length });
      return true;
    }
    if (method === "POST") {
      authGate.requireAdmin(principal);
      const { body } = await readBoundedJson(req, MAX_V4_JSON_BYTES);
      const node = await byomRegistry.registerNode(body);
      sendJson(res, 201, { ok: true, node });
      return true;
    }
  }
  const byomMatch = pathname.match(/^\/api\/byom\/nodes\/([^/]+)(?:\/(exec))?$/);
  if (byomMatch) {
    const nodeId = decodeURIComponent(byomMatch[1]);
    const action = byomMatch[2] || "";
    if (method === "DELETE" && !action) {
      authGate.requireAdmin(principal);
      const out = await byomRegistry.removeNode(nodeId);
      sendJson(res, 200, out);
      return true;
    }
    if (method === "POST" && action === "exec") {
      authGate.requireAdmin(principal);
      const { body } = await readBoundedJson(req, MAX_V4_JSON_BYTES);
      const out = await byomRegistry.execOnNode(nodeId, {
        command: body.command,
        args: body.args || [],
        cwd: body.cwd || null,
        timeoutMs: body.timeout_ms,
      });
      sendJson(res, 200, out);
      return true;
    }
  }

  // --- Per-Agent v4 Routes ---
  if (agentV4Match) {
    const agentId = decodeURIComponent(agentV4Match[1]);
    if (!isValidAgentId(agentId)) {
      throw createHttpError(400, `Invalid agent_id "${agentId}".`, { code: "InvalidAgentId" });
    }

    if (method === "GET" && agentV4Sub === "overview") {
      const { sa, info } = await resolveKnownAgent(agentId, { supervisor, superAgentRegistry });
      const manifestHint = info?.manifest || (sa ? { avatar_archetype: sa.avatar_archetype || null } : null);
      const overview = overviewManager.getOverview(agentId, manifestHint);
      const routerSession = await routerSessionManager.getSession(agentId);
      const workers = workerPool.listWorkers({ agentId });
      const threads = threadStore.list({ agentId });
      sendJson(res, 200, { ok: true, agent_id: agentId, overview, router_session: routerSession, workers, threads });
      return true;
    }

    if (method === "PATCH" && !agentV4Sub) {
      authGate.requireAdmin(principal);
      const { body } = await readBoundedJson(req, MAX_V4_JSON_BYTES);
      const { sa, info } = await resolveKnownAgent(agentId, { supervisor, superAgentRegistry });
      let updated = info;
      if (info) {
        updated = await supervisor.patchAgent(agentId, body);
      }
      let updatedSa = sa;
      if (sa && superAgentRegistry) {
        updatedSa = await superAgentRegistry.updateAgent(agentId, body);
      }
      const resolvedAgent = updated || (updatedSa ? { ...updatedSa, agent_id: updatedSa.sa_id } : null);
      const manifestHint = updated?.manifest || (updatedSa ? { avatar_archetype: updatedSa.avatar_archetype || null } : null);
      let overview = overviewManager.getOverview(agentId, manifestHint);
      if (body.avatar_archetype !== undefined) {
        overview = await overviewManager.setProfile(agentId, { avatar_archetype: body.avatar_archetype });
      }
      sendJson(res, 200, { ok: true, agent: resolvedAgent, overview });
      return true;
    }

    if (method === "POST" && agentV4Sub === "trigger") {
      authGate.requireAdminOrSelf(principal, agentId);
      const { body } = await readBoundedJson(req, MAX_V4_JSON_BYTES);
      const result = await routerSessionManager.ingestTrigger({
        agentId,
        from: body.from || body.sender || principal?.agentId || "owner",
        to: body.to || agentId,
        threadId: body.thread_id || null,
        channel: body.source_channel || body.channel || "cli",
        text: body.text ?? "",
        payload: body.payload || {},
        speculativeHint: Boolean(body.speculative_hint),
        ephemeral: Boolean(body.ephemeral),
        bypassFilter: Boolean(body.bypass_filter),
        waitReply: body.wait_reply !== false && parsedUrl.searchParams.get("wait_reply") !== "false",
        timeoutMs: Number(body.timeout_ms || 15_000),
      });
      sendJson(res, 200, result);
      return true;
    }

    if (agentV4Sub === "router-session") {
      if (method === "GET") {
        const session = await routerSessionManager.getSession(agentId);
        sendJson(res, 200, { ok: true, agent_id: agentId, router_session: session });
        return true;
      }
      if (method === "POST") {
        authGate.requireAdmin(principal);
        const { body } = await readBoundedJson(req, MAX_V4_JSON_BYTES);
        const session = await routerSessionManager.updateSession(agentId, body);
        sendJson(res, 200, { ok: true, agent_id: agentId, router_session: session });
        return true;
      }
    }

    if (method === "POST" && agentV4Sub === "router-session/tool-check") {
      authGate.requireAdminOrSelf(principal, agentId);
      const { body } = await readBoundedJson(req, MAX_V4_JSON_BYTES);
      const out = await routerSessionManager.assertToolAllowed(agentId, body.tool);
      sendJson(res, 200, { ok: true, ...out });
      return true;
    }

    if (method === "POST" && agentV4Sub === "speculative") {
      authGate.requireAdmin(principal);
      const { body } = await readBoundedJson(req, MAX_V4_JSON_BYTES);
      const out = await workerPool.runSpeculative({
        agentId,
        clue: body.clue || body.text || "",
        threadId: body.thread_id || null,
        repoPath: body.repo_path || null,
        patchFiles: body.patch_files || null,
        verifyCmd: body.verify_cmd || "",
        payload: body.payload || {},
      });
      sendJson(res, 200, out);
      return true;
    }

    if (method === "POST" && agentV4Sub === "tool-activity") {
      authGate.requireAdminOrSelf(principal, agentId);
      await resolveKnownAgent(agentId, { supervisor, superAgentRegistry });
      const { body } = await readBoundedJson(req, MAX_V4_JSON_BYTES);
      const overview = await overviewManager.recordToolActivity(agentId, body);
      sendJson(res, 200, { ok: true, overview });
      return true;
    }

    if (method === "POST" && agentV4Sub === "approvals") {
      authGate.requireAdminOrSelf(principal, agentId);
      await resolveKnownAgent(agentId, { supervisor, superAgentRegistry });
      const { body } = await readBoundedJson(req, MAX_V4_JSON_BYTES);
      const resData = await overviewManager.createApproval(agentId, body);
      sendJson(res, 201, { ok: true, ...resData });
      return true;
    }

    const resolveMatch = agentV4Sub.match(/^approvals\/([^/]+)\/resolve$/);
    if (method === "POST" && resolveMatch) {
      authGate.requireAdmin(principal);
      await resolveKnownAgent(agentId, { supervisor, superAgentRegistry });
      const { body } = await readBoundedJson(req, MAX_V4_JSON_BYTES);
      const out = await overviewManager.resolveApproval(agentId, decodeURIComponent(resolveMatch[1]), {
        decision: body.decision || "approve",
      });
      sendJson(res, 200, out);
      return true;
    }
  }

  return false;
}
