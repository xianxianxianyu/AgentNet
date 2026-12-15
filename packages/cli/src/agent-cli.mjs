import fs from "node:fs";
import path from "node:path";

import { DEFAULT_PORT, ENV_VARS } from "../../protocol/src/index.mjs";
import {
  emitError,
  emitJson,
  expandHome,
  openSseStream,
  parseFlags,
  requestJson,
  resolveAgentNetHome,
  resolveAuthToken,
  resolveRouterTarget,
  uploadBlobFile,
} from "./http-client.mjs";

function printHelp() {
  console.log(`AgentNet Super Agent CLI

Usage:
  agentnet agent list [--json]
  agentnet agent create [sa_id] --name <name> [--purpose <text>] [--capabilities <csv>] [--subdomain <slug>] [--topics <csv>] [--json]
  agentnet agent inspect <sa_id> [--json]
  agentnet agent bg <sa_id> [--compact] [--force] [--json]
  agentnet create <id> [--cli dsh|mock] [--preset router|architect|coder|researcher|watchdog]
                       [--model-route <provider/model>] [--sandbox dir|git-worktree|layerfs]
                       [--role "..."] [--caps "a,b"] [--topics "t1,t2"] [--mode on_demand|daemon]
                       [--repo <git-dir>] [--base-branch main] [--layerfs-project <proj>] [--obscura]
  agentnet ps [--json]
  agentnet inspect <id> [--json]
  agentnet start <id> [--daemon] [--json]
  agentnet stop <id> [--json]
  agentnet remove <id> [--purge] [--json]
  agentnet send --to <target> --text "<msg>" [--file <path>] [--wait-reply] [--timeout-ms 180000]
                [--thread-id <id>] [--channel cli|im|github_pr|dashboard|a2a]
  agentnet reply --to <target> --text "<msg>" [--reply-to <msg_id>] [--file <path>]
  agentnet logs <id> [--tail 50] [--follow] [--json]
  agentnet browse <url> [--agent <id>] [--dump] [--eval "<js>"] [--stealth]
                        [--allow-local-port <port>] [--timeout 30] [--json]
  agentnet publish <agent_id> --slug <slug> [--title "..."] [--cost-credits 1] [--rpm 30] [--no-scrub]
  agentnet unpublish <slug> [--json]
  agentnet published [--json]
  agentnet runner --id <id>`);
}

function padRight(text, width) {
  const s = String(text ?? "");
  return s.length >= width ? `${s} ` : s + " ".repeat(width - s.length);
}

function printAgentTable(agents = []) {
  if (!Array.isArray(agents) || agents.length === 0) {
    console.log("(no super agents registered yet)");
    return;
  }
  const cols = [
    ["AGENT", 16],
    ["CLI", 9],
    ["SANDBOX", 13],
    ["MODE", 11],
    ["STATE", 11],
    ["PID", 8],
    ["INBOX", 6],
    ["TURNS", 6],
  ];
  console.log(cols.map(([h, w]) => padRight(h, w)).join(""));
  for (const a of agents) {
    console.log(
      [
        padRight(a.agent_id, 16),
        padRight(a.cli_driver || "mock", 9),
        padRight(a.sandbox?.driver || a.manifest?.sandbox?.driver || a.sandbox_driver || "dir", 13),
        padRight(a.mode || "on_demand", 11),
        padRight(a.state || "dormant", 11),
        padRight(a.pid ?? "-", 8),
        padRight(a.inbox_count ?? a.inbox_pending ?? 0, 6),
        padRight(a.total_turns ?? 0, 6),
      ].join(""),
    );
  }
}

