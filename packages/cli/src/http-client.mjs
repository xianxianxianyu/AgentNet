import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";

import {
  DEFAULT_URL,
  ENV_VARS,
  expandHome,
  resolveAgentNetHome as protoResolveAgentNetHome,
} from "../../protocol/src/index.mjs";

export { expandHome };

export function parseFlags(argv = [], booleanFlags = new Set(), multiValueFlags = new Set()) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (!token.startsWith("-") || token === "-") {
      positional.push(token);
      continue;
    }
    if (token === "-h") {
      flags.help = true;
      continue;
    }
    if (token === "-f") {
      flags.follow = true;
      continue;
    }
    if (token === "-p" && i + 1 < argv.length) {
      flags.port = argv[++i];
      continue;
    }
    if (token === "-n" && i + 1 < argv.length) {
      flags.lines = argv[++i];
      continue;
    }
    const eqIdx = token.indexOf("=");
    const rawKey = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
    const key = rawKey.replace(/^--?/, "");
    if (eqIdx >= 0) {
      const val = token.slice(eqIdx + 1);
      if (multiValueFlags.has(key)) {
        if (!Array.isArray(flags[key])) flags[key] = [];
        flags[key].push(val);
      } else {
        flags[key] = val;
      }
      continue;
    }
    if (booleanFlags.has(key)) {
      flags[key] = true;
      continue;
    }
    if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
      const val = argv[++i];
      if (multiValueFlags.has(key)) {
        if (!Array.isArray(flags[key])) flags[key] = [];
        flags[key].push(val);
      } else {
        flags[key] = val;
      }
    } else {
      flags[key] = true;
    }
  }
  return { flags, positional };
}

export function resolveAgentNetHome(flags = {}, env = process.env) {
  const raw =
    flags.home ||
    flags["agentnet-home"] ||
    env[ENV_VARS.HOME] ||
    env.MOYU_HOME ||
    "";
  return protoResolveAgentNetHome(raw || undefined);
}

export function resolveRouterTarget(flags = {}, env = process.env) {
  const rawSocket = String(
    flags.socket ||
      flags["tailnet-socket"] ||
      env[ENV_VARS.SOCKET] ||
      "",
  ).trim();
  const rawUrl = String(
    flags.url ||
      flags["router-url"] ||
      env[ENV_VARS.URL] ||
      "",
  ).trim();

  if (rawSocket) {
    return {
      socketPath: expandHome(rawSocket),
      baseUrl: "http://localhost",
      transport: "unix",
    };
  }
  if (rawUrl.startsWith("unix://")) {
    return {
      socketPath: expandHome(rawUrl.slice("unix://".length)),
      baseUrl: "http://localhost",
      transport: "unix",
    };
  }
  const baseUrl = (rawUrl || DEFAULT_URL).replace(/\/+$/, "");
  return {
    socketPath: null,
    baseUrl,
    transport: "http",
  };
}

function readTokenFileSafe(filePath) {
  try {
    if (!existsSync(filePath)) return "";
    return readFileSync(filePath, "utf8").trim();
  } catch {
    return "";
  }
}

export function resolveAuthToken({
  flags = {},
  agentnetHome = resolveAgentNetHome(flags),
  fromAgent = "",
  preferAdmin = false,
  env = process.env,
} = {}) {
  if (flags.token) return String(flags.token).trim();

  if (preferAdmin) {
    const envAdmin = String(
      env.AGENTNET_ADMIN_TOKEN ||
        env.AGENTNET_DAEMON_TOKEN ||
        env[ENV_VARS.TOKEN] ||
        "",
    ).trim();
    if (envAdmin) return envAdmin;
    const adminFile = readTokenFileSafe(path.join(agentnetHome, "router", "admin.token"));
    if (adminFile) return adminFile;
  }

  const normalizedAgent = String(fromAgent || "").trim();
  if (normalizedAgent && normalizedAgent !== "owner") {
    const agentTokenFile = readTokenFileSafe(
      path.join(agentnetHome, "agents", normalizedAgent, "token"),
    );
    if (agentTokenFile) return agentTokenFile;
    if (env[ENV_VARS.AGENT_ID] === normalizedAgent && env[ENV_VARS.TOKEN]) {
      return String(env[ENV_VARS.TOKEN]).trim();
    }
  }

  const envToken = String(
    env[ENV_VARS.TOKEN] ||
      env.AGENTNET_ADMIN_TOKEN ||
      env.AGENTNET_DAEMON_TOKEN ||
      env.MOYU_AGENT_TOKEN ||
      "",
  ).trim();
  if (envToken) return envToken;

  const adminFile = readTokenFileSafe(path.join(agentnetHome, "router", "admin.token"));
  if (adminFile) return adminFile;

  return "";
}

