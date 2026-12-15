import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { SENSITIVE_ENV_KEYS } from "../../../protocol/src/index.mjs";
import { createHttpError, expandHome, readJsonIfExists, writeJsonAtomic } from "../router/router-store.mjs";
import { scrubBrainCredentialsEnv } from "./dsh-oauth-bridge.mjs";
import { findBinary } from "./sandbox-driver.mjs";

const SECRET_ENV_NAME_RE = /(TOKEN|SECRET|KEY|PASSWORD|PASS|AUTH|CREDENTIAL|COOKIE)/i;

function buildByomCleanEnv(baseEnv = process.env) {
  const scrubbed = scrubBrainCredentialsEnv({
    PATH: baseEnv.PATH || "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    HOME: baseEnv.HOME || os.homedir(),
    LANG: baseEnv.LANG || "en_US.UTF-8",
    TERM: "dumb",
  });
  return {
    ...scrubbed,
    AGENTNET_BYOM_ISOLATED: "1",
  };
}

function collectSecretValues(baseEnv = process.env, extraSecrets = []) {
  const vals = new Set();
  for (const s of extraSecrets) {
    const clean = String(s || "").trim();
    if (clean.length >= 6) vals.add(clean);
  }
  for (const [k, v] of Object.entries(baseEnv)) {
    if (!v) continue;
    if (SENSITIVE_ENV_KEYS.has(k) || SECRET_ENV_NAME_RE.test(k)) {
      const clean = String(v).trim();
      if (clean.length >= 6) vals.add(clean);
    }
  }
  return Array.from(vals);
}

export class ByomRegistry {
  constructor({ store, traceScrubber = null, authGate = null, broadcast = null } = {}) {
    this.store = store;
    this.traceScrubber = traceScrubber;
    this.authGate = authGate;
    this.broadcast = typeof broadcast === "function" ? broadcast : () => {};
    this.nodesPath = path.join(store.routerDir, "byom-nodes.json");
    this.nodes = new Map();
  }

  async init() {
    const saved = await readJsonIfExists(this.nodesPath);
    this.nodes.clear();
    if (saved && Array.isArray(saved.nodes)) {
      for (const n of saved.nodes) {
        if (n && n.node_id) this.nodes.set(n.node_id, n);
      }
    }
  }

  async _persist() {
    await writeJsonAtomic(
      this.nodesPath,
      { v: 1, nodes: Array.from(this.nodes.values()) },
      { mode: 0o600 },
    );
  }

  listNodes() {
    return Array.from(this.nodes.values()).map((n) => ({ ...n }));
  }

  getNode(nodeId) {
    const n = this.nodes.get(String(nodeId || "").trim());
    return n ? { ...n } : null;
  }

