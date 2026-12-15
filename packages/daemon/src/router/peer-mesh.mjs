import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
} from "node:crypto";
import { chmod } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import os from "node:os";

import { ENV_VARS } from "../../../protocol/src/index.mjs";
import { constantTimeHexEqual } from "./auth-gate.mjs";
import {
  createHttpError,
  ensurePrivateDir,
  isValidAgentId,
  isValidPeerId,
  readJsonIfExists,
  writeJsonAtomic,
} from "./router-store.mjs";

export const PEER_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const REPLAY_WINDOW_MS = 310_000;
export const MAX_REPLAY_ENTRIES = 50_000;

export function sha256BufferHex(buf) {
  const input = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || "", "utf8");
  return createHash("sha256").update(input).digest("hex");
}

function sanitizeNodeId(raw) {
  let cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-._]+$/, "");
  while (cleaned.includes("..")) {
    cleaned = cleaned.replace(/\.\./g, ".");
  }
  cleaned = cleaned.slice(0, 64).replace(/[-._]+$/, "");
  if (!cleaned || !isValidPeerId(cleaned)) {
    return `node-${randomBytes(3).toString("hex")}`;
  }
  return cleaned;
}

export function buildDefaultNodeId() {
  const host = os.hostname().split(".")[0] || "agentnet";
  const prefix = sanitizeNodeId(host).slice(0, 50) || "node";
  return sanitizeNodeId(`${prefix}-${randomBytes(3).toString("hex")}`);
}

export function importEd25519PublicKey(keyStr) {
  const raw = String(keyStr || "").trim();
  if (!raw) {
    throw createHttpError(400, "Missing peer Ed25519 public key.", {
      code: "InvalidPeerPublicKey",
    });
  }
  let keyObj;
  try {
    if (raw.includes("-----BEGIN PUBLIC KEY-----")) {
      keyObj = createPublicKey({ key: raw, format: "pem" });
    } else {
      const der = Buffer.from(raw, "base64");
      if (der.length === 0) throw new Error("Empty base64 DER");
      keyObj = createPublicKey({ key: der, format: "der", type: "spki" });
    }
  } catch (err) {
    throw createHttpError(
      400,
      `Invalid Ed25519 public key: ${err instanceof Error ? err.message : String(err)}`,
      { code: "InvalidPeerPublicKey" },
    );
  }

  if (keyObj.asymmetricKeyType !== "ed25519") {
    throw createHttpError(
      400,
      `Expected Ed25519 public key, got "${keyObj.asymmetricKeyType || "unknown"}".`,
      { code: "InvalidPeerPublicKey" },
    );
  }

  const spkiDer = keyObj.export({ format: "der", type: "spki" });
  return {
    keyObj,
    publicKeyBase64: spkiDer.toString("base64"),
    fingerprint: sha256BufferHex(spkiDer),
  };
}

function importEd25519PrivateKey(keyStr) {
  const raw = String(keyStr || "").trim();
  if (raw.includes("-----BEGIN PRIVATE KEY-----")) {
    return createPrivateKey({ key: raw, format: "pem" });
  }
  return createPrivateKey({
    key: Buffer.from(raw, "base64"),
    format: "der",
    type: "pkcs8",
  });
}

export function buildPeerCanonicalString({
  method,
  pathWithQuery,
  peerId,
  timestampMs,
  nonce,
  bodySha256,
}) {
  return [
    "v1",
    String(method || "GET").toUpperCase(),
    String(pathWithQuery || "/"),
    String(peerId || ""),
    String(timestampMs),
    String(nonce || ""),
    String(bodySha256 || "").toLowerCase(),
  ].join("\n");
}

function normalizeAllowedAgents(raw) {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(",")
      : ["*"];
  const out = [];
  for (const item of items) {
    const clean = String(item || "").trim();
    if (!clean) continue;
    if (clean === "*" || clean === "owner" || isValidAgentId(clean)) {
      if (!out.includes(clean)) out.push(clean);
    }
  }
  return out.length > 0 ? out : ["*"];
}

