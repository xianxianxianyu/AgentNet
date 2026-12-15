import {
  emitError,
  emitJson,
  parseFlags,
  requestJson,
  resolveAgentNetHome,
  resolveAuthToken,
  resolveRouterTarget,
} from "./http-client.mjs";

const V4_BOOLEAN_FLAGS = new Set([
  "json",
  "help",
  "expand-cas",
  "speculative-hint",
  "async",
  "approve",
  "decline",
  "auto-intervene",
  "speculative-enabled",
  "include-shadowed",
  "include-log-only",
  "no-run",
]);

function checkResponse(res, rawMode = false) {
  if (res.status >= 200 && res.status < 300 && res.data?.ok !== false) {
    return true;
  }
  if (rawMode) {
    emitJson(res.data || { ok: false, status: res.status });
    return false;
  }
  emitError(res.data?.error || `HTTP ${res.status}`, res.data?.fix || "");
  return false;
}

function makeCtx(argvRest) {
  const { flags, positional } = parseFlags(argvRest, V4_BOOLEAN_FLAGS);
  const target = resolveRouterTarget(flags);
  const agentnetHome = resolveAgentNetHome(flags);
  const token = resolveAuthToken({ flags, agentnetHome, preferAdmin: true });
  return { flags, positional, target, token, json: Boolean(flags.json) };
}

function printV4Help(cmd) {
  console.log(`agentnet ${cmd} — All-in DSH Super-Agent Kernel Commands

Usage:
  agentnet thread <list|show|subscribe|unsubscribe|takeover|resume> [args]
  agentnet worker <list|create|inspect|context|steer|switch-model|hand|stop> [args]
  agentnet search <query> [--wid <wid>] [--agent <id>] [--preset <preset>] [--surface current|shadowed|log-only] [--json]
  agentnet recall <id> [--hops 2] [--expand-cas] [--json]
  agentnet speculative <run|list> [args]
  agentnet watchdog <status|tick|ask> [args]
  agentnet byom <register|list|remove|exec> [args]
  agentnet trigger <agent_id> --text "<msg>" [--channel cli|im|github_pr] [--thread <id>] [--async]
  agentnet overview <agent_id> [--json]
  agentnet approve <agent_id> <approval_id> [--approve|--decline] [--json]`);
}