function buildRequestOptions(target, reqPath, { method = "GET", headers = {}, timeoutMs = 30_000 } = {}) {
  const normalizedPath = reqPath.startsWith("/") ? reqPath : `/${reqPath}`;
  if (target?.socketPath) {
    return {
      client: http,
      reqOpts: {
        socketPath: target.socketPath,
        path: normalizedPath,
        method,
        headers,
        timeout: timeoutMs,
      },
    };
  }
  const base = (target?.baseUrl || (typeof target === "string" ? target : DEFAULT_URL)).replace(/\/+$/, "");
  const parsed = new URL(`${base}${normalizedPath}`);
  const client = parsed.protocol === "https:" ? https : http;
  return {
    client,
    reqOpts: {
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method,
      headers,
      timeout: timeoutMs,
    },
  };
}

export function requestRaw(target, reqPath, { method = "GET", token = "", body = null, headers = {}, timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const reqHeaders = {
      Accept: "application/json",
      ...headers,
    };
    if (token && !reqHeaders.Authorization) {
      reqHeaders.Authorization = `Bearer ${token}`;
    }

    let rawBody = null;
    if (body !== null && body !== undefined) {
      if (Buffer.isBuffer(body)) {
        rawBody = body;
      } else if (typeof body === "string") {
        rawBody = Buffer.from(body, "utf8");
      } else {
        rawBody = Buffer.from(JSON.stringify(body), "utf8");
        if (!reqHeaders["Content-Type"]) {
          reqHeaders["Content-Type"] = "application/json; charset=utf-8";
        }
      }
      reqHeaders["Content-Length"] = String(rawBody.length);
    }

    const { client, reqOpts } = buildRequestOptions(target, reqPath, { method, headers: reqHeaders, timeoutMs });
    const req = client.request(reqOpts, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buffer = Buffer.concat(chunks);
        resolve({
          status: Number(res.statusCode || 0),
          headers: res.headers,
          buffer,
          raw: buffer.toString("utf8"),
        });
      });
    });
    req.on("timeout", () => {
      req.destroy(new Error(`Request timeout after ${timeoutMs}ms (${method} ${reqPath})`));
    });
    req.on("error", (err) => {
      reject(err);
    });
    if (rawBody) req.write(rawBody);
    req.end();
  });
}

export async function requestJson(target, reqPath, opts = {}) {
  try {
    const res = await requestRaw(target, reqPath, opts);
    let data = {};
    if (res.raw && res.raw.trim()) {
      try {
        data = JSON.parse(res.raw);
      } catch {
        data = { ok: false, raw: res.raw };
      }
    }
    return {
      status: res.status,
      headers: res.headers,
      data,
      raw: res.raw,
    };
  } catch (err) {
    return {
      status: 0,
      headers: {},
      data: {
        ok: false,
        code: "DaemonUnreachable",
        error: `Cannot reach AgentNet daemon (${err.message}). Start it with \`agentnet daemon install\` or \`agentnet ui\`.`,
      },
      raw: "",
    };
  }
}

export function openSseStream(target, reqPath, { token = "" } = {}) {
  const headers = { Accept: "text/event-stream" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const { client, reqOpts } = buildRequestOptions(target, reqPath, {
    method: "GET",
    headers,
    timeoutMs: 0,
  });
  return client.request(reqOpts);
}

const MIME_BY_EXT = {
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
};

export async function uploadBlobFile({ target, token, filePath, recipients = [] }) {
  const resolved = expandHome(String(filePath));
  if (!existsSync(resolved) || !statSync(resolved).isFile()) {
    throw new Error(`Attachment file not found: ${resolved}`);
  }
  const buf = readFileSync(resolved);
  const sha256 = createHash("sha256").update(buf).digest("hex");
  const filename = path.basename(resolved);
  const ext = path.extname(filename).toLowerCase();
  const contentType = MIME_BY_EXT[ext] || "application/octet-stream";

  const headers = {
    "Content-Type": contentType,
    "X-Blob-Filename": filename,
    "X-Blob-Content-Type": contentType,
  };
  if (Array.isArray(recipients) && recipients.length > 0) {
    headers["X-Blob-Recipients"] = recipients.join(",");
  }

  const res = await requestJson(target, `/api/router/blobs/${sha256}`, {
    method: "PUT",
    token,
    body: buf,
    headers,
    timeoutMs: 60_000,
  });
  if (res.status < 200 || res.status >= 300 || res.data?.ok === false) {
    throw new Error(res.data?.error || `Blob upload failed (HTTP ${res.status})`);
  }
  return {
    sha256,
    filename,
    size: buf.length,
    content_type: contentType,
    ...res.data,
  };
}

export function emitJson(data) {
  console.log(JSON.stringify(data, null, 2));
}

export function emitError(message, fix = "") {
  const out = { ok: false, error: message };
  if (fix) out.fix = fix;
  console.error(JSON.stringify(out, null, 2));
  return 1;
}