function getHeader(headers, ...names) {
  if (!headers) return "";
  for (const name of names) {
    const val = headers[name.toLowerCase()];
    if (Array.isArray(val) && val.length > 0) {
      const s = String(val[0] || "").trim();
      if (s) return s;
    } else if (val !== undefined) {
      const s = String(val).trim();
      if (s) return s;
    }
  }
  return "";
}

export class PeerMesh {
  constructor({ store, nodeId = "" }) {
    this.store = store;
    this._requestedNodeId = String(nodeId || "").trim();
    this.identity = null;
    this._privateKeyObj = null;
    this._publicKeyObj = null;
    this.peers = {};
    this.upstreamPeerId = null;
    this._remoteAgentsCache = new Map();
    this._peerKeyCache = new Map();
    this._replayNonces = new Map();
    this._writeQueue = Promise.resolve();
  }

  _serialize(fn) {
    const next = this._writeQueue.then(fn, fn);
    this._writeQueue = next.catch(() => {});
    return next;
  }

  async init() {
    await ensurePrivateDir(this.store.routerDir);

    const existing = await readJsonIfExists(this.store.nodeIdentityPath);
    if (
      existing &&
      typeof existing === "object" &&
      existing.node_id &&
      existing.public_key &&
      existing.private_key
    ) {
      const pub = importEd25519PublicKey(existing.public_key);
      const priv = importEd25519PrivateKey(existing.private_key);
      let resolvedNodeId = existing.node_id;
      let changed = false;
      if (this._requestedNodeId) {
        const requested = sanitizeNodeId(this._requestedNodeId);
        if (requested !== resolvedNodeId) {
          resolvedNodeId = requested;
          changed = true;
        }
      }
      this.identity = {
        v: 1,
        node_id: resolvedNodeId,
        algorithm: "ed25519",
        public_key: pub.publicKeyBase64,
        private_key: String(existing.private_key).trim(),
        fingerprint: pub.fingerprint,
        created_at: existing.created_at || new Date().toISOString(),
      };
      this._publicKeyObj = pub.keyObj;
      this._privateKeyObj = priv;
      if (changed || existing.fingerprint !== pub.fingerprint) {
        await writeJsonAtomic(this.store.nodeIdentityPath, this.identity, { mode: 0o600 });
      } else {
        await chmod(this.store.nodeIdentityPath, 0o600).catch(() => {});
      }
    } else {
      const envNodeId =
        this._requestedNodeId || process.env[ENV_VARS.NODE_ID] || process.env.MOYU_NODE_ID || "";
      const nodeId = envNodeId ? sanitizeNodeId(envNodeId) : buildDefaultNodeId();
      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      const spkiDer = publicKey.export({ format: "der", type: "spki" });
      const pkcs8Der = privateKey.export({ format: "der", type: "pkcs8" });

      this.identity = {
        v: 1,
        node_id: nodeId,
        algorithm: "ed25519",
        public_key: spkiDer.toString("base64"),
        private_key: pkcs8Der.toString("base64"),
        fingerprint: sha256BufferHex(spkiDer),
        created_at: new Date().toISOString(),
      };
      this._publicKeyObj = publicKey;
      this._privateKeyObj = privateKey;
      await writeJsonAtomic(this.store.nodeIdentityPath, this.identity, { mode: 0o600 });
    }

    const peerData = await readJsonIfExists(this.store.trustedPeersPath);
    if (peerData && typeof peerData === "object" && peerData.peers && typeof peerData.peers === "object") {
      this.peers = { ...peerData.peers };
      await chmod(this.store.trustedPeersPath, 0o600).catch(() => {});
    } else {
      this.peers = {};
      await writeJsonAtomic(this.store.trustedPeersPath, { v: 1, peers: {} }, { mode: 0o600 });
    }

    const meshConfig = await readJsonIfExists(this.store.meshConfigPath);
    if (meshConfig && typeof meshConfig === "object" && meshConfig.upstream_peer_id) {
      const candidate = String(meshConfig.upstream_peer_id).trim();
      this.upstreamPeerId = this.peers[candidate] ? candidate : null;
      await chmod(this.store.meshConfigPath, 0o600).catch(() => {});
    } else {
      this.upstreamPeerId = null;
    }

    this._rebuildPeerKeyCache();
    return this.getPublicIdentity();
  }