export async function runV4Cli(argv = []) {
  const cmd = argv[0];
  const rest = argv.slice(1);
  const ctx = makeCtx(rest);
  if (ctx.flags.help) {
    printV4Help(cmd || "v4");
    return 0;
  }

  // 1. thread
  if (cmd === "thread") {
    const sub = ctx.positional[0] || "list";
    if (sub === "list") {
      const qs = new URLSearchParams();
      if (ctx.flags.agent) qs.set("agent_id", ctx.flags.agent);
      if (ctx.flags.status) qs.set("status", ctx.flags.status);
      const qStr = qs.toString() ? `?${qs}` : "";
      const res = await requestJson(ctx.target, `/api/threads${qStr}`, { token: ctx.token });
      if (!checkResponse(res, ctx.json)) return 1;
      if (ctx.json) emitJson(res.data);
      else console.log(`Threads (${res.data.count}): ${res.data.threads.map((t) => `${t.thread_id}[${t.status}]`).join(", ") || "none"}`);
      return 0;
    }
    if (sub === "show") {
      const tid = ctx.positional[1];
      if (!tid) return emitError("Usage: agentnet thread show <thread_id>");
      const res = await requestJson(ctx.target, `/api/threads/${encodeURIComponent(tid)}`, { token: ctx.token });
      if (!checkResponse(res, ctx.json)) return 1;
      if (ctx.json) emitJson(res.data);
      else console.log(`${res.data.thread.thread_id} (${res.data.thread.status}, workers=${res.data.thread.subscriber_worker_ids.length})`);
      return 0;
    }
    if (sub === "subscribe" || sub === "unsubscribe") {
      const tid = ctx.positional[1];
      const wid = ctx.positional[2] || ctx.flags.worker;
      if (!tid || !wid) return emitError(`Usage: agentnet thread ${sub} <thread_id> <worker_id>`);
      const res = await requestJson(ctx.target, `/api/threads/${encodeURIComponent(tid)}/${sub}`, {
        method: "POST",
        token: ctx.token,
        body: { worker_id: wid, agent_id: ctx.flags.agent || "" },
      });
      if (!checkResponse(res, ctx.json)) return 1;
      emitJson(res.data);
      return 0;
    }
    if (sub === "takeover" || sub === "resume") {
      const tid = ctx.positional[1];
      if (!tid) return emitError(`Usage: agentnet thread ${sub} <thread_id>`);
      const res = await requestJson(ctx.target, `/api/threads/${encodeURIComponent(tid)}/${sub}`, {
        method: "POST",
        token: ctx.token,
        body: sub === "takeover" ? { reason: ctx.flags.reason || "human_takeover" } : {},
      });
      if (!checkResponse(res, ctx.json)) return 1;
      if (ctx.json) emitJson(res.data);
      else console.log(`Thread ${tid}: status=${res.data.thread.status}, takeover=${res.data.thread.takeover_by_human}`);
      return 0;
    }
    return emitError(`Unknown thread subcommand "${sub}".`);
  }

  // 2. worker
  if (cmd === "worker") {
    const sub = ctx.positional[0] || "list";
    if (sub === "list") {
      const qs = new URLSearchParams();
      if (ctx.flags.agent) qs.set("agent_id", ctx.flags.agent);
      if (ctx.flags.thread) qs.set("thread_id", ctx.flags.thread);
      if (ctx.flags.preset) qs.set("preset", ctx.flags.preset);
      if (ctx.flags.status) qs.set("status", ctx.flags.status);
      const qStr = qs.toString() ? `?${qs}` : "";
      const res = await requestJson(ctx.target, `/workers${qStr}`, { token: ctx.token });
      if (!checkResponse(res, ctx.json)) return 1;
      if (ctx.json) emitJson(res.data);
      else console.log(`Workers (${res.data.count}): ${res.data.workers.map((w) => `${w.worker_id}(${w.preset || w.agent_id}:${w.status})`).join(", ") || "none"}`);
      return 0;
    }
    if (sub === "create") {
      const refs = ctx.flags.ref || ctx.flags.references
        ? String(ctx.flags.ref || ctx.flags.references).split(",").map((s) => s.trim()).filter(Boolean)
        : [];
      const res = await requestJson(ctx.target, "/workers", {
        method: "POST",
        token: ctx.token,
        body: {
          agent_id: ctx.flags.agent || ctx.flags.preset || "coder",
          preset: ctx.flags.preset || "coder",
          ...(ctx.flags["model-route"] ? { model_route: String(ctx.flags["model-route"]) } : {}),
          prompt: ctx.flags.prompt || ctx.flags.text || ctx.positional.slice(1).join(" "),
          intent: ctx.flags.intent || ctx.flags.text || "",
          ...(refs.length > 0 ? { references: refs } : {}),
          ...(ctx.flags["fork-hand-from"] ? { forkHandFrom: ctx.flags["fork-hand-from"] } : {}),
          ...(ctx.flags.base ? { base_dir: ctx.flags.base } : {}),
          ...(ctx.flags.hand ? { hand_driver: ctx.flags.hand } : {}),
          run_turn: !ctx.flags["no-run"],
        },
      });
      if (!checkResponse(res, ctx.json)) return 1;
      emitJson(res.data);
      return 0;
    }
    if (sub === "inspect") {
      const wid = ctx.positional[1];
      if (!wid) return emitError("Usage: agentnet worker inspect <worker_id>");
      const res = await requestJson(ctx.target, `/workers/${encodeURIComponent(wid)}`, { token: ctx.token });
      if (!checkResponse(res, ctx.json)) return 1;
      emitJson(res.data);
      return 0;
    }
    if (sub === "context") {
      const wid = ctx.positional[1];
      if (!wid) return emitError("Usage: agentnet worker context <worker_id>");
      const qs = new URLSearchParams();
      if (ctx.flags["include-shadowed"]) qs.set("include_shadowed", "1");
      if (ctx.flags["include-log-only"]) qs.set("include_log_only", "1");
      const qStr = qs.toString() ? `?${qs}` : "";
      const res = await requestJson(ctx.target, `/workers/${encodeURIComponent(wid)}/context${qStr}`, { token: ctx.token });
      if (!checkResponse(res, ctx.json)) return 1;
      emitJson(res.data);
      return 0;
    }
    if (sub === "steer") {
      const wid = ctx.positional[1];
      const text = ctx.flags.text || ctx.positional.slice(2).join(" ");
      if (!wid || !text) return emitError('Usage: agentnet worker steer <worker_id> --text "..."');
      const res = await requestJson(ctx.target, `/workers/${encodeURIComponent(wid)}/steer`, {
        method: "POST",
        token: ctx.token,
        body: { text, mode: ctx.flags.mode || "steer" },
      });
      if (!checkResponse(res, ctx.json)) return 1;
      emitJson(res.data);
      return 0;
    }
    if (sub === "switch-model") {
      const wid = ctx.positional[1];
      const modelRoute = ctx.flags["model-route"] || ctx.positional[2] || "";
      if (!wid || (!modelRoute && !ctx.flags.model)) {
        return emitError("Usage: agentnet worker switch-model <worker_id> --model-route <provider/model>");
      }
      const res = await requestJson(ctx.target, `/workers/${encodeURIComponent(wid)}/switch-model`, {
        method: "POST",
        token: ctx.token,
        body: {
          ...(modelRoute ? { model_route: String(modelRoute) } : {}),
          ...(ctx.flags.provider ? { provider: String(ctx.flags.provider) } : {}),
          ...(ctx.flags.model ? { model: String(ctx.flags.model) } : {}),
        },
      });
      if (!checkResponse(res, ctx.json)) return 1;
      emitJson(res.data);
      return 0;
    }
    if (sub === "hand") {
      const wid = ctx.positional[1];
      const action = ctx.positional[2] || "changes";
      if (!wid) return emitError("Usage: agentnet worker hand <worker_id> [changes|fork|publish|discard]");
      if (action === "changes") {
        const qs = ctx.flags.path ? `?path=${encodeURIComponent(ctx.flags.path)}` : "";
        const res = await requestJson(ctx.target, `/workers/${encodeURIComponent(wid)}/hand/changes${qs}`, {
          token: ctx.token,
        });
        if (!checkResponse(res, ctx.json)) return 1;
        emitJson(res.data);
        return 0;
      }
      if (action === "fork" || action === "publish" || action === "discard") {
        const res = await requestJson(ctx.target, `/workers/${encodeURIComponent(wid)}/hand/${action}`, {
          method: "POST",
          token: ctx.token,
          body: {
            ...(ctx.flags.message ? { message: String(ctx.flags.message) } : {}),
            ...(ctx.flags["target-wid"] ? { target_wid: String(ctx.flags["target-wid"]) } : {}),
          },
        });
        if (!checkResponse(res, ctx.json)) return 1;
        emitJson(res.data);
        return 0;
      }
      return emitError(`Unknown worker hand action "${action}".`);
    }
    if (sub === "stop") {
      const wid = ctx.positional[1];
      if (!wid) return emitError("Usage: agentnet worker stop <worker_id>");
      const res = await requestJson(ctx.target, `/api/workers/${encodeURIComponent(wid)}/stop`, {
        method: "POST",
        token: ctx.token,
        body: { reason: ctx.flags.reason || "cli_stop" },
      });
      if (!checkResponse(res, ctx.json)) return 1;
      if (ctx.json) emitJson(res.data);
      else console.log(`Worker ${wid} stopped.`);
      return 0;
    }
    return emitError(`Unknown worker subcommand "${sub}".`);
  }

  // 2b. search (SQLite FTS5 + RefGraph)
  if (cmd === "search") {
    const query = ctx.flags.query || ctx.positional.join(" ");
    const res = await requestJson(ctx.target, "/sessions/search", {
      method: "POST",
      token: ctx.token,
      body: {
        query,
        ...(ctx.flags.wid ? { wid: String(ctx.flags.wid) } : {}),
        ...(ctx.flags.agent ? { agent_id: String(ctx.flags.agent) } : {}),
        ...(ctx.flags.preset ? { preset: String(ctx.flags.preset) } : {}),
        ...(ctx.flags.surface ? { surface: String(ctx.flags.surface) } : {}),
        limit: Number(ctx.flags.limit || 20),
      },
    });
    if (!checkResponse(res, ctx.json)) return 1;
    emitJson(res.data);
    return 0;
  }

  // 3. recall
  if (cmd === "recall") {
    const targetId = ctx.positional[0] || ctx.flags.id;
    if (!targetId) return emitError("Usage: agentnet recall <id> [--hops 2] [--expand-cas]");
    const hops = Number(ctx.flags.hops || 2);
    const expandCas = Boolean(ctx.flags["expand-cas"]) ? "1" : "0";
    const res = await requestJson(
      ctx.target,
      `/api/refgraph/recall?id=${encodeURIComponent(targetId)}&hops=${hops}&expand_cas=${expandCas}`,
      { token: ctx.token },
    );
    if (!checkResponse(res, ctx.json)) return 1;
    emitJson(res.data);
    return 0;
  }

  // 4. speculative
  if (cmd === "speculative") {
    const sub = ctx.positional[0] || "list";
    if (sub === "list") {
      const qs = new URLSearchParams();
      if (ctx.flags.agent) qs.set("agent_id", ctx.flags.agent);
      const qStr = qs.toString() ? `?${qs}` : "";
      const res = await requestJson(ctx.target, `/api/workers${qStr}`, { token: ctx.token });
      if (!checkResponse(res, ctx.json)) return 1;
      const specWorkers = (res.data.workers || []).filter((w) => w.speculative);
      if (ctx.json) emitJson({ ok: true, count: specWorkers.length, workers: specWorkers });
      else console.log(`Speculative CoW runs (${specWorkers.length}): ${specWorkers.map((w) => `${w.worker_id}:${w.status}`).join(", ") || "none"}`);
      return 0;
    }
    if (sub === "run") {
      const agentId = ctx.positional[1] || ctx.flags.agent;
      const clue = ctx.flags.clue || ctx.flags.text || ctx.positional.slice(2).join(" ");
      if (!agentId) return emitError("Usage: agentnet speculative run <agent_id> --clue \"...\" [--repo dir] [--verify cmd]");
      const res = await requestJson(ctx.target, `/api/agents/${encodeURIComponent(agentId)}/speculative`, {
        method: "POST",
        token: ctx.token,
        body: {
          clue: clue || "Speculative verification pass",
          thread_id: ctx.flags.thread || null,
          repo_path: ctx.flags.repo || null,
          verify_cmd: ctx.flags.verify || "",
        },
      });
      if (!checkResponse(res, ctx.json)) return 1;
      if (ctx.json) emitJson(res.data);
      else console.log(`Speculative CoW ${res.data.worker_id}: ${res.data.route_path} (${res.data.status})`);
      return 0;
    }
    return emitError(`Unknown speculative subcommand "${sub}".`);
  }

  // 5. watchdog
  if (cmd === "watchdog") {
    const sub = ctx.positional[0] || "status";
    if (sub === "status") {
      const res = await requestJson(ctx.target, "/api/watchdog/status", { token: ctx.token });
      if (!checkResponse(res, ctx.json)) return 1;
      if (ctx.json) emitJson(res.data);
      else console.log(`Watchdog: health=${res.data.health_state}, interventions=${res.data.intervention_count}, reports=${res.data.report_count}`);
      return 0;
    }
    if (sub === "tick") {
      const res = await requestJson(ctx.target, "/api/watchdog/tick", {
        method: "POST",
        token: ctx.token,
        body: {},
      });
      if (!checkResponse(res, ctx.json)) return 1;
      if (ctx.json) emitJson(res.data);
      else console.log(`Watchdog tick checked ${res.data.inspected_workers} workers, ${res.data.interventions} interventions.`);
      return 0;
    }
    if (sub === "ask") {
      const question = ctx.flags.question || ctx.positional.slice(1).join(" ");
      const policyPatch = {};
      if (ctx.flags["max-loops"]) policyPatch.max_loop_repeats = Number(ctx.flags["max-loops"]);
      if (ctx.flags["stall-ms"]) policyPatch.stall_timeout_ms = Number(ctx.flags["stall-ms"]);
      const res = await requestJson(ctx.target, "/api/watchdog/ask", {
        method: "POST",
        token: ctx.token,
        body: {
          question,
          policy_patch: Object.keys(policyPatch).length > 0 ? policyPatch : null,
        },
      });
      if (!checkResponse(res, ctx.json)) return 1;
      if (ctx.json) emitJson(res.data);
      else console.log(res.data.answer);
      return 0;
    }
    return emitError(`Unknown watchdog subcommand "${sub}".`);
  }

  // 6. byom
  if (cmd === "byom") {
    const sub = ctx.positional[0] || "list";
    if (sub === "list") {
      const res = await requestJson(ctx.target, "/api/byom/nodes", { token: ctx.token });
      if (!checkResponse(res, ctx.json)) return 1;
      if (ctx.json) emitJson(res.data);
      else console.log(`BYOM nodes (${res.data.count}): ${res.data.nodes.map((n) => `${n.node_id}[${n.kind}]`).join(", ") || "none"}`);
      return 0;
    }
    if (sub === "register") {
      const nodeId = ctx.positional[1] || ctx.flags.id;
      if (!nodeId) return emitError("Usage: agentnet byom register <node_id> [--url http://...] [--workspace dir]");
      const res = await requestJson(ctx.target, "/api/byom/nodes", {
        method: "POST",
        token: ctx.token,
        body: {
          node_id: nodeId,
          label: ctx.flags.label || nodeId,
          endpoint_url: ctx.flags.url || null,
          workspace_dir: ctx.flags.workspace || null,
          capabilities: ctx.flags.caps ? String(ctx.flags.caps).split(",").map((s) => s.trim()).filter(Boolean) : [],
        },
      });
      if (!checkResponse(res, ctx.json)) return 1;
      if (ctx.json) emitJson(res.data);
      else console.log(`Registered BYOM node ${res.data.node.node_id} (${res.data.node.kind}).`);
      return 0;
    }
    if (sub === "remove" || sub === "rm") {
      const nodeId = ctx.positional[1];
      if (!nodeId) return emitError("Usage: agentnet byom remove <node_id>");
      const res = await requestJson(ctx.target, `/api/byom/nodes/${encodeURIComponent(nodeId)}`, {
        method: "DELETE",
        token: ctx.token,
      });
      if (!checkResponse(res, ctx.json)) return 1;
      emitJson(res.data);
      return 0;
    }
    if (sub === "exec") {
      const nodeId = ctx.positional[1];
      const command = ctx.flags.command || ctx.positional[2];
      const args = ctx.positional.slice(ctx.flags.command ? 2 : 3);
      if (!nodeId || !command) return emitError("Usage: agentnet byom exec <node_id> <command> [args...]");
      const res = await requestJson(ctx.target, `/api/byom/nodes/${encodeURIComponent(nodeId)}/exec`, {
        method: "POST",
        token: ctx.token,
        body: { command, args, cwd: ctx.flags.cwd || null },
      });
      if (!checkResponse(res, ctx.json)) return 1;
      if (ctx.json) emitJson(res.data);
      else process.stdout.write(res.data.stdout || res.data.stderr || "");
      return res.data.ok ? 0 : 1;
    }
    return emitError(`Unknown byom subcommand "${sub}".`);
  }

  // 7. trigger
  if (cmd === "trigger") {
    const agentId = ctx.flags.to || ctx.flags.agent || ctx.positional[0];
    const text = ctx.flags.text || (ctx.flags.to ? ctx.positional.join(" ") : ctx.positional.slice(1).join(" "));
    if (!agentId || !text) {
      return emitError('Usage: agentnet trigger <agent_id> --text "<message>" [--channel cli|im|github_pr] [--thread <id>]');
    }
    const res = await requestJson(ctx.target, `/api/agents/${encodeURIComponent(agentId)}/trigger`, {
      method: "POST",
      token: ctx.token,
      body: {
        from: ctx.flags.from || "owner",
        source_channel: ctx.flags.channel || "cli",
        thread_id: ctx.flags.thread || null,
        text,
        speculative_hint: Boolean(ctx.flags["speculative-hint"]),
        wait_reply: !ctx.flags.async,
      },
    });
    if (!checkResponse(res, ctx.json)) return 1;
    if (ctx.json) emitJson(res.data);
    else console.log(`[${res.data.route_path}] ${res.data.egress?.text || res.data.status || "ok"}`);
    return 0;
  }

  // 8. overview
  if (cmd === "overview") {
    const agentId = ctx.positional[0] || ctx.flags.agent;
    if (!agentId) return emitError("Usage: agentnet overview <agent_id>");
    const res = await requestJson(ctx.target, `/api/agents/${encodeURIComponent(agentId)}/overview`, {
      token: ctx.token,
    });
    if (!checkResponse(res, ctx.json)) return 1;
    if (ctx.json) emitJson(res.data);
    else console.log(`${agentId}: state=${res.data.overview.activity_state}, task="${res.data.overview.current_task.title}", actions=${res.data.overview.tools_telemetry.actions_today}`);
    return 0;
  }

  // 9. approve
  if (cmd === "approve") {
    const agentId = ctx.positional[0] || ctx.flags.agent;
    const approvalId = ctx.positional[1];
    if (!agentId || !approvalId) {
      return emitError("Usage: agentnet approve <agent_id> <approval_id> [--approve|--decline]");
    }
    const decision = ctx.flags.decline ? "decline" : "approve";
    const res = await requestJson(
      ctx.target,
      `/api/agents/${encodeURIComponent(agentId)}/approvals/${encodeURIComponent(approvalId)}/resolve`,
      {
        method: "POST",
        token: ctx.token,
        body: { decision },
      },
    );
    if (!checkResponse(res, ctx.json)) return 1;
    if (ctx.json) emitJson(res.data);
    else console.log(`${agentId} approval ${approvalId}: ${res.data.decision}`);
    return 0;
  }

  return emitError(`Unknown v4 command "${cmd}".`);
}