function printSuperAgentTable(agents = []) {
  if (!Array.isArray(agents) || agents.length === 0) {
    console.log("(no node super agents registered yet)");
    return;
  }
  const cols = [
    ["NAME", 18],
    ["SA_ID", 15],
    ["SUBDOMAIN", 15],
    ["STATUS", 9],
    ["LEAD_MODEL", 18],
    ["PARTNER_MODEL", 18],
    ["WORKERS", 8],
    ["CAPS", 24],
  ];
  console.log(cols.map(([h, w]) => padRight(h, w)).join(""));
  for (const sa of agents) {
    console.log(
      [
        padRight(sa.name || sa.displayName || sa.sa_id, 18),
        padRight(sa.sa_id, 15),
        padRight(sa.subdomain || sa.sa_id, 15),
        padRight(sa.status || "active", 9),
        padRight(sa.leadModel?.model || "deepseek-v4-pro", 18),
        padRight(sa.partnerModel?.model || "deepseek-flash", 18),
        padRight(sa.activeWorkers ?? 0, 8),
        padRight((sa.capabilities || []).join(","), 24),
      ].join(""),
    );
  }
}

function printSuperAgentInspect(data = {}) {
  const sa = data.agent || {};
  const displayName = sa.name || sa.displayName || sa.sa_id || "-";
  console.log(`Name:           ${displayName}`);
  console.log(`SA_ID:          ${sa.sa_id || "-"}`);
  console.log(`Subdomain:      ${sa.subdomain || sa.sa_id || "-"}`);
  console.log(`Status:         ${sa.status || "active"}`);
  console.log(`Purpose:        ${sa.purpose || "-"}`);
  console.log(
    `Lead Model:     ${sa.leadModel?.provider ? `${sa.leadModel.provider}/${sa.leadModel.model}` : sa.leadModel?.model || "-"}`,
  );
  console.log(
    `Partner Model:  ${sa.partnerModel?.provider ? `${sa.partnerModel.provider}/${sa.partnerModel.model}` : sa.partnerModel?.model || "-"}`,
  );
  console.log(`Lead Session:   ${sa.leadSessionId || data.lead_session?.wid || "-"}`);
  console.log(`Capabilities:   ${(sa.capabilities || []).join(", ") || "-"}`);
  console.log(`Topics:         ${(sa.topics || []).join(", ") || "-"}`);
  console.log(`Active Workers: ${Array.isArray(data.workers) ? data.workers.length : 0}`);
}

function followAgentEvents({ target, token, agentId, json }) {
  return new Promise((resolve) => {
    const req = openSseStream(target, "/api/events", { token });
    req.on("response", (res) => {
      if (res.statusCode !== 200) {
        console.error(`[agentnet logs] Failed to subscribe /api/events (${res.statusCode})`);
        resolve(1);
        return;
      }
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buf += chunk;
        const frames = buf.split(/\r?\n\r?\n/);
        buf = frames.pop() || "";
        for (const frame of frames) {
          for (const line of frame.split(/\r?\n/)) {
            if (!line.startsWith("data:")) continue;
            try {
              const ev = JSON.parse(line.slice("data:".length).trim());
              if (ev.agent_id === agentId || ev.from === agentId || ev.to === agentId) {
                if (json) {
                  console.log(JSON.stringify(ev));
                } else {
                  console.log(`[${ev.timestamp || ""}] ${ev.type} ${JSON.stringify(ev)}`);
                }
              }
            } catch {}
          }
        }
      });
      res.on("end", () => resolve(0));
    });
    req.on("error", (err) => {
      console.error(`[agentnet logs] stream error: ${err.message}`);
      resolve(1);
    });
    const stop = () => {
      req.destroy();
      resolve(0);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    req.end();
  });
}