  getUpstreamPeerId() {
    return this.upstreamPeerId || null;
  }

  async setUpstreamPeerId(rawPeerId) {
    const clean = rawPeerId === null || rawPeerId === undefined ? "" : String(rawPeerId).trim();
    if (clean && !this.peers[clean]) {
      throw createHttpError(404, `Trusted peer "${clean}" is not registered.`, {
        code: "PeerNotFound",
        fix: `Register peer first via \`agentnet peer add --id ${clean} --url <url> --pubkey <key>\`.`,
      });
    }
    return this._serialize(async () => {
      this.upstreamPeerId = clean || null;
      await writeJsonAtomic(
        this.store.meshConfigPath,
        {
          v: 1,
          upstream_peer_id: this.upstreamPeerId,
          updated_at: new Date().toISOString(),
        },
        { mode: 0o600 },
      );
      return {
        ok: true,
        upstream_peer_id: this.upstreamPeerId,
        peer: this.upstreamPeerId ? this.peers[this.upstreamPeerId] || null : null,
      };
    });
  }

  _rebuildPeerKeyCache() {
    this._peerKeyCache.clear();
    for (const [peerId, rec] of Object.entries(this.peers)) {
      if (!rec?.public_key) continue;
      try {
        const imported = importEd25519PublicKey(rec.public_key);
        this._peerKeyCache.set(peerId, imported.keyObj);
      } catch {
        // skip corrupted peer entry
      }
    }
  }

  getNodeId() {
    return this.identity?.node_id || "";
  }

  getPublicIdentity() {
    if (!this.identity) return null;
    return {
      ok: true,
      node_id: this.identity.node_id,
      algorithm: this.identity.algorithm,
      public_key: this.identity.public_key,
      fingerprint: this.identity.fingerprint,
      created_at: this.identity.created_at,
    };
  }

  async addPeer(input = {}) {
    const peerId = String(input.peer_id || input.peerId || input.id || "").trim();
    if (!isValidPeerId(peerId)) {
      throw createHttpError(400, `Invalid peer_id "${peerId}".`, {
        code: "InvalidPeerId",
        fix: "Use lowercase alphanumeric characters, '.', '_' or '-' (1-64 chars).",
      });
    }
    if (peerId === this.getNodeId()) {
      throw createHttpError(400, `Cannot register local node "${peerId}" as its own remote peer.`, {
        code: "InvalidPeerId",
      });
    }

    const rawUrl = String(input.url || "").trim();
    let parsedUrl;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      throw createHttpError(400, `Invalid peer URL "${rawUrl}".`, {
        code: "InvalidPeerUrl",
        fix: "Pass a valid http:// or https:// base URL.",
      });
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw createHttpError(400, `Unsupported peer URL protocol "${parsedUrl.protocol}".`, {
        code: "InvalidPeerUrl",
      });
    }
    const normalizedUrl = parsedUrl.origin + parsedUrl.pathname.replace(/\/+$/, "");

    const rawPubKey = String(input.public_key || input.publicKey || input.pubkey || "").trim();
    const imported = importEd25519PublicKey(rawPubKey);
    const allowedAgents = normalizeAllowedAgents(input.allowed_agents ?? input.allowedAgents ?? ["*"]);