  async registerNode(input = {}) {
    const nodeId = String(input.node_id || input.id || "").trim();
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(nodeId)) {
      throw createHttpError(400, `Invalid BYOM node_id "${nodeId}".`, { code: "InvalidNodeId" });
    }
    const now = new Date().toISOString();
    const kind = input.endpoint_url || input.url ? "remote_http" : "local_clean";
    const record = {
      node_id: nodeId,
      label: String(input.label || input.name || nodeId).trim(),
      kind: String(input.kind || kind).trim(),
      endpoint_url: input.endpoint_url || input.url ? String(input.endpoint_url || input.url).trim() : null,
      workspace_dir: input.workspace_dir ? expandHome(input.workspace_dir) : null,
      capabilities: Array.isArray(input.capabilities)
        ? input.capabilities.map((c) => String(c).trim()).filter(Boolean)
        : [],
      status: "online",
      dsh_exec_host: {
        protocol: { major: 1, minor: 0 },
        transport: input.transport || (kind === "remote_http" ? "rpc-over-http" : "stdio-jsonrpc"),
        binary: input.dsh_exec_host_bin || findBinary("dsh-exec-host") || null,
        daemon_detected: Boolean(input.dsh_exec_host_bin || findBinary("dsh-exec-host")),
      },
      exec_count: Number(this.nodes.get(nodeId)?.exec_count || 0),
      registered_at: this.nodes.get(nodeId)?.registered_at || now,
      last_exec_at: this.nodes.get(nodeId)?.last_exec_at || null,
    };
    this.nodes.set(nodeId, record);
    await this._persist();
    this.broadcast({
      type: "byom.node.registered",
      node_id: nodeId,
      kind: record.kind,
      timestamp: now,
    });
    return { ...record };
  }

  async removeNode(nodeId) {
    const id = String(nodeId || "").trim();
    if (!this.nodes.has(id)) {
      throw createHttpError(404, `BYOM node "${id}" not found.`, { code: "ByomNodeNotFound" });
    }
    this.nodes.delete(id);
    await this._persist();
    return { ok: true, deleted: true, node_id: id };
  }

  async execOnNode(nodeId, { command, args = [], cwd = null, timeoutMs = 15_000, extraSecrets = [] } = {}) {
    const node = this.nodes.get(String(nodeId || "").trim());
    if (!node) {
      throw createHttpError(404, `BYOM node "${nodeId}" not found.`, { code: "ByomNodeNotFound" });
    }

    const cmd = String(command || "").trim();
    if (!cmd) {
      throw createHttpError(400, "Missing command for BYOM exec.", { code: "InvalidCommand" });
    }
    const cleanEnv = buildByomCleanEnv(process.env);
    const secrets = collectSecretValues(process.env, [
      this.authGate?.getAdminToken?.(),
      this.authGate?.daemonToken,
      ...extraSecrets,
    ]);

    let rawResult;
    if (node.kind === "remote_http" && node.endpoint_url) {
      const res = await fetch(node.endpoint_url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command: cmd, args, cwd }),
      });
      const text = await res.text();
      rawResult = { exit_code: res.ok ? 0 : 1, stdout: text, stderr: "" };
    } else {
      const execCwd = cwd ? expandHome(cwd) : node.workspace_dir || os.tmpdir();
      const argList = Array.isArray(args) ? args.map((a) => String(a)) : [];
      rawResult = await new Promise((resolve) => {
        execFile(
          cmd,
          argList,
          { cwd: execCwd, env: cleanEnv, timeout: Math.min(60_000, Number(timeoutMs) || 15_000), encoding: "utf8" },
          (err, stdout, stderr) => {
            resolve({
              exit_code: err ? (typeof err.code === "number" ? err.code : 1) : 0,
              stdout: stdout || "",
              stderr: stderr || (err && !stdout && !stderr ? err.message : ""),
            });
          },
        );
      });
    }

    const scrubText = async (txt) => {
      const rawStr = String(txt ?? "");
      let out = rawStr;
      let preRedactions = 0;
      for (const s of secrets) {
        if (s && out.includes(s)) {
          const parts = out.split(s);
          preRedactions += Math.max(0, parts.length - 1);
          out = parts.join("[REDACTED:CREDENTIAL]");
        }
      }
      if (this.traceScrubber) {
        const res = await this.traceScrubber.scrub({
          text: out,
          agentId: `byom_${node.node_id}`,
          agentDir: path.join(this.store.agentnetHome, "agents", "__byom_none__"),
          workspaceDir: node.workspace_dir || "",
          knownSecrets: secrets,
        });
        return {
          text: res.output,
          scrubbed: preRedactions > 0 || res.scrubbed,
          redaction_count: preRedactions + Number(res.redaction_count || 0),
        };
      }
      return { text: out, scrubbed: preRedactions > 0, redaction_count: preRedactions };
    };

    const [scrubOut, scrubErr] = await Promise.all([
      scrubText(rawResult.stdout),
      scrubText(rawResult.stderr),
    ]);

    node.exec_count = Number(node.exec_count || 0) + 1;
    node.last_exec_at = new Date().toISOString();
    await this._persist();

    return {
      ok: rawResult.exit_code === 0,
      node_id: node.node_id,
      kind: node.kind,
      exit_code: rawResult.exit_code,
      stdout: scrubOut.text,
      stderr: scrubErr.text,
      scrubbed: Boolean(scrubOut.scrubbed || scrubErr.scrubbed),
      clean_env_isolated: true,
      dsh_exec_host: node.dsh_exec_host || {
        protocol: { major: 1, minor: 0 },
        transport: "stdio-jsonrpc",
      },
    };
  }
}