export async function runAgentCli(argv, env = process.env, opts = {}) {
  const agentNamespace = Boolean(opts?.agentNamespace);
  const sub = argv[0];
  if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
    printHelp();
    return 0;
  }

  if (sub === "runner") {
    const { flags } = parseFlags(argv.slice(1));
    const agentId = String(flags.id || flags.agent || env[ENV_VARS.AGENT_ID] || env.MOYU_AGENT_ID || "").trim();
    if (!agentId) {
      return emitError("Missing --id <agent_id> for `agentnet runner`.", "agentnet runner --id <id>");
    }
    const { runAgentRunner } = await import("../../daemon/src/agent/agent-runner.mjs");
    try {
      return await runAgentRunner({
        agentId,
        agentnetHome: resolveAgentNetHome(flags, env),
        routerUrl: resolveRouterTarget(flags, env).baseUrl,
      });
    } catch (err) {
      console.error(`[agentnet runner] ${err instanceof Error ? err.message : String(err)}`);
      return err?.code === "RunnerLockHeld" ? 2 : 1;
    }
  }

  const { flags, positional } = parseFlags(
    argv.slice(1),
    new Set(["json", "daemon", "purge", "wait-reply", "follow", "obscura", "stealth", "dump", "no-scrub", "include-unavailable", "compact", "force", "help"]),
    new Set(["allow-local-port", "allow-local-ports"]),
  );
  if (flags.help) {
    printHelp();
    return 0;
  }

  const agentnetHome = resolveAgentNetHome(flags, env);
  const target = resolveRouterTarget(flags, env);

  if (sub === "create" && agentNamespace && !flags.cli && !flags["cli-driver"] && !flags.driver && !flags.preset && !flags["agent-preset"]) {
    const saId = String(positional[0] || flags["sa-id"] || flags.id || "").trim();
    const rawName = String(flags.name || flags["display-name"] || saId || "").trim();
    if (!saId && !rawName) {
      return emitError(
        "Missing Super Agent name or id.",
        "agentnet agent create [sa_id] --name '<Name>' [--purpose '...'] [--capabilities 'cap:a,cap:b']",
      );
    }
    const token = resolveAuthToken({ flags, agentnetHome, preferAdmin: true, env });
    const body = {
      ...(saId ? { sa_id: saId } : {}),
      ...(flags.subdomain ? { subdomain: String(flags.subdomain).trim() } : saId ? { subdomain: saId } : {}),
      name: rawName,
      displayName: rawName,
      purpose: String(flags.purpose || flags.role || "").trim(),
      capabilities: flags.capabilities || flags.caps || "",
      topics: flags.topics || "",
      ...(flags.status ? { status: String(flags.status).trim() } : {}),
    };
    const res = await requestJson(target, "/node/agents", { method: "POST", token, body });
    if (flags.json || res.status >= 400 || res.data?.ok === false) {
      emitJson(res.data);
      return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
    }
    const created = res.data.agent || {};
    console.log(
      `Registered Super Agent "${created.name || created.displayName || rawName}" (sa_id=${created.sa_id || saId || "-"}, subdomain=${created.subdomain || created.sa_id || "-"}, leadSession=${created.leadSessionId || "-"}, lead=${created.leadModel?.model || "deepseek-v4-pro"}, partner=${created.partnerModel?.model || "deepseek-flash"})`,
    );
    return 0;
  }

  if (sub === "create") {
    const agentId = String(positional[0] || flags.id || "").trim();
    if (!agentId) {
      return emitError("Missing agent id.", "agentnet create <id> --cli dsh --preset coder --mode on_demand");
    }
    const token = resolveAuthToken({ flags, agentnetHome, preferAdmin: true, env });
    const body = {
      agent_id: agentId,
      name: flags.name || agentId,
      role: flags.role || "",
      ...(flags.preset || flags["agent-preset"]
        ? { agent_preset: String(flags.preset || flags["agent-preset"]).trim() }
        : {}),
      ...(flags["model-route"] ? { model_route: String(flags["model-route"]).trim() } : {}),
      ...(flags.avatar || flags["avatar-archetype"]
        ? { avatar_archetype: String(flags.avatar || flags["avatar-archetype"]).trim() }
        : {}),
      capabilities: flags.caps || flags.capabilities || "",
      topics: flags.topics || "",
      cli_driver: flags.cli || flags["cli-driver"] || flags.driver || "dsh",
      cli_bin: flags.bin || null,
      model: flags.model || null,
      effort: flags.effort || "high",
      permission_mode: flags["permission-mode"] || "auto",
      mode: flags.mode || "on_demand",
      idle_ttl_sec: flags["idle-ttl"] !== undefined ? Number(flags["idle-ttl"]) : 300,
      turn_timeout_sec: flags["turn-timeout"] !== undefined ? Number(flags["turn-timeout"]) : 600,
      workspace_dir: flags.workspace || null,
      sandbox_driver: flags.sandbox || "dir",
      repo_dir: flags.repo || flags["repo-dir"] || null,
      base_branch: flags["base-branch"] || null,
      worktree_root: flags["worktree-root"] || null,
      layerfs_project: flags["layerfs-project"] || null,
      layerfs_branch: flags["layerfs-branch"] || null,
      layerfs_bin: flags["layerfs-bin"] || null,
      browser_enabled: Boolean(flags.obscura),
      ...(flags["max-storage-bytes"] !== undefined
        ? { max_storage_bytes: Number(flags["max-storage-bytes"]) }
        : {}),
    };
    const res = await requestJson(target, "/api/agents", { method: "POST", token, body });
    if (flags.json || res.status >= 400 || res.data?.ok === false) {
      emitJson(res.data);
      return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
    }
    console.log(
      `Created Super Agent "${agentId}" (cli=${body.cli_driver}, sandbox=${body.sandbox_driver}, mode=${body.mode}, dir=${res.data.agent_dir})`,
    );
    return 0;
  }

  if (sub === "list" && agentNamespace) {
    const token = resolveAuthToken({ flags, agentnetHome, preferAdmin: false, env });
    const res = await requestJson(target, "/node/agents", { method: "GET", token });
    if (res.status < 200 || res.status >= 300 || res.data?.ok === false) {
      emitJson(res.data);
      return 1;
    }
    if (flags.json) emitJson(res.data);
    else printSuperAgentTable(res.data.agents);
    return 0;
  }

  if (sub === "ps" || sub === "list") {
    const token = resolveAuthToken({ flags, agentnetHome, preferAdmin: false, env });
    const res = await requestJson(target, "/api/agents", { method: "GET", token });
    if (res.status < 200 || res.status >= 300 || res.data?.ok === false) {
      emitJson(res.data);
      return 1;
    }
    if (flags.json) emitJson(res.data);
    else printAgentTable(res.data.agents);
    return 0;
  }

  if (sub === "bg") {
    const saId = String(positional[0] || flags["sa-id"] || flags.id || "").trim();
    if (!saId) {
      return emitError("Missing Super Agent id.", "agentnet agent bg <sa_id> [--compact] [--force] [--json]");
    }
    if (flags.compact) {
      const token = resolveAuthToken({ flags, agentnetHome, preferAdmin: true, env });
      const res = await requestJson(target, `/agents/${encodeURIComponent(saId)}/bg/compact`, {
        method: "POST",
        token,
        body: { force: Boolean(flags.force) },
      });
      emitJson(res.data);
      return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
    }
    const token = resolveAuthToken({ flags, agentnetHome, fromAgent: saId, env });
    const res = await requestJson(target, `/agents/${encodeURIComponent(saId)}/bg`, {
      method: "GET",
      token,
    });
    if (flags.json || res.status >= 400 || res.data?.ok === false) {
      emitJson(res.data);
      return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
    }
    const bg = res.data;
    console.log(
      `Background Truth "${bg.sa_id}" :: Epoch v${bg.activeEpoch} :: deltas=${bg.deltaCount} (~${bg.deltaApproxTokens} tok) :: prefixSha256=${String(bg.latestPrefixSha256 || "").slice(0, 12)}`,
    );
    return 0;
  }

  if (sub === "inspect") {
    const agentId = String(positional[0] || flags["sa-id"] || flags.id || "").trim();
    if (!agentId) return emitError("Missing agent id.", "agentnet agent inspect <sa_id>");
    const token = resolveAuthToken({ flags, agentnetHome, fromAgent: agentId, env });
    if (agentNamespace) {
      const nodeRes = await requestJson(target, `/node/agents/${encodeURIComponent(agentId)}`, {
        method: "GET",
        token,
      });
      if (nodeRes.status >= 200 && nodeRes.status < 300 && nodeRes.data?.ok !== false) {
        if (flags.json) emitJson(nodeRes.data);
        else printSuperAgentInspect(nodeRes.data);
        return 0;
      }
      if (nodeRes.status !== 404) {
        emitJson(nodeRes.data);
        return 1;
      }
    }
    const res = await requestJson(target, `/api/agents/${encodeURIComponent(agentId)}`, {
      method: "GET",
      token,
    });
    emitJson(res.data);
    return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
  }

  if (sub === "start") {
    const agentId = String(positional[0] || flags.id || "").trim();
    if (!agentId) return emitError("Missing agent id.", "agentnet start <id> [--daemon]");
    const token = resolveAuthToken({ flags, agentnetHome, preferAdmin: true, env });
    const res = await requestJson(target, `/api/agents/${encodeURIComponent(agentId)}/start`, {
      method: "POST",
      token,
      body: { daemon: Boolean(flags.daemon) },
    });
    if (flags.json || res.status >= 400 || res.data?.ok === false) {
      emitJson(res.data);
      return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
    }
    console.log(`Started Super Agent "${agentId}" (pid=${res.data.agent?.pid || "-"}, state=${res.data.agent?.state})`);
    return 0;
  }

  if (sub === "stop") {
    const agentId = String(positional[0] || flags.id || "").trim();
    if (!agentId) return emitError("Missing agent id.", "agentnet stop <id>");
    const token = resolveAuthToken({ flags, agentnetHome, preferAdmin: true, env });
    const res = await requestJson(target, `/api/agents/${encodeURIComponent(agentId)}/stop`, {
      method: "POST",
      token,
      body: {},
    });
    if (flags.json || res.status >= 400 || res.data?.ok === false) {
      emitJson(res.data);
      return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
    }
    console.log(`Stopped Super Agent "${agentId}" (state=${res.data.state})`);
    return 0;
  }

  if (sub === "remove" || sub === "rm") {
    const agentId = String(positional[0] || flags.id || "").trim();
    if (!agentId) return emitError("Missing agent id.", "agentnet remove <id> [--purge]");
    const token = resolveAuthToken({ flags, agentnetHome, preferAdmin: true, env });
    const qs = flags.purge ? "?purge=true" : "";
    const res = await requestJson(target, `/api/agents/${encodeURIComponent(agentId)}${qs}`, {
      method: "DELETE",
      token,
    });
    if (flags.json || res.status >= 400 || res.data?.ok === false) {
      emitJson(res.data);
      return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
    }
    console.log(`Removed Super Agent "${agentId}" (purged=${Boolean(flags.purge)})`);
    return 0;
  }

  if (sub === "send" || sub === "reply") {
    const isReply = sub === "reply";
    const to = String(
      flags.to || (isReply ? env[ENV_VARS.WAKE_FROM] || env.MOYU_WAKE_FROM || "" : positional[0] || ""),
    ).trim();
    if (!to) {
      return emitError(
        `Missing --to <agent_id> for \`agentnet ${sub}\`.`,
        `agentnet ${sub} --to <agent_id> --text "<message>"`,
      );
    }

    const from = String(flags.from || env[ENV_VARS.AGENT_ID] || env.MOYU_AGENT_ID || "owner").trim();
    const token = resolveAuthToken({ flags, agentnetHome, fromAgent: from, env });
    const replyTo = isReply
      ? String(flags["reply-to"] || env[ENV_VARS.WAKE_MSG_ID] || env.MOYU_WAKE_MSG_ID || "").trim() || null
      : flags["reply-to"] || null;

    let payload = {};
    if (flags.payload) {
      try {
        payload = JSON.parse(String(flags.payload));
      } catch {
        return emitError("Invalid JSON passed to --payload.", '--payload \'{"key":"val"}\'');
      }
    }

    const blobs = [];
    if (flags.file) {
      try {
        const uploaded = await uploadBlobFile({
          target,
          token,
          filePath: String(flags.file),
          recipients: [from, to],
        });
        blobs.push({
          sha256: uploaded.sha256,
          filename: uploaded.filename,
          size: uploaded.size,
          content_type: uploaded.content_type || "application/octet-stream",
        });
      } catch (err) {
        return emitError(err instanceof Error ? err.message : String(err), "Verify --file path and daemon status.");
      }
    }

    let hopCount = 0;
    const wakeMsgId = env[ENV_VARS.WAKE_MSG_ID] || env.MOYU_WAKE_MSG_ID;
    const wakeHop = env[ENV_VARS.WAKE_HOP_COUNT] ?? env.MOYU_WAKE_HOP_COUNT;
    if (flags["hop-count"] !== undefined) {
      hopCount = Number(flags["hop-count"]);
    } else if (!isReply && wakeMsgId) {
      hopCount = Number(wakeHop || 0) + 1;
    } else if (isReply && wakeHop !== undefined) {
      hopCount = Number(wakeHop || 0);
    }

    const waitReply = Boolean(flags["wait-reply"]) && !isReply;
    const timeoutMs = Number(flags["timeout-ms"] || 180_000);
    const traceId = String(flags["trace-id"] || env[ENV_VARS.TRACE_ID] || env.MOYU_TRACE_ID || "").trim() || null;
    const parentMsgId =
      String(
        flags["parent-msg-id"] ||
          (isReply
            ? replyTo || env[ENV_VARS.PARENT_MSG_ID] || env.MOYU_PARENT_MSG_ID || ""
            : env[ENV_VARS.PARENT_MSG_ID] || env.MOYU_PARENT_MSG_ID || ""),
      ).trim() || null;
    const threadId = String(flags["thread-id"] || env[ENV_VARS.THREAD_ID] || "").trim() || null;

    const body = {
      from,
      to,
      kind: flags.kind || (isReply ? "task.reply" : "task.request"),
      lane: flags.lane || "control",
      delivery: flags.delivery || "at_least_once",
      reply_to: replyTo,
      ...(traceId ? { trace_id: traceId } : {}),
      ...(parentMsgId ? { parent_msg_id: parentMsgId } : {}),
      ...(threadId ? { thread_id: threadId } : {}),
      ...(flags.channel ? { source_channel: String(flags.channel) } : {}),
      hop_count: hopCount,
      subject: flags.subject || "",
      text: flags.text !== undefined ? String(flags.text) : "",
      payload,
      blobs,
      ...(flags["ttl-ms"] !== undefined ? { ttl_ms: Number(flags["ttl-ms"]) } : {}),
      ...(flags["msg-id"] ? { msg_id: String(flags["msg-id"]) } : {}),
    };

    const qs = waitReply ? `?wait_reply=true&timeout_ms=${encodeURIComponent(String(timeoutMs))}` : "";
    const res = await requestJson(target, `/api/router/messages${qs}`, {
      method: "POST",
      token,
      body,
      timeoutMs: waitReply ? timeoutMs + 5000 : 30_000,
    });

    if (flags.json || res.status >= 400 || res.data?.ok === false) {
      emitJson(res.data);
      return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
    }

    if (waitReply && res.data?.reply) {
      console.log(res.data.reply.text || "");
      return 0;
    }
    console.log(
      `${isReply ? "Reply delivered" : "Message sent"}: msg_id=${res.data.msg_id || res.data.envelope?.msg_id || "-"} to=${res.data.resolved_to || to}`,
    );
    return 0;
  }

  if (sub === "logs") {
    const agentId = String(positional[0] || flags.id || "").trim();
    if (!agentId) return emitError("Missing agent id.", "agentnet logs <id> [--tail 50] [--follow]");
    const token = resolveAuthToken({ flags, agentnetHome, fromAgent: agentId, env });
    const tail = Number(flags.tail || flags.lines || 50);
    const res = await requestJson(
      target,
      `/api/agents/${encodeURIComponent(agentId)}/logs?tail=${encodeURIComponent(String(tail))}`,
      { method: "GET", token },
    );
    if (res.status < 200 || res.status >= 300 || res.data?.ok === false) {
      emitJson(res.data);
      return 1;
    }
    if (flags.json && !flags.follow) {
      emitJson(res.data);
      return 0;
    }
    for (const row of res.data.entries || res.data.logs || []) {
      console.log(flags.json ? JSON.stringify(row) : `[${row.ts || ""}] ${row.event} ${JSON.stringify(row)}`);
    }
    if (flags.follow) {
      return followAgentEvents({ target, token, agentId, json: Boolean(flags.json) });
    }
    return 0;
  }

  if (sub === "browse") {
    let agentId = String(flags.agent || flags.id || env[ENV_VARS.AGENT_ID] || "browse-cli").trim();
    let browseUrl = String(flags.url || "").trim();
    if (!browseUrl && positional[0]) {
      if (/^https?:\/\//i.test(positional[0])) {
        browseUrl = positional[0].trim();
      } else {
        agentId = positional[0].trim();
      }
    } else if (browseUrl && positional[0] && !/^https?:\/\//i.test(positional[0])) {
      agentId = positional[0].trim();
    }
    if (!browseUrl) {
      return emitError("Missing URL.", "agentnet browse <url> [--agent <id>] [--dump]");
    }
    const { fetchPage } = await import("../../daemon/src/agent/obscura-driver.mjs");
    try {
      const result = await fetchPage({
        agentId,
        agentnetHome,
        url: browseUrl,
        dump: typeof flags.dump === "string" ? flags.dump : flags.dump === true ? "text" : undefined,
        evalJs: flags.eval || "",
        stealth: Boolean(flags.stealth),
        allowLocalPorts: flags["allow-local-port"] || flags["allow-local-ports"] || [],
        timeoutSec: Number(flags.timeout || 30),
        configuredBin: flags.bin || env[ENV_VARS.OBSCURA_BIN] || null,
        env,
      });
      if (flags.json) emitJson(result);
      else console.log(result.content || "");
      return 0;
    } catch (err) {
      return emitError(err instanceof Error ? err.message : String(err), err?.fix || "");
    }
  }

  if (sub === "publish") {
    const agentId = String(positional[0] || flags.agent || flags.id || "").trim();
    const slug = String(flags.slug || positional[1] || "").trim();
    if (!agentId || !slug) {
      return emitError("Missing agent id or --slug.", "agentnet publish <agent_id> --slug <slug>");
    }
    const token = resolveAuthToken({ flags, agentnetHome, preferAdmin: true, env });
    const body = {
      agent_id: agentId,
      slug,
      title: flags.title || slug,
      description: flags.description || "",
      cost_credits: flags["cost-credits"] !== undefined ? Number(flags["cost-credits"]) : 1,
      ...(flags.rpm !== undefined ? { rpm_override: Number(flags.rpm) } : {}),
      scrub_enabled: !flags["no-scrub"],
    };
    const res = await requestJson(target, "/api/router/published", { method: "POST", token, body });
    emitJson(res.data);
    return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
  }

  if (sub === "unpublish") {
    const slug = String(positional[0] || flags.slug || "").trim();
    if (!slug) {
      return emitError("Missing slug.", "agentnet unpublish <slug>");
    }
    const token = resolveAuthToken({ flags, agentnetHome, preferAdmin: true, env });
    const res = await requestJson(target, `/api/router/published/${encodeURIComponent(slug)}`, {
      method: "DELETE",
      token,
    });
    emitJson(res.data);
    return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
  }

  if (sub === "published") {
    const token = resolveAuthToken({ flags, agentnetHome, preferAdmin: false, env });
    const res = await requestJson(target, "/api/published", { method: "GET", token });
    emitJson(res.data);
    return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
  }

  return emitError(`Unknown command "${sub}".`, "Run `agentnet --help` for usage.");
}