    return this._serialize(async () => {
      const now = new Date().toISOString();
      const prev = this.peers[peerId];
      const record = {
        peer_id: peerId,
        url: normalizedUrl,
        public_key: imported.publicKeyBase64,
        fingerprint: imported.fingerprint,
        allowed_agents: allowedAgents,
        added_at: prev?.added_at || now,
        updated_at: now,
      };
      this.peers[peerId] = record;
      this._peerKeyCache.set(peerId, imported.keyObj);
      await writeJsonAtomic(
        this.store.trustedPeersPath,
        { v: 1, peers: this.peers },
        { mode: 0o600 },
      );
      return record;
    });
  }

  listPeers() {
    return Object.values(this.peers).sort((a, b) => a.peer_id.localeCompare(b.peer_id));
  }

  getPeer(peerId) {
    const clean = String(peerId || "").trim();
    return clean ? this.peers[clean] || null : null;
  }

  async removePeer(peerId) {
    const clean = String(peerId || "").trim();
    if (!clean || !this.peers[clean]) {
      throw createHttpError(404, `Trusted peer "${clean}" not found.`, {
        code: "PeerNotFound",
      });
    }
    return this._serialize(async () => {
      delete this.peers[clean];
      this._peerKeyCache.delete(clean);
      this._remoteAgentsCache.delete(clean);
      if (this.upstreamPeerId === clean) {
        this.upstreamPeerId = null;
        await writeJsonAtomic(
          this.store.meshConfigPath,
          {
            v: 1,
            upstream_peer_id: null,
            updated_at: new Date().toISOString(),
          },
          { mode: 0o600 },
        );
      }
      await writeJsonAtomic(
        this.store.trustedPeersPath,
        { v: 1, peers: this.peers },
        { mode: 0o600 },
      );
      return { ok: true, peer_id: clean, removed: true };
    });
  }

  async fetchPeerAgents(peerId, { timeoutMs = 1500, maxCacheAgeMs = 5000, force = false } = {}) {
    const clean = String(peerId || "").trim();
    if (!clean || !this.peers[clean]) {
      return { fetchedAt: Date.now(), online: false, agents: [] };
    }
    const cached = this._remoteAgentsCache.get(clean);
    if (!force && cached && Date.now() - cached.fetchedAt < maxCacheAgeMs) {
      return cached;
    }
    try {
      const { status, data } = await this.signedFetchJson(clean, {
        method: "GET",
        pathWithQuery: "/api/router/peer/agents",
        timeoutMs,
      });
      if (status === 200 && Array.isArray(data?.agents)) {
        const agents = data.agents
          .filter((a) => a && typeof a.agent_id === "string" && isValidAgentId(a.agent_id))
          .map((a) => ({
            agent_id: a.agent_id,
            peer_id: clean,
            address: `${a.agent_id}@${clean}`,
            role: String(a.role || ""),
            cli_driver: String(a.cli_driver || "mock"),
            capabilities: Array.isArray(a.capabilities) ? a.capabilities : [],
            topics: Array.isArray(a.topics) ? a.topics : [],
            state: String(a.state || "dormant"),
            is_upstream: clean === this.upstreamPeerId,
          }));
        const entry = { fetchedAt: Date.now(), online: true, agents };
        this._remoteAgentsCache.set(clean, entry);
        return entry;
      }
    } catch {
      // peer unreachable or older peer version without /peer/agents
    }
    const fallback = {
      fetchedAt: Date.now(),
      online: false,
      agents: cached?.agents || [],
    };
    this._remoteAgentsCache.set(clean, fallback);
    return fallback;
  }

  async listRemoteAgents({ timeoutMs = 1200, force = false } = {}) {
    const peers = this.listPeers();
    if (peers.length === 0) return [];
    const results = await Promise.all(
      peers.map((p) => this.fetchPeerAgents(p.peer_id, { timeoutMs, force })),
    );
    const out = [];
    for (const res of results) {
      for (const agent of res.agents || []) {
        out.push(agent);
      }
    }
    out.sort((a, b) => a.address.localeCompare(b.address));
    return out;
  }

  isAgentAllowedForPeer(peer, targetAgent) {
    const allowed = Array.isArray(peer?.allowed_agents) ? peer.allowed_agents : [];
    return allowed.includes("*") || allowed.includes(targetAgent);
  }

  signOutgoingRequest({
    method = "GET",
    pathWithQuery = "/",
    rawBody = Buffer.alloc(0),
    timestampMs = Date.now(),
    nonce = randomBytes(16).toString("hex"),
  } = {}) {
    if (!this.identity || !this._privateKeyObj) {
      throw createHttpError(500, "PeerMesh node identity is not initialized.", {
        code: "IdentityUninitialized",
      });
    }
    const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody || "", "utf8");
    const bodySha256 = sha256BufferHex(bodyBuf);
    const canonical = buildPeerCanonicalString({
      method,
      pathWithQuery,
      peerId: this.identity.node_id,
      timestampMs,
      nonce,
      bodySha256,
    });
    const signature = cryptoSign(null, Buffer.from(canonical, "utf8"), this._privateKeyObj).toString(
      "base64",
    );
    return {
      "X-AgentNet-Peer-Id": this.identity.node_id,
      "X-AgentNet-Timestamp": String(timestampMs),
      "X-AgentNet-Nonce": String(nonce),
      "X-AgentNet-Body-Sha256": bodySha256,
      "X-AgentNet-Signature": signature,
    };
  }

  _purgeReplayNonces(nowMs) {
    for (const [key, seenAt] of this._replayNonces.entries()) {
      if (nowMs - seenAt > REPLAY_WINDOW_MS) {
        this._replayNonces.delete(key);
      }
    }
    while (this._replayNonces.size > MAX_REPLAY_ENTRIES) {
      const oldestKey = this._replayNonces.keys().next().value;
      if (oldestKey === undefined) break;
      this._replayNonces.delete(oldestKey);
    }
  }

  verifyIncomingPeerRequest(req, rawBodyBuffer = Buffer.alloc(0), { nowMs = Date.now() } = {}) {
    const peerId = getHeader(req?.headers, "x-agentnet-peer-id", "x-moyu-peer-id");
    const tsRaw = getHeader(req?.headers, "x-agentnet-timestamp", "x-moyu-timestamp");
    const nonce = getHeader(req?.headers, "x-agentnet-nonce", "x-moyu-nonce");
    const claimedBodySha = getHeader(req?.headers, "x-agentnet-body-sha256", "x-moyu-body-sha256").toLowerCase();
    const signatureB64 = getHeader(req?.headers, "x-agentnet-signature", "x-moyu-signature");

    const peer = peerId ? this.getPeer(peerId) : null;
    if (!peerId || !peer) {
      throw createHttpError(403, `UntrustedPeer: peer "${peerId || "(missing)"}" is not in trusted-peers.json.`, {
        code: "UntrustedPeer",
        fix: "Register the sender's node_id and Ed25519 public key via `agentnet peer add`.",
      });
    }

    if (!tsRaw || !nonce || !claimedBodySha || !signatureB64) {
      throw createHttpError(403, "InvalidPeerSignature: missing required X-AgentNet-* signature headers.", {
        code: "InvalidPeerSignature",
      });
    }

    const ts = Number(tsRaw);
    if (!Number.isFinite(ts) || Math.abs(nowMs - ts) > PEER_CLOCK_SKEW_MS) {
      throw createHttpError(
        401,
        `ReplayRejected: peer timestamp "${tsRaw}" is outside the +/-${PEER_CLOCK_SKEW_MS / 1000}s window.`,
        { code: "ReplayRejected" },
      );
    }

    this._purgeReplayNonces(nowMs);
    const replayKey = `${peerId}:${nonce}`;
    if (this._replayNonces.has(replayKey)) {
      throw createHttpError(401, `ReplayRejected: duplicate nonce "${nonce}" from peer "${peerId}".`, {
        code: "ReplayRejected",
      });
    }

    const bodyBuf = Buffer.isBuffer(rawBodyBuffer)
      ? rawBodyBuffer
      : Buffer.from(rawBodyBuffer || "", "utf8");
    const actualBodySha = sha256BufferHex(bodyBuf);
    if (!constantTimeHexEqual(claimedBodySha, actualBodySha)) {
      throw createHttpError(403, "InvalidPeerSignature: X-AgentNet-Body-Sha256 mismatch.", {
        code: "InvalidPeerSignature",
      });
    }

    let pubKeyObj = this._peerKeyCache.get(peerId);
    if (!pubKeyObj) {
      pubKeyObj = importEd25519PublicKey(peer.public_key).keyObj;
      this._peerKeyCache.set(peerId, pubKeyObj);
    }

    const canonical = buildPeerCanonicalString({
      method: req.method || "GET",
      pathWithQuery: req.url || "/",
      peerId,
      timestampMs: tsRaw,
      nonce,
      bodySha256: actualBodySha,
    });

    let verified = false;
    try {
      verified = cryptoVerify(
        null,
        Buffer.from(canonical, "utf8"),
        pubKeyObj,
        Buffer.from(signatureB64, "base64"),
      );
    } catch {
      verified = false;
    }

    if (!verified) {
      throw createHttpError(403, `InvalidPeerSignature: Ed25519 signature verification failed for peer "${peerId}".`, {
        code: "InvalidPeerSignature",
      });
    }

    this._replayNonces.set(replayKey, nowMs);
    if (this._replayNonces.size > MAX_REPLAY_ENTRIES) {
      const oldestKey = this._replayNonces.keys().next().value;
      if (oldestKey !== undefined) this._replayNonces.delete(oldestKey);
    }

    return {
      role: "peer",
      peerId,
      nodeId: peerId,
      isPeer: true,
      isAdmin: false,
      peer,
      allowedAgents: Array.isArray(peer.allowed_agents) ? peer.allowed_agents : ["*"],
    };
  }

  signedFetchJson(peerId, { method = "GET", pathWithQuery = "/", body = null, timeoutMs = 60_000, signal = null } = {}) {
    const peer = this.getPeer(peerId);
    if (!peer) {
      return Promise.reject(
        createHttpError(404, `Trusted peer "${peerId}" is not registered.`, {
          code: "PeerNotFound",
          fix: `Register peer via \`agentnet peer add --id ${peerId} --url <url> --pubkey <key>\`.`,
        }),
      );
    }

    const parsedBase = new URL(peer.url);
    const client = parsedBase.protocol === "https:" ? https : http;
    const basePath = parsedBase.pathname === "/" ? "" : parsedBase.pathname.replace(/\/+$/, "");
    const relPath = pathWithQuery.startsWith("/") ? pathWithQuery : `/${pathWithQuery}`;
    const fullPath = `${basePath}${relPath}`;

    const rawBodyBuf = body !== null ? Buffer.from(JSON.stringify(body), "utf8") : Buffer.alloc(0);
    const sigHeaders = this.signOutgoingRequest({
      method,
      pathWithQuery: fullPath,
      rawBody: rawBodyBuf,
    });

    const headers = {
      Accept: "application/json",
      ...sigHeaders,
    };
    if (body !== null) {
      headers["Content-Type"] = "application/json; charset=utf-8";
      headers["Content-Length"] = String(rawBodyBuf.length);
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        fn(val);
      };

      const req = client.request(
        {
          hostname: parsedBase.hostname,
          port: parsedBase.port || (parsedBase.protocol === "https:" ? 443 : 80),
          path: fullPath,
          method: method.toUpperCase(),
          headers,
          timeout: timeoutMs,
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let data;
            try {
              data = text.trim() ? JSON.parse(text) : { ok: (res.statusCode || 500) < 400 };
            } catch {
              data = { ok: false, error: `Non-JSON response (${res.statusCode}): ${text.slice(0, 200)}` };
            }
            done(resolve, { status: res.statusCode || 0, data, headers: res.headers });
          });
          res.on("error", (err) => {
            done(
              reject,
              createHttpError(502, `Peer "${peerId}" response stream failed: ${err.message}`, {
                code: "PeerUnreachable",
              }),
            );
          });
        },
      );

      const onAbort = () => {
        req.destroy();
        done(
          reject,
          createHttpError(499, `Aborted request to peer "${peerId}".`, { code: "ClientAborted" }),
        );
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      req.on("timeout", () => {
        req.destroy();
        done(
          reject,
          createHttpError(504, `Timed out contacting peer "${peerId}" after ${timeoutMs}ms.`, {
            code: "PeerTimeout",
          }),
        );
      });
      req.on("error", (err) => {
        done(
          reject,
          createHttpError(502, `Cannot reach peer "${peerId}" (${peer.url}): ${err.message}`, {
            code: "PeerUnreachable",
          }),
        );
      });

      if (rawBodyBuf.length > 0) {
        req.write(rawBodyBuf);
      }
      req.end();
    });
  }

  signedOpenStream(peerId, { method = "GET", pathWithQuery = "/", timeoutMs = 60_000 } = {}) {
    const peer = this.getPeer(peerId);
    if (!peer) {
      return Promise.reject(
        createHttpError(404, `Trusted peer "${peerId}" is not registered.`, {
          code: "PeerNotFound",
        }),
      );
    }

    const parsedBase = new URL(peer.url);
    const client = parsedBase.protocol === "https:" ? https : http;
    const basePath = parsedBase.pathname === "/" ? "" : parsedBase.pathname.replace(/\/+$/, "");
    const relPath = pathWithQuery.startsWith("/") ? pathWithQuery : `/${pathWithQuery}`;
    const fullPath = `${basePath}${relPath}`;

    const sigHeaders = this.signOutgoingRequest({
      method,
      pathWithQuery: fullPath,
      rawBody: Buffer.alloc(0),
    });

    return new Promise((resolve, reject) => {
      let settled = false;
      const req = client.request(
        {
          hostname: parsedBase.hostname,
          port: parsedBase.port || (parsedBase.protocol === "https:" ? 443 : 80),
          path: fullPath,
          method: method.toUpperCase(),
          headers: sigHeaders,
          timeout: timeoutMs,
        },
        (res) => {
          settled = true;
          resolve({ status: res.statusCode || 0, headers: res.headers, res, req });
        },
      );
      req.on("timeout", () => {
        req.destroy();
        if (!settled) {
          settled = true;
          reject(
            createHttpError(504, `Timed out streaming from peer "${peerId}".`, {
              code: "PeerTimeout",
            }),
          );
        }
      });
      req.on("error", (err) => {
        if (!settled) {
          settled = true;
          reject(
            createHttpError(502, `Stream request to peer "${peerId}" failed: ${err.message}`, {
              code: "PeerUnreachable",
            }),
          );
        }
      });
      req.end();
    });
  }

  async pingPeer(peerId, { timeoutMs = 10_000 } = {}) {
    const startMs = Date.now();
    try {
      const { status, data } = await this.signedFetchJson(peerId, {
        method: "GET",
        pathWithQuery: "/api/router/peer/ping",
        timeoutMs,
      });
      return {
        ok: status === 200 && data?.ok === true,
        local_node_id: this.getNodeId(),
        peer_id: peerId,
        remote_node_id: data?.node_id || null,
        status,
        latency_ms: Date.now() - startMs,
        remote: data,
      };
    } catch (err) {
      return {
        ok: false,
        local_node_id: this.getNodeId(),
        peer_id: peerId,
        remote_node_id: null,
        status: Number.isInteger(err?.statusCode) ? err.statusCode : 502,
        latency_ms: Date.now() - startMs,
        error: err instanceof Error ? err.message : String(err),
        code: err?.code || "PeerUnreachable",
      };
    }
  }
}
