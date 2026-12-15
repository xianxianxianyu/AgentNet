import fs from "node:fs";
import path from "node:path";

import { ENV_VARS } from "../../protocol/src/index.mjs";
import {
  emitError,
  emitJson,
  openSseStream,
  parseFlags,
  requestJson,
  requestRaw,
  resolveAgentNetHome,
  resolveAuthToken,
  resolveRouterTarget,
} from "./http-client.mjs";

function printHelp() {
  console.log(`AgentNet Router / MTA Exchange CLI

Usage:
  agentnet status [--json]                     (or: agentnet router status)
  agentnet identity [--json]                   Show node ID & Ed25519 public key
  agentnet peer list [--json]
  agentnet peer add <peer_id> --url <url> --pubkey <pem-or-file> [--agents "*"]
  agentnet peer remove <peer_id>
  agentnet peer ping <peer_id>
  agentnet upstream show|clear|set <peer_id>
  agentnet inbox [--agent <id>] [--json]
  agentnet watch [--agent <id>] [--json]
  agentnet ack <msg_id> [--agent <id>]
  agentnet blob-get <sha256> [--out <file>]
  agentnet gc [--ttl-days 7] [--json]
  agentnet logs [--limit 50] [--agent <id>] [--json]
  agentnet dlq list [--agent <id>] [--json]
  agentnet dlq replay <msg_id> [--agent <id>] [--json]
  agentnet tenant list|create|topup|revoke ...`);
}

