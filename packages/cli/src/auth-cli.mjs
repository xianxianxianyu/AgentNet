import {
  emitError,
  emitJson,
  parseFlags,
  requestJson,
  resolveAgentNetHome,
  resolveAuthToken,
  resolveRouterTarget,
} from "./http-client.mjs";

const AUTH_BOOLEAN_FLAGS = new Set(["json", "help", "simulate"]);

function printAuthHelp() {
  console.log(`agentnet auth — All-in DSH Multi-OAuth & Subscription Bridge

Usage:
  agentnet auth flows [--json]
  agentnet auth status [provider] [--json]
  agentnet auth login <provider> [--method oauth|api-key] [--api-key <key>] [--base-url <url>]
                                 [--api <type>] [--client-id <id>] [--client-secret <sec>]
                                 [--simulate] [--code <answer>] [--json]
  agentnet auth respond <provider> --code <answer> [--json]
  agentnet auth logout <provider> [--json]

Providers:
  OAuth (pi-ai active): anthropic, openai-codex, github-copilot, kimi-coding, xai, openrouter, meta, radius
  DeepSeek / Google:    deepseek-account, deepseek-official, google-ai-ultra
  Custom Gateways:      apiconnect, openai (API key; bare openai OAuth is UNSERVED_OAUTH)`);
}

function checkResponse(res, jsonMode = false) {
  if (res.status >= 200 && res.status < 300 && res.data?.ok !== false) {
    return true;
  }
  if (jsonMode) {
    emitJson(res.data || { ok: false, status: res.status });
    return false;
  }
  emitError(res.data?.error || `HTTP ${res.status}`, res.data?.fix || "");
  return false;
}

export async function runAuthCli(argv = [], env = process.env) {
  const sub = argv[0];
  if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
    printAuthHelp();
    return 0;
  }

  const { flags, positional } = parseFlags(argv.slice(1), AUTH_BOOLEAN_FLAGS);
  if (flags.help) {
    printAuthHelp();
    return 0;
  }

  const agentnetHome = resolveAgentNetHome(flags, env);
  const target = resolveRouterTarget(flags, env);
  const token = resolveAuthToken({ flags, agentnetHome, preferAdmin: true, env });

  if (sub === "flows" || sub === "list") {
    const res = await requestJson(target, "/auth/flows", { method: "GET", token });
    if (!checkResponse(res, Boolean(flags.json))) return 1;
    if (flags.json) {
      emitJson(res.data);
      return 0;
    }
    const flows = res.data?.flows || [];
    for (const f of flows) {
      const badge = f.configured
        ? `[configured:${f.auth_kind || "ok"}${f.masked ? ` ${f.masked}` : ""}]`
        : f.unserved
          ? "[unserved-oauth/api-key]"
          : "[not-configured]";
      console.log(`  ${f.provider.padEnd(18)} ${badge} (${f.login_label || f.name})`);
    }
    return 0;
  }

  if (sub === "status") {
    const provider = String(positional[0] || flags.provider || "").trim();
    const endpoint = provider ? `/auth/flows/${encodeURIComponent(provider)}` : "/auth/flows";
    const res = await requestJson(target, endpoint, { method: "GET", token });
    if (!checkResponse(res, Boolean(flags.json))) return 1;
    emitJson(res.data);
    return 0;
  }

  if (sub === "login") {
    const provider = String(positional[0] || flags.provider || "").trim().toLowerCase();
    if (!provider) {
      return emitError("Missing provider id.", "agentnet auth login <provider>");
    }
    const apiKey = flags["api-key"] || flags.key || "";
    const method = flags.method || (apiKey ? "api-key" : "oauth");
    const body = {
      action: "start",
      method,
      ...(apiKey ? { api_key: String(apiKey) } : {}),
      ...(flags["base-url"] ? { base_url: String(flags["base-url"]) } : {}),
      ...(flags.api ? { api: String(flags.api) } : {}),
      ...(flags.simulate ? { simulate: true } : {}),
      ...(flags.code || flags.answer ? { code: String(flags.code || flags.answer) } : {}),
      ...(flags["client-id"] || flags["client-secret"]
        ? {
            client: {
              ...(flags["client-id"] ? { clientId: String(flags["client-id"]) } : {}),
              ...(flags["client-secret"] ? { clientSecret: String(flags["client-secret"]) } : {}),
            },
          }
        : {}),
    };
    const res = await requestJson(target, `/auth/flows/${encodeURIComponent(provider)}`, {
      method: "POST",
      token,
      body,
    });
    if (!checkResponse(res, Boolean(flags.json))) return 1;
    if (flags.json) {
      emitJson(res.data);
      return 0;
    }
    console.log(
      `Auth ${provider}: status=${res.data?.status || "ok"}${res.data?.flow?.masked ? ` (${res.data.flow.masked})` : ""}`,
    );
    if (res.data?.attempt?.pending_prompt?.message) {
      console.log(`Prompt: ${res.data.attempt.pending_prompt.message}`);
    }
    return 0;
  }

  if (sub === "respond") {
    const provider = String(positional[0] || flags.provider || "").trim().toLowerCase();
    const answer = String(flags.code || flags.answer || positional[1] || "").trim();
    if (!provider || !answer) {
      return emitError("Usage: agentnet auth respond <provider> --code <answer>");
    }
    const res = await requestJson(target, `/auth/flows/${encodeURIComponent(provider)}`, {
      method: "POST",
      token,
      body: { action: "respond", answer },
    });
    if (!checkResponse(res, Boolean(flags.json))) return 1;
    emitJson(res.data);
    return 0;
  }

  if (sub === "logout" || sub === "revoke") {
    const provider = String(positional[0] || flags.provider || "").trim().toLowerCase();
    if (!provider) {
      return emitError("Usage: agentnet auth logout <provider>");
    }
    const res = await requestJson(target, `/auth/flows/${encodeURIComponent(provider)}`, {
      method: "POST",
      token,
      body: { action: "logout" },
    });
    if (!checkResponse(res, Boolean(flags.json))) return 1;
    if (flags.json) emitJson(res.data);
    else console.log(`Revoked credentials for ${provider}.`);
    return 0;
  }

  return emitError(`Unknown auth subcommand "${sub}".`, "Run `agentnet auth --help`.");
}
