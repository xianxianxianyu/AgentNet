import {
  emitError,
  emitJson,
  parseFlags,
  requestJson,
  resolveAgentNetHome,
  resolveAuthToken,
  resolveRouterTarget,
} from "./http-client.mjs";

const SB_BOOLEAN_FLAGS = new Set(["json", "help", "apply"]);

function printSwitchboardHelp() {
  console.log(`agentnet switchboard — Unified Model & Key Switchboard

Usage:
  agentnet switchboard status [--json]
  agentnet switchboard set <id> --base-url <url> [--api-key <key>] [--preset <id>]
                                [--api <proto>] [--name <label>] [--model <id>]
                                [--api-key-env <ENV>] [--revision <n>] [--json]
  agentnet switchboard probe <id> [--model <id>] [--json]
  agentnet switchboard roles [--lead provider/model] [--partner provider/model]
                             [--watchdog provider/model] [--effort <level>]
                             [--apply] [--revision <n>] [--json]
  agentnet switchboard remove <id> [--revision <n>] [--json]`);
}

function checkResponse(res, jsonMode = false, { allowLogicalFalse = false } = {}) {
  if (res.status >= 200 && res.status < 300 && (allowLogicalFalse || res.data?.ok !== false)) {
    return true;
  }
  if (jsonMode) {
    emitJson(res.data || { ok: false, status: res.status });
    return false;
  }
  emitError(res.data?.error || res.data?.errorHint || `HTTP ${res.status}`, res.data?.fix || "");
  return false;
}

function parseRoleArg(raw, defaultEffort = null) {
  const txt = String(raw || "").trim();
  const slash = txt.indexOf("/");
  if (slash <= 0 || slash === txt.length - 1) return null;
  return {
    provider: txt.slice(0, slash).trim(),
    model: txt.slice(slash + 1).trim(),
    ...(defaultEffort ? { reasoningEffort: defaultEffort } : {}),
  };
}

export async function runSwitchboardCli(argv = [], env = process.env) {
  const sub = argv[0];
  if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
    printSwitchboardHelp();
    return 0;
  }

  const { flags, positional } = parseFlags(argv.slice(1), SB_BOOLEAN_FLAGS);
  if (flags.help) {
    printSwitchboardHelp();
    return 0;
  }

  const agentnetHome = resolveAgentNetHome(flags, env);
  const target = resolveRouterTarget(flags, env);
  const token = resolveAuthToken({ flags, agentnetHome, preferAdmin: true, env });

  if (sub === "status" || sub === "list") {
    const res = await requestJson(target, "/api/settings/switchboard", { method: "GET", token });
    if (!checkResponse(res, Boolean(flags.json))) return 1;
    if (flags.json) {
      emitJson(res.data);
      return 0;
    }
    const { revision, roles, providers = [] } = res.data;
    console.log(`Switchboard revision=${revision}`);
    for (const r of ["lead", "partner", "watchdog"]) {
      const s = roles?.[r];
      if (s) console.log(`  role ${r.padEnd(9)} ${s.provider}/${s.model}${s.reasoningEffort ? ` (${s.reasoningEffort})` : ""}`);
    }
    for (const p of providers) {
      const probe = p.lastProbe?.ok ? `Ready ${p.lastProbe.ttftMs}ms` : p.lastProbe ? `Err` : "unprobed";
      console.log(`  ${p.id.padEnd(18)} [${p.api}] ${p.credential?.masked || "unset"} · ${probe}`);
    }
    return 0;
  }

  if (sub === "set") {
    const id = String(positional[0] || flags.id || "").trim();
    if (!id) return emitError("Missing provider id.", "agentnet switchboard set <id> --base-url <url>");
    const body = {
      ...(flags.name ? { displayName: String(flags.name) } : {}),
      ...(flags.preset ? { preset: String(flags.preset) } : {}),
      ...(flags.api ? { api: String(flags.api) } : {}),
      ...(flags["base-url"] ? { baseURL: String(flags["base-url"]) } : {}),
      ...(flags["api-key"] || flags.key ? { apiKey: String(flags["api-key"] || flags.key) } : {}),
      ...(flags["api-key-env"] ? { apiKeyEnv: String(flags["api-key-env"]) } : {}),
      ...(flags.model ? { models: [{ id: String(flags.model), name: String(flags.model) }] } : {}),
      ...(flags.revision !== undefined ? { expectedRevision: Number(flags.revision) } : {}),
    };
    const res = await requestJson(target, `/api/settings/providers/${encodeURIComponent(id)}`, {
      method: "PUT",
      token,
      body,
    });
    if (!checkResponse(res, Boolean(flags.json))) return 1;
    if (flags.json) emitJson(res.data);
    else console.log(`Saved provider ${id} (revision=${res.data.revision}).`);
    return 0;
  }

  if (sub === "probe") {
    const id = String(positional[0] || flags.id || "").trim();
    if (!id) return emitError("Missing provider id.", "agentnet switchboard probe <id>");
    const res = await requestJson(target, `/api/settings/providers/${encodeURIComponent(id)}/probe`, {
      method: "POST",
      token,
      body: {
        ...(flags.model ? { model: String(flags.model) } : {}),
      },
    });
    if (!checkResponse(res, Boolean(flags.json), { allowLogicalFalse: true })) return 1;
    if (flags.json) emitJson(res.data);
    else if (res.data.ok) console.log(`Ready · ${res.data.ttftMs}ms (${res.data.model})`);
    else {
      const hint = res.data.errorHint || res.data.error || "Probe failed";
      const suffix = res.data.suggestedApi ? ` | Suggested API: ${res.data.suggestedApi}` : "";
      console.log(`Failed (${res.data.stage || "probe"}): ${hint}${suffix}`);
    }
    return res.data.ok ? 0 : 1;
  }

  if (sub === "roles") {
    const body = {
      ...(flags.apply ? { applyToRunningWorkers: true } : {}),
      ...(flags.revision !== undefined ? { expectedRevision: Number(flags.revision) } : {}),
    };
    const effort = flags.effort ? String(flags.effort) : null;
    for (const r of ["lead", "partner", "watchdog"]) {
      if (flags[r]) {
        const parsed = parseRoleArg(flags[r], effort);
        if (!parsed) return emitError(`Invalid --${r} value.`, `Expected <provider>/<model>`);
        body[r] = parsed;
      }
    }
    const res = await requestJson(target, "/api/settings/roles", { method: "PUT", token, body });
    if (!checkResponse(res, Boolean(flags.json))) return 1;
    if (flags.json) emitJson(res.data);
    else console.log(`Updated role slots (revision=${res.data.revision}).`);
    return 0;
  }

  if (sub === "remove" || sub === "delete" || sub === "rm") {
    const id = String(positional[0] || flags.id || "").trim();
    if (!id) return emitError("Missing provider id.", "agentnet switchboard remove <id>");
    const qs = flags.revision !== undefined ? `?expectedRevision=${encodeURIComponent(String(flags.revision))}` : "";
    const res = await requestJson(target, `/api/settings/providers/${encodeURIComponent(id)}${qs}`, {
      method: "DELETE",
      token,
    });
    if (!checkResponse(res, Boolean(flags.json))) return 1;
    if (flags.json) emitJson(res.data);
    else console.log(`Removed provider ${id} (revision=${res.data.revision}).`);
    return 0;
  }

  return emitError(`Unknown switchboard subcommand "${sub}".`, "Run `agentnet switchboard --help`.");
}