export async function runRouterCli(argv, env = process.env) {
  const sub = argv[0];
  if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
    printHelp();
    return 0;
  }

  const { flags, positional } = parseFlags(
    argv.slice(1),
    new Set(["json", "help", "all", "errors", "only-errors"]),
  );
  if (flags.help) {
    printHelp();
    return 0;
  }

  const agentnetHome = resolveAgentNetHome(flags, env);
  const target = resolveRouterTarget(flags, env);

  if (sub === "status") {
    const token = resolveAuthToken({ flags, agentnetHome, preferAdmin: true, env });
    const res = await requestJson(target, "/api/router/status", { method: "GET", token });
    emitJson(res.data);
    return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
  }

  if (sub === "identity") {
    const token = resolveAuthToken({ flags, agentnetHome, preferAdmin: true, env });
    const res = await requestJson(target, "/api/router/identity", { method: "GET", token });
    emitJson(res.data);
    return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
  }

  if (sub === "peer") {
    const verb = positional[0] || "list";
    const token = resolveAuthToken({ flags, agentnetHome, preferAdmin: true, env });

    if (verb === "list" || verb === "ls") {
      const res = await requestJson(target, "/api/router/peers", { method: "GET", token });
      emitJson(res.data);
      return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
    }

    if (verb === "add") {
      const peerId = String(positional[1] || flags["peer-id"] || flags.id || "").trim();
      const peerUrl = String(flags.url || positional[2] || "").trim();
      let pubkey = String(flags.pubkey || flags["public-key"] || "").trim();
      if (!pubkey && flags["pubkey-file"] && fs.existsSync(String(flags["pubkey-file"]))) {
        pubkey = fs.readFileSync(String(flags["pubkey-file"]), "utf8").trim();
      }
      if (!peerId || !peerUrl) {
        return emitError("Missing peer_id or --url.", "agentnet peer add <peer_id> --url <url> --pubkey <pem>");
      }
      const allowedAgents = flags.agents
        ? String(flags.agents).split(",").map((s) => s.trim()).filter(Boolean)
        : ["*"];
      const res = await requestJson(target, "/api/router/peers", {
        method: "POST",
        token,
        body: {
          peer_id: peerId,
          url: peerUrl,
          public_key: pubkey,
          public_key_pem: pubkey,
          fingerprint: flags.fingerprint || undefined,
          allowed_agents: allowedAgents,
        },
      });
      emitJson(res.data);
      return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
    }

    if (verb === "remove" || verb === "rm") {
      const peerId = String(positional[1] || flags["peer-id"] || flags.id || "").trim();
      if (!peerId) return emitError("Missing peer_id.", "agentnet peer remove <peer_id>");
      const res = await requestJson(target, `/api/router/peers/${encodeURIComponent(peerId)}`, {
        method: "DELETE",
        token,
      });
      emitJson(res.data);
      return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
    }

    if (verb === "ping") {
      const peerId = String(positional[1] || flags["peer-id"] || "").trim();
      if (!peerId) return emitError("Missing peer_id.", "agentnet peer ping <peer_id>");
      const res = await requestJson(target, `/api/router/peers/${encodeURIComponent(peerId)}/ping`, {
        method: "POST",
        token,
        body: {},
      });
      emitJson(res.data);
      return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
    }

    if (verb === "agents" || verb === "discover") {
      const peerId = String(positional[1] || flags["peer-id"] || "").trim();
      const qs = peerId ? `?peer_id=${encodeURIComponent(peerId)}` : "";
      const res = await requestJson(target, `/api/router/remote-agents${qs}`, {
        method: "GET",
        token,
      });
      emitJson(res.data);
      return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
    }

    return emitError(`Unknown peer subcommand "${verb}".`, "Use: list | add | remove | ping | agents");
  }

  if (sub === "upstream") {
    const verb = positional[0] || "show";
    const token = resolveAuthToken({ flags, agentnetHome, preferAdmin: true, env });
    if (verb === "show" || verb === "get") {
      const res = await requestJson(target, "/api/router/upstream", { method: "GET", token });
      emitJson(res.data);
      return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
    }
    if (verb === "set") {
      const peerId = String(positional[1] || flags.peer || flags["peer-id"] || "").trim();
      if (!peerId) return emitError("Missing peer_id.", "agentnet upstream set <peer_id>");
      const res = await requestJson(target, "/api/router/upstream", {
        method: "POST",
        token,
        body: { peer_id: peerId },
      });
      emitJson(res.data);
      return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
    }
    if (verb === "clear" || verb === "unset") {
      const res = await requestJson(target, "/api/router/upstream", { method: "DELETE", token });
      emitJson(res.data);
      return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
    }
    return emitError(`Unknown upstream subcommand "${verb}".`, "Use: show | set | clear");
  }

  if (sub === "inbox") {
    const agentId = String(flags.agent || positional[0] || env[ENV_VARS.AGENT_ID] || "owner").trim();
    const token = resolveAuthToken({ flags, agentnetHome, fromAgent: agentId, env });
    const res = await requestJson(
      target,
      `/api/router/inbox?agent=${encodeURIComponent(agentId)}`,
      { method: "GET", token },
    );
    emitJson(res.data);
    return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
  }

  if (sub === "ack") {
    const msgId = String(positional[0] || flags["msg-id"] || "").trim();
    if (!msgId) return emitError("Missing msg_id.", "agentnet ack <msg_id> [--agent <id>]");
    const agentId = String(flags.agent || env[ENV_VARS.AGENT_ID] || "owner").trim();
    const token = resolveAuthToken({ flags, agentnetHome, fromAgent: agentId, env });
    const res = await requestJson(target, `/api/router/messages/${encodeURIComponent(msgId)}/ack`, {
      method: "POST",
      token,
      body: { agent_id: agentId, msg_id: msgId },
    });
    emitJson(res.data);
    return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
  }

  if (sub === "watch") {
    const agentId = String(flags.agent || positional[0] || env[ENV_VARS.AGENT_ID] || "owner").trim();
    const token = resolveAuthToken({ flags, agentnetHome, fromAgent: agentId, env });
    return new Promise((resolve) => {
      const req = openSseStream(
        target,
        `/api/router/stream?agent_id=${encodeURIComponent(agentId)}`,
        { token },
      );
      req.on("response", (res) => {
        if (res.statusCode !== 200) {
          console.error(`[agentnet watch] failed with HTTP ${res.statusCode}`);
          resolve(1);
          return;
        }
        res.setEncoding("utf8");
        res.on("data", (chunk) => process.stdout.write(chunk));
        res.on("end", () => resolve(0));
      });
      req.on("error", (err) => {
        console.error(`[agentnet watch] ${err.message}`);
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

  if (sub === "blob-get") {
    const sha256 = String(positional[0] || flags.sha256 || "").trim();
    if (!sha256) return emitError("Missing sha256.", "agentnet blob-get <sha256> [--out <file>]");
    const agentId = String(flags.agent || env[ENV_VARS.AGENT_ID] || "owner").trim();
    const token = resolveAuthToken({ flags, agentnetHome, fromAgent: agentId, preferAdmin: true, env });
    const res = await requestRaw(target, `/api/router/blobs/${encodeURIComponent(sha256)}`, {
      method: "GET",
      token,
    });
    if (res.status < 200 || res.status >= 300) {
      console.error(res.raw || `HTTP ${res.status}`);
      return 1;
    }
    if (flags.out) {
      fs.mkdirSync(path.dirname(String(flags.out)), { recursive: true });
      fs.writeFileSync(String(flags.out), res.buffer);
      if (flags.json) emitJson({ ok: true, sha256, bytes: res.buffer.length, out: flags.out });
      else console.log(`Wrote ${res.buffer.length} bytes to ${flags.out}`);
    } else {
      process.stdout.write(res.buffer);
    }
    return 0;
  }

  if (sub === "gc") {
    const token = resolveAuthToken({ flags, agentnetHome, preferAdmin: true, env });
    const res = await requestJson(target, "/api/router/gc", {
      method: "POST",
      token,
      body: flags["ttl-days"] ? { ttl_days: Number(flags["ttl-days"]) } : {},
    });
    emitJson(res.data);
    return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
  }

  if (sub === "logs") {
    const token = resolveAuthToken({ flags, agentnetHome, preferAdmin: true, env });
    const qs = new URLSearchParams();
    if (flags.limit) qs.set("limit", String(flags.limit));
    if (flags.agent) qs.set("agent", String(flags.agent));
    const q = qs.toString() ? `?${qs.toString()}` : "";
    const res = await requestJson(target, `/api/router/logs${q}`, { method: "GET", token });
    emitJson(res.data);
    return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
  }

  if (sub === "dlq") {
    const verb = positional[0] || "list";
    const token = resolveAuthToken({ flags, agentnetHome, preferAdmin: true, env });
    if (verb === "list" || verb === "ls") {
      const qs = flags.agent ? `?agent=${encodeURIComponent(String(flags.agent))}` : "";
      const res = await requestJson(target, `/api/router/dlq${qs}`, { method: "GET", token });
      emitJson(res.data);
      return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
    }
    if (verb === "replay") {
      const msgId = String(positional[1] || flags.id || flags["msg-id"] || "").trim();
      if (!msgId) return emitError("Missing msg_id.", "agentnet dlq replay <msg_id> [--agent <id>]");
      const res = await requestJson(target, `/api/router/dlq/${encodeURIComponent(msgId)}/replay`, {
        method: "POST",
        token,
        body: flags.agent ? { agent_id: String(flags.agent) } : {},
      });
      emitJson(res.data);
      return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
    }
    return emitError(`Unknown dlq subcommand "${verb}".`, "Use: list | replay");
  }

  if (sub === "tenant") {
    const verb = positional[0] || "list";
    const token = resolveAuthToken({ flags, agentnetHome, preferAdmin: true, env });
    if (verb === "list" || verb === "ls") {
      const res = await requestJson(target, "/api/router/tenants", { method: "GET", token });
      emitJson(res.data);
      return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
    }
    if (verb === "usage" || verb === "show") {
      const tenantId = String(positional[1] || flags.id || flags["tenant-id"] || "").trim();
      if (!tenantId) return emitError("Missing tenant_id.", "agentnet tenant usage <tenant_id>");
      const res = await requestJson(target, `/api/router/tenants/${encodeURIComponent(tenantId)}/usage`, {
        method: "GET",
        token,
      });
      emitJson(res.data);
      return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
    }
    if (verb === "create") {
      const tenantId = String(positional[1] || flags.id || flags["tenant-id"] || "").trim();
      if (!tenantId) {
        return emitError(
          "Missing tenant_id.",
          "agentnet tenant create <tenant_id> [--name ...] [--credits 100] [--rpm 60]",
        );
      }
      const res = await requestJson(target, "/api/router/tenants", {
        method: "POST",
        token,
        body: {
          tenant_id: tenantId,
          name: flags.name || tenantId,
          credits: flags.credits !== undefined ? Number(flags.credits) : 100,
          rpm_limit: flags.rpm !== undefined ? Number(flags.rpm) : 60,
          max_concurrency: flags["max-concurrency"] !== undefined ? Number(flags["max-concurrency"]) : flags.concurrency !== undefined ? Number(flags.concurrency) : 2,
          allowed_slugs: flags.slugs
            ? String(flags.slugs).split(",").map((s) => s.trim()).filter(Boolean)
            : ["*"],
        },
      });
      emitJson(res.data);
      return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
    }
    if (verb === "topup") {
      const tenantId = String(positional[1] || flags.id || "").trim();
      const amount = Number(positional[2] ?? flags.credits ?? flags.amount);
      if (!tenantId || !Number.isFinite(amount)) {
        return emitError("Missing tenant_id or amount.", "agentnet tenant topup <tenant_id> <credits>");
      }
      const res = await requestJson(
        target,
        `/api/router/tenants/${encodeURIComponent(tenantId)}/topup`,
        { method: "POST", token, body: { credits: amount } },
      );
      emitJson(res.data);
      return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
    }
    if (verb === "revoke") {
      const tenantId = String(positional[1] || flags.id || "").trim();
      if (!tenantId) return emitError("Missing tenant_id.", "agentnet tenant revoke <tenant_id>");
      const res = await requestJson(
        target,
        `/api/router/tenants/${encodeURIComponent(tenantId)}/revoke`,
        { method: "POST", token, body: {} },
      );
      emitJson(res.data);
      return res.status >= 200 && res.status < 300 && res.data?.ok !== false ? 0 : 1;
    }
    return emitError(`Unknown tenant subcommand "${verb}".`, "Use: list | usage | create | topup | revoke");
  }

  return emitError(`Unknown router subcommand "${sub}".`, "Run `agentnet router --help` for usage.");
}
