import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";

import {
  DEFAULT_MAX_ATTEMPTS as PROTO_DEFAULT_MAX_ATTEMPTS,
  DEFAULT_TTL_MS as PROTO_DEFAULT_TTL_MS,
  MAX_CONTROL_LANE_BYTES,
  MAX_HOP_COUNT,
} from "../../../protocol/src/index.mjs";
import { isValidSha256 } from "./blob-store.mjs";
import {
  createHttpError,
  isEnvelopeExpired,
  isValidPeerId,
  matchesTopicPattern,
  parseExchangeTarget,
  readJsonIfExists,
} from "./router-store.mjs";

export const MAX_CONTROL_FRAME_BYTES = MAX_CONTROL_LANE_BYTES;
export const DEFAULT_MAX_HOPS = MAX_HOP_COUNT;
export const DEFAULT_MAX_ATTEMPTS = PROTO_DEFAULT_MAX_ATTEMPTS;
export const DEFAULT_TTL_MS = PROTO_DEFAULT_TTL_MS;
const DEDUP_CACHE_MAX = 5000;
const RECENT_REPLIES_MAX = 500;
const ALLOWED_EXCHANGE_MODES = new Set(["direct", "capability", "topic", "upstream", "reply", "published"]);

export function generateMsgId() {
  return `msg_${Date.now().toString(36)}_${randomBytes(6).toString("hex")}`;
}

export function generateTraceId() {
  return `trc_${Date.now().toString(36)}_${randomBytes(5).toString("hex")}`;
}

export class RouterEngine {
  constructor({
    store,
    authGate,
    blobStore,
    peerMesh = null,
    broadcast = null,
    onInboxReady = null,
    getAgentRoutingInfo = null,
  }) {
    this.store = store;
    this.authGate = authGate;
    this.blobStore = blobStore;
    this.peerMesh = peerMesh;
    this.broadcast = typeof broadcast === "function" ? broadcast : () => {};
    this.onInboxReady = typeof onInboxReady === "function" ? onInboxReady : null;
    this.getAgentRoutingInfo = typeof getAgentRoutingInfo === "function" ? getAgentRoutingInfo : null;

    this.streams = new Map();
    this.latestEphemeral = new Map();
    this.seenMsgIds = new Map();
    this.replyWaiters = new Map();
    this.recentReplies = new Map();
    this.wakePaused = new Set();
    this.stats = {
      enqueued: 0,
      ephemeral_delivered: 0,
      ephemeral_dropped_offline: 0,
      acked: 0,
      deduplicated: 0,
      expired_pruned: 0,
      max_hops_rejected: 0,
      dead_lettered: 0,
      dlq_replayed: 0,
      gc_runs: 0,
      peer_forwarded: 0,
      peer_received: 0,
      peer_blobs_pulled: 0,
    };
    this._retryTimers = new Set();

    this._heartbeatTimer = setInterval(() => {
      for (const clientSet of this.streams.values()) {
        for (const client of clientSet) {
          try {
            client.res.write(`: ping ${Date.now()}\n\n`);
          } catch {
            clientSet.delete(client);
          }
        }
      }
    }, 20_000);
    this._heartbeatTimer.unref?.();
  }

  setOnInboxReady(fn) {
    this.onInboxReady = typeof fn === "function" ? fn : null;
  }

  setAgentRoutingInfoResolver(fn) {
    this.getAgentRoutingInfo = typeof fn === "function" ? fn : null;
  }

  setWakePaused(agentId, paused) {
    if (paused) {
      this.wakePaused.add(agentId);
    } else {
      this.wakePaused.delete(agentId);
    }
  }

  isWakePaused(agentId) {
    return this.wakePaused.has(agentId);
  }

  hasConnectedStream(agentId, { runnerOnly = false } = {}) {
    const set = this.streams.get(agentId);
    if (!set || set.size === 0) return false;
    if (!runnerOnly) return true;
    for (const c of set) {
      if (c.role === "runner") return true;
    }
    return false;
  }

  getConnectedAgentIds() {
    const out = [];
    for (const [agentId, set] of this.streams.entries()) {
      if (set.size > 0) out.push(agentId);
    }
    return out;
  }

  _rememberMsgId(msgId, info) {
    this.seenMsgIds.set(msgId, info);
    if (this.seenMsgIds.size > DEDUP_CACHE_MAX) {
      const oldestKey = this.seenMsgIds.keys().next().value;
      if (oldestKey !== undefined) this.seenMsgIds.delete(oldestKey);
    }
  }

  _rememberReply(replyToId, envelope) {
    this.recentReplies.set(replyToId, envelope);
    if (this.recentReplies.size > RECENT_REPLIES_MAX) {
      const oldestKey = this.recentReplies.keys().next().value;
      if (oldestKey !== undefined) this.recentReplies.delete(oldestKey);
    }
  }

  _pushToStreams(agentId, eventName, data) {
    const set = this.streams.get(agentId);
    if (!set || set.size === 0) return 0;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    let sent = 0;
    for (const client of Array.from(set)) {
      try {
        client.res.write(frame);
        sent += 1;
      } catch {
        set.delete(client);
      }
    }
    return sent;
  }

  registerReplyWaiter(msgId, timeoutMs = 60_000, signal = null) {
    if (this.recentReplies.has(msgId)) {
      const existing = this.recentReplies.get(msgId);
      return Promise.resolve(existing);
    }

    return new Promise((resolve, reject) => {
      const waitMs = Math.max(50, Math.min(30 * 60 * 1000, Number(timeoutMs) || 60_000));
      let settled = false;

      const entry = {
        resolve: (replyEnv) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (signal && onAbort) signal.removeEventListener("abort", onAbort);
          this._removeWaiter(msgId, entry);
          resolve(replyEnv);
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (signal && onAbort) signal.removeEventListener("abort", onAbort);
          this._removeWaiter(msgId, entry);
          reject(err);
        },
      };

      const timer = setTimeout(() => {
        entry.reject(
          createHttpError(504, `Timed out after ${waitMs}ms waiting for reply to ${msgId}.`, {
            code: "ReplyTimeout",
            details: { msg_id: msgId, timeout_ms: waitMs },
          }),
        );
      }, waitMs);
      timer.unref?.();

      const onAbort = () => {
        entry.reject(
          createHttpError(499, `Client aborted while waiting for reply to ${msgId}.`, {
            code: "ClientAborted",
          }),
        );
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      if (!this.replyWaiters.has(msgId)) {
        this.replyWaiters.set(msgId, new Set());
      }
      this.replyWaiters.get(msgId).add(entry);
    });
  }

  _removeWaiter(msgId, entry) {
    const set = this.replyWaiters.get(msgId);
    if (!set) return;
    set.delete(entry);
    if (set.size === 0) {
      this.replyWaiters.delete(msgId);
    }
  }

  _resolveWaiters(replyToId, replyEnvelope) {
    if (!replyToId) return false;
    this._rememberReply(replyToId, replyEnvelope);
    const set = this.replyWaiters.get(replyToId);
    if (!set || set.size === 0) return false;
    for (const waiter of Array.from(set)) {
      waiter.resolve(replyEnvelope);
    }
    this.replyWaiters.delete(replyToId);
    return true;
  }

  isRemoteTarget(toAddress) {
    const parsed = parseExchangeTarget(String(toAddress || "").trim());
    if (!parsed || parsed.mode !== "direct" || !parsed.peerId || !this.peerMesh) return false;
    return parsed.peerId !== this.peerMesh.getNodeId();
  }

  _totalBlobBytes(envelope) {
    if (!Array.isArray(envelope?.blobs)) return 0;
    let sum = 0;
    for (const b of envelope.blobs) {
      const sz = Number(b?.size || 0);
      if (Number.isFinite(sz) && sz > 0) sum += sz;
    }
    return sum;
  }

  async _recordReplyTrace(envelope, { peerId = null } = {}) {
    if (!envelope?.trace_id) return;
    const isErr = envelope.kind === "task.error";
    const now = new Date().toISOString();
    await this.store.recordTraceHop({
      msg_id: envelope.msg_id,
      parent_msg_id: envelope.parent_msg_id || envelope.reply_to || null,
      trace_id: envelope.trace_id,
      from: envelope.from,
      to: envelope.to,
      resolved_to: envelope.to,
      exchange_mode: envelope.exchange_mode || "reply",
      kind: envelope.kind,
      hop_count: envelope.hop_count || 0,
      lane: envelope.lane || "control",
      delivery: envelope.delivery || "at_least_once",
      status: isErr ? "failed" : "replied",
      blob_bytes: this._totalBlobBytes(envelope),
      error_code: isErr ? "TaskError" : null,
      error: isErr ? envelope.text : null,
      text_preview: envelope.ephemeral_session ? "[published reply]" : envelope.text,
      peer_id: peerId,
      created_at: envelope.created_at || now,
      updated_at: now,
    });
    await this._updateParentHopOnReply(envelope, isErr, now);
  }

  async _updateParentHopOnReply(replyEnv, isErr, updatedAt = null) {
    if (!replyEnv?.reply_to) return;
    const parentHop = this.store.getTraceHop(replyEnv.reply_to);
    if (!parentHop) return;
    const keepDlq =
      isErr && (parentHop.status === "dead_lettered" || Boolean(replyEnv.payload?.dead_lettered));
    await this.store.recordTraceHop({
      msg_id: replyEnv.reply_to,
      trace_id: parentHop.trace_id,
      status: keepDlq ? "dead_lettered" : isErr ? "failed" : "replied",
      ...(keepDlq
        ? {
            error_code: parentHop.error_code || "DeadLettered",
            error: parentHop.error || replyEnv.text,
          }
        : isErr
          ? { error_code: "TaskError", error: replyEnv.text }
          : {}),
      ...(updatedAt ? { updated_at: updatedAt } : {}),
    });
  }

  _normalizeBlobDescriptors(rawBlobs) {
    if (!Array.isArray(rawBlobs)) return [];
    return rawBlobs
      .filter((b) => b && typeof b === "object" && typeof b.sha256 === "string")
      .map((b) => ({
        sha256: b.sha256.trim().toLowerCase(),
        filename: b.filename ? String(b.filename) : `${b.sha256.slice(0, 12)}.bin`,
        size: Number.isFinite(Number(b.size)) ? Number(b.size) : 0,
        content_type: b.content_type ? String(b.content_type) : "application/octet-stream",
        ...(b.origin_peer && isValidPeerId(String(b.origin_peer).trim())
          ? { origin_peer: String(b.origin_peer).trim() }
          : {}),
      }));
  }

  async _tripMaxHops(envelope) {
    this.stats.max_hops_rejected += 1;
    const errText = `MaxHopsExceeded: hop_count ${envelope.hop_count} exceeds max_hops ${envelope.max_hops}. Circuit breaker tripped.`;
    if (envelope.trace_id && envelope.msg_id) {
      await this.store.recordTraceHop({
        msg_id: envelope.msg_id,
        parent_msg_id: envelope.parent_msg_id || envelope.reply_to || null,
        trace_id: envelope.trace_id,
        from: envelope.from,
        to: envelope.to,
        resolved_to: envelope.to,
        exchange_mode: envelope.exchange_mode || "direct",
        kind: envelope.kind || "task.request",
        hop_count: envelope.hop_count,
        lane: envelope.lane || "control",
        delivery: envelope.delivery || "at_least_once",
        status: "failed",
        blob_bytes: this._totalBlobBytes(envelope),
        error_code: "MaxHopsExceeded",
        error: errText,
        text_preview: envelope.ephemeral_session ? "[published invoke]" : envelope.text || "",
        created_at: envelope.created_at,
      });
    }
    await this.store.appendAudit({
      event: "message.rejected.max_hops",
      msg_id: envelope.msg_id,
      trace_id: envelope.trace_id || null,
      from: envelope.from,
      to: envelope.to,
      hop_count: envelope.hop_count,
      max_hops: envelope.max_hops,
    });
    this.broadcast({
      type: "agent.router.circuit_break",
      msg_id: envelope.msg_id,
      trace_id: envelope.trace_id || null,
      from: envelope.from,
      to: envelope.to,
      hop_count: envelope.hop_count,
      max_hops: envelope.max_hops,
      timestamp: new Date().toISOString(),
    });
    throw createHttpError(422, errText, {
      code: "MaxHopsExceeded",
      fix: "Break the agent ping-pong delegation cycle or inspect audit logs via `agentnet router logs`.",
      details: { hop_count: envelope.hop_count, max_hops: envelope.max_hops },
    });
  }

  async _pullBlobsFromPeer(blobs, { defaultPeerId, targetRecipient }) {
    if (!Array.isArray(blobs) || blobs.length === 0 || !this.blobStore || !this.peerMesh) {
      return;
    }
    const localAdmin = { isAdmin: true, agentId: "owner" };
    for (const blobRef of blobs) {
      const sha256 = String(blobRef?.sha256 || "").trim().toLowerCase();
      if (!isValidSha256(sha256)) {
        throw createHttpError(400, `Invalid blob SHA-256 "${blobRef?.sha256}" in peer envelope.`, {
          code: "InvalidSha256",
        });
      }
      const alreadyPresent =
        existsSync(this.blobStore.getBlobPath(sha256)) &&
        Boolean(await this.blobStore.getBlobMeta(sha256));
      if (alreadyPresent) {
        await this.blobStore.grantBlobAccess(sha256, [targetRecipient], localAdmin);
        continue;
      }

      const sourcePeerId =
        blobRef.origin_peer && this.peerMesh.getPeer(blobRef.origin_peer)
          ? blobRef.origin_peer
          : defaultPeerId;

      const { status, headers, res } = await this.peerMesh.signedOpenStream(sourcePeerId, {
        method: "GET",
        pathWithQuery: `/api/router/peer/blobs/${encodeURIComponent(sha256)}`,
      });

      if (status !== 200) {
        const errChunks = [];
        let errLen = 0;
        for await (const chunk of res) {
          if (errLen < 2048) {
            errChunks.push(chunk);
            errLen += chunk.length;
          }
        }
        const errText = Buffer.concat(errChunks).toString("utf8").trim();
        const mappedStatus = status === 403 || status === 404 ? status : 502;
        throw createHttpError(
          mappedStatus,
          `PeerBlobPullFailed: peer "${sourcePeerId}" returned ${status} for blob ${sha256}: ${errText}`,
          {
            code: "PeerBlobPullFailed",
            details: { peer_id: sourcePeerId, sha256, remote_status: status },
          },
        );
      }

      await this.blobStore.putStream(res, {
        expectedSha256: sha256,
        uploader: targetRecipient,
        recipients: [targetRecipient, "owner"],
        filename: blobRef.filename || `${sha256.slice(0, 12)}.bin`,
        contentType: headers["content-type"] || blobRef.content_type || "application/octet-stream",
        contentLength: headers["content-length"] ?? blobRef.size ?? null,
      });
      this.stats.peer_blobs_pulled += 1;
    }
  }

  normalizeAndValidateEnvelope(rawBody, principal, rawByteLength = null) {
    if (rawByteLength !== null && rawByteLength > MAX_CONTROL_FRAME_BYTES) {
      throw createHttpError(
        413,
        `ControlFrameTooLarge: payload is ${rawByteLength} bytes, exceeding the ${MAX_CONTROL_FRAME_BYTES}-byte Control Lane limit.`,
        {
          code: "ControlFrameTooLarge",
          fix: "Upload payloads larger than 16KB to the Data/Blob Lane via PUT /api/router/blobs/:sha256 (or pass --file to `agentnet send`) and attach the sha256 reference in envelope.blobs.",
          details: { bytes: rawByteLength, max_bytes: MAX_CONTROL_FRAME_BYTES },
        },
      );
    }

    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      throw createHttpError(400, "Envelope must be a JSON object.", { code: "InvalidEnvelope" });
    }

    const from = this.authGate.enforceSenderMatch(principal, rawBody.from);
    const to = String(rawBody.to || "").trim();
    const parsedTarget = parseExchangeTarget(to);
    if (!to || !parsedTarget) {
      throw createHttpError(400, `Invalid or missing recipient "to": "${to}".`, {
        code: "InvalidRecipient",
      });
    }

    const delivery = rawBody.delivery === "ephemeral" ? "ephemeral" : "at_least_once";
    const lane = rawBody.lane === "control" || !rawBody.lane ? "control" : String(rawBody.lane);
    const kind = String(rawBody.kind || "task.request").trim() || "task.request";
    const msgId = String(rawBody.msg_id || "").trim() || generateMsgId();
    const replyTo = rawBody.reply_to ? String(rawBody.reply_to).trim() : null;
    const parentMsgId = rawBody.parent_msg_id
      ? String(rawBody.parent_msg_id).trim()
      : replyTo || null;

    let traceId = rawBody.trace_id ? String(rawBody.trace_id).trim() : "";
    if (!traceId && replyTo) {
      traceId = this.store.getTraceHop(replyTo)?.trace_id || "";
    }
    if (!traceId && parentMsgId) {
      traceId = this.store.getTraceHop(parentMsgId)?.trace_id || "";
    }
    if (!traceId) {
      traceId = generateTraceId();
    }

    const rawExchangeMode = rawBody.exchange_mode ? String(rawBody.exchange_mode).trim() : "";
    let exchangeMode = ALLOWED_EXCHANGE_MODES.has(rawExchangeMode) ? rawExchangeMode : "";
    if (!exchangeMode) {
      if (rawBody.ephemeral_session === true || rawBody.external_tenant) {
        exchangeMode = "published";
      } else if (kind === "task.reply" || kind === "task.error" || replyTo) {
        exchangeMode = "reply";
      } else {
        exchangeMode = parsedTarget.mode;
      }
    }

    const hopCount = rawBody.hop_count !== undefined ? Number(rawBody.hop_count) : 0;
    if (!Number.isInteger(hopCount) || hopCount < 0) {
      throw createHttpError(400, `Invalid hop_count: ${rawBody.hop_count}`, {
        code: "InvalidHopCount",
      });
    }

    const requestedMaxHops =
      rawBody.max_hops !== undefined && Number.isInteger(Number(rawBody.max_hops))
        ? Math.max(1, Math.min(DEFAULT_MAX_HOPS, Number(rawBody.max_hops)))
        : DEFAULT_MAX_HOPS;

    const attempts =
      rawBody.attempts !== undefined && Number.isInteger(Number(rawBody.attempts)) && Number(rawBody.attempts) >= 0
        ? Number(rawBody.attempts)
        : 0;

    const maxAttempts =
      rawBody.max_attempts !== undefined && Number.isInteger(Number(rawBody.max_attempts))
        ? Math.max(1, Math.min(20, Number(rawBody.max_attempts)))
        : DEFAULT_MAX_ATTEMPTS;

    const ttlMs =
      rawBody.ttl_ms !== undefined && Number.isFinite(Number(rawBody.ttl_ms))
        ? Math.max(1, Number(rawBody.ttl_ms))
        : DEFAULT_TTL_MS;

    const blobs = this._normalizeBlobDescriptors(rawBody.blobs);

    const envelope = {
      v: 1,
      msg_id: msgId,
      trace_id: traceId,
      parent_msg_id: parentMsgId,
      exchange_mode: exchangeMode,
      from,
      to,
      kind,
      lane,
      delivery,
      reply_to: replyTo,
      correlation_id: rawBody.correlation_id ? String(rawBody.correlation_id).trim() : null,
      hop_count: hopCount,
      max_hops: requestedMaxHops,
      attempts,
      max_attempts: maxAttempts,
      ttl_ms: ttlMs,
      created_at: rawBody.created_at ? String(rawBody.created_at) : new Date().toISOString(),
      subject: rawBody.subject !== undefined ? String(rawBody.subject) : "",
      text: rawBody.text !== undefined ? String(rawBody.text) : "",
      payload: rawBody.payload && typeof rawBody.payload === "object" ? rawBody.payload : {},
      blobs,
    };

    if (rawBody.ephemeral_session === true) {
      envelope.ephemeral_session = true;
      if (rawBody.external_tenant) {
        envelope.external_tenant = String(rawBody.external_tenant).trim();
      }
    }

    const serializedBytes = Buffer.byteLength(JSON.stringify(envelope), "utf8");
    if (serializedBytes > MAX_CONTROL_FRAME_BYTES) {
      throw createHttpError(
        413,
        `ControlFrameTooLarge: normalized envelope is ${serializedBytes} bytes (max ${MAX_CONTROL_FRAME_BYTES}).`,
        {
          code: "ControlFrameTooLarge",
          fix: "Move large content into the Data/Blob Lane via PUT /api/router/blobs/:sha256 and pass only its sha256 reference in envelope.blobs.",
          details: { bytes: serializedBytes, max_bytes: MAX_CONTROL_FRAME_BYTES },
        },
      );
    }

    return envelope;
  }

  async _forwardToPeer(
    envelope,
    targetAddr,
    principal,
    {
      waitReply = false,
      timeoutMs = 60_000,
      signal = null,
      preserveOriginalTo = false,
      exchangeMode = "direct",
    } = {},
  ) {
    if (!this.peerMesh) {
      throw createHttpError(501, "PeerMesh is not enabled on this daemon.", { code: "PeerMeshDisabled" });
    }
    const peerId = typeof targetAddr === "string" ? targetAddr : targetAddr.peerId;
    const localNodeId = this.peerMesh.getNodeId();
    const targetPeer = this.peerMesh.getPeer(peerId);
    if (!targetPeer) {
      throw createHttpError(404, `Trusted peer "${peerId}" is not registered.`, {
        code: "PeerNotFound",
        fix: `Register peer via \`agentnet peer add --id ${peerId} --url <url> --pubkey <key>\`.`,
      });
    }

    if (!(envelope.hop_count < envelope.max_hops)) {
      await this._tripMaxHops({ ...envelope, hop_count: envelope.hop_count + 1 });
    }

    const qualifiedFrom = envelope.from.includes("@")
      ? envelope.from
      : `${envelope.from}@${localNodeId}`;

    if (envelope.blobs.length > 0 && this.blobStore) {
      const peerRecipient = `peer:${peerId}`;
      for (const blobRef of envelope.blobs) {
        await this.blobStore.grantBlobAccess(blobRef.sha256, [peerRecipient], principal);
      }
    }

    const forwardTo = preserveOriginalTo
      ? envelope.to
      : typeof targetAddr === "string"
        ? envelope.to
        : targetAddr.agentId;

    const forwardedEnvelope = {
      ...envelope,
      exchange_mode: exchangeMode,
      from: qualifiedFrom,
      to: forwardTo,
      hop_count: envelope.hop_count + 1,
      origin_peer: envelope.origin_peer || localNodeId,
      blobs: envelope.blobs.map((b) => ({
        ...b,
        origin_peer: b.origin_peer || localNodeId,
      })),
    };

    const resolvedTargetDisplay = `${forwardTo}@${peerId}`;
    const startMs = Date.now();
    const traceBase = {
      msg_id: envelope.msg_id,
      parent_msg_id: envelope.parent_msg_id || envelope.reply_to || null,
      trace_id: envelope.trace_id || generateTraceId(),
      from: qualifiedFrom,
      to: envelope.to,
      resolved_to: resolvedTargetDisplay,
      exchange_mode: exchangeMode,
      kind: envelope.kind,
      hop_count: forwardedEnvelope.hop_count,
      lane: envelope.lane || "control",
      delivery: envelope.delivery || "at_least_once",
      blob_bytes: this._totalBlobBytes(envelope),
      text_preview: envelope.ephemeral_session ? "[published invoke]" : envelope.text,
      peer_id: peerId,
      created_at: envelope.created_at,
    };

    const qs = waitReply
      ? `?wait_reply=true&timeout_ms=${encodeURIComponent(String(timeoutMs))}`
      : "";
    const pathWithQuery = `/api/router/peer/forward${qs}`;

    let res;
    try {
      res = await this.peerMesh.signedFetchJson(peerId, {
        method: "POST",
        pathWithQuery,
        body: { envelope: forwardedEnvelope },
        timeoutMs: waitReply ? Math.max(5_000, Number(timeoutMs) || 60_000) + 10_000 : 30_000,
        signal,
      });
    } catch (err) {
      await this.store.recordTraceHop({
        ...traceBase,
        status: "failed",
        error_code: err?.code || "PeerForwardFailed",
        error: err instanceof Error ? err.message : String(err),
        latency_ms: Date.now() - startMs,
      });
      throw err;
    }

    if (res.status < 200 || res.status >= 300 || res.data?.ok === false) {
      const errMsg = res.data?.error || `Peer forward to "${peerId}" failed (${res.status}).`;
      const errCode = res.data?.code || "PeerForwardFailed";
      await this.store.recordTraceHop({
        ...traceBase,
        status: "failed",
        error_code: errCode,
        error: errMsg,
        latency_ms: Date.now() - startMs,
      });
      throw createHttpError(res.status || 502, errMsg, {
        code: errCode,
        details: res.data?.details,
      });
    }

    this._rememberMsgId(envelope.msg_id, { from: envelope.from, to: envelope.to, ts: Date.now() });
    this.stats.peer_forwarded += 1;

    const receipt = res.data.receipt || res.data;
    const finalStatus = waitReply && res.data?.reply
      ? res.data.reply.kind === "task.error" ? "failed" : "replied"
      : "delivered";
    await this.store.recordTraceHop({
      ...traceBase,
      status: finalStatus,
      resolved_to: res.data?.resolved_to || receipt?.resolved_to || resolvedTargetDisplay,
      ...(res.data?.reply?.kind === "task.error"
        ? { error_code: "TaskError", error: res.data.reply.text || "remote task error" }
        : {}),
      latency_ms: Date.now() - startMs,
    });

    await this.store.appendAudit({
      event: "message.peer_forwarded",
      msg_id: envelope.msg_id,
      trace_id: envelope.trace_id || null,
      reply_to: envelope.reply_to,
      exchange_mode: exchangeMode,
      from: forwardedEnvelope.from,
      to: envelope.to,
      peer_id: peerId,
      hop_count: forwardedEnvelope.hop_count,
      blob_count: forwardedEnvelope.blobs.length,
    });
    this.broadcast({
      type: "agent.message.peer_forwarded",
      msg_id: envelope.msg_id,
      trace_id: envelope.trace_id || null,
      parent_msg_id: envelope.parent_msg_id || null,
      exchange_mode: exchangeMode,
      from: forwardedEnvelope.from,
      to: envelope.to,
      peer_id: peerId,
      hop_count: forwardedEnvelope.hop_count,
      timestamp: new Date().toISOString(),
    });

    if (waitReply && res.data?.reply) {
      if (Array.isArray(res.data.reply.blobs) && res.data.reply.blobs.length > 0) {
        await this._pullBlobsFromPeer(res.data.reply.blobs, {
          defaultPeerId: peerId,
          targetRecipient: envelope.from,
        });
      }
      return {
        ok: true,
        forwarded: true,
        remote: true,
        peer_id: peerId,
        msg_id: envelope.msg_id,
        trace_id: envelope.trace_id,
        exchange_mode: exchangeMode,
        status: receipt?.status || "peer_replied",
        receipt,
        reply: res.data.reply,
      };
    }

    return {
      ok: true,
      forwarded: true,
      remote: true,
      peer_id: peerId,
      msg_id: envelope.msg_id,
      trace_id: envelope.trace_id,
      exchange_mode: exchangeMode,
      status: receipt?.status || "peer_forwarded",
      receipt,
      ...(res.data?.fanout_count !== undefined
        ? { fanout_count: res.data.fanout_count, deliveries: res.data.deliveries }
        : {}),
    };
  }

  async _selectCapabilityCandidate(capability) {
    const capKey = String(capability || "").trim().toLowerCase();
    if (!capKey) return null;
    const agents = await this.store.listRegisteredAgents();
    const candidates = [];
    for (const a of agents) {
      if (!a || a.revoked_at) continue;
      const caps = Array.isArray(a.capabilities) ? a.capabilities : [];
      if (!caps.some((c) => String(c || "").trim().toLowerCase() === capKey)) continue;

      let info = null;
      if (this.getAgentRoutingInfo) {
        info = await this.getAgentRoutingInfo(a.agent_id).catch(() => null);
      }
      if (!info) {
        const connected = this.hasConnectedStream(a.agent_id, { runnerOnly: true });
        const pendingCount = await this.store.countPendingInbox(a.agent_id);
        info = {
          agent_id: a.agent_id,
          state: connected ? "idle_warm" : "dormant",
          mode: "on_demand",
          pending_count: pendingCount,
        };
      }

      let tier = 2;
      if (info.state === "idle_warm") tier = 0;
      else if (info.mode === "daemon" || info.state === "busy" || info.state === "starting") tier = 1;
      else if (info.state === "dormant") tier = 2;
      else tier = 3;

      candidates.push({
        agent_id: a.agent_id,
        tier,
        pending_count: Number(info.pending_count || 0),
      });
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      if (a.pending_count !== b.pending_count) return a.pending_count - b.pending_count;
      return a.agent_id.localeCompare(b.agent_id);
    });
    return candidates[0].agent_id;
  }

  async _matchTopicSubscribers(topicName) {
    const cleanTopic = String(topicName || "").trim();
    if (!cleanTopic) return [];
    const agents = await this.store.listRegisteredAgents();
    const matched = [];
    for (const a of agents) {
      if (!a || a.revoked_at) continue;
      const patterns = [
        ...(Array.isArray(a.topics) ? a.topics : []),
        ...(Array.isArray(a.capabilities) ? a.capabilities : []),
      ];
      if (patterns.some((pat) => matchesTopicPattern(pat, cleanTopic))) {
        matched.push(a.agent_id);
      }
    }
    matched.sort();
    return matched;
  }

  async _deliverLocalDurable(
    envelope,
    {
      targetAgent,
      originalTo,
      exchangeMode,
      principal,
      rawMaxAttempts,
      waitReply = false,
      timeoutMs = 60_000,
      signal = null,
      originPeerId = null,
      auditEvent = "message.queued",
      broadcastType = "agent.message.queued",
    } = {},
  ) {
    const resolvedEnv = {
      ...envelope,
      to: targetAgent,
      exchange_mode: exchangeMode,
    };

    if (targetAgent !== "owner" && rawMaxAttempts === undefined) {
      const targetManifest = await readJsonIfExists(this.store.getAgentManifestPath(targetAgent));
      const configuredMaxAttempts = Number(targetManifest?.lifecycle?.max_attempts);
      if (Number.isInteger(configuredMaxAttempts) && configuredMaxAttempts >= 1) {
        resolvedEnv.max_attempts = Math.min(20, configuredMaxAttempts);
      }
    }

    if (resolvedEnv.blobs.length > 0 && this.blobStore) {
      for (const blobRef of resolvedEnv.blobs) {
        await this.blobStore.grantBlobAccess(blobRef.sha256, [targetAgent], principal);
      }
    }

    let waiterPromise = null;
    if (waitReply) {
      waiterPromise = this.registerReplyWaiter(resolvedEnv.msg_id, timeoutMs, signal);
      waiterPromise.catch(() => {});
    }

    this._rememberMsgId(resolvedEnv.msg_id, { from: resolvedEnv.from, to: targetAgent, ts: Date.now() });
    this.stats.enqueued += 1;

    await this.store.appendInboxEnvelope(targetAgent, resolvedEnv);

    const pushed = this._pushToStreams(targetAgent, "message", resolvedEnv);
    const isErrReply = resolvedEnv.kind === "task.error";
    const hopStatus = isErrReply
      ? "failed"
      : resolvedEnv.kind === "task.reply"
        ? "replied"
        : pushed > 0
          ? "delivered"
          : "queued";

    await this.store.recordTraceHop({
      msg_id: resolvedEnv.msg_id,
      parent_msg_id: resolvedEnv.parent_msg_id || resolvedEnv.reply_to || null,
      trace_id: resolvedEnv.trace_id,
      from: resolvedEnv.from,
      to: originalTo || targetAgent,
      resolved_to: targetAgent,
      exchange_mode: exchangeMode,
      kind: resolvedEnv.kind,
      hop_count: resolvedEnv.hop_count || 0,
      lane: resolvedEnv.lane || "control",
      delivery: resolvedEnv.delivery || "at_least_once",
      status: hopStatus,
      blob_bytes: this._totalBlobBytes(resolvedEnv),
      attempts: resolvedEnv.attempts || 0,
      ...(isErrReply ? { error_code: "TaskError", error: resolvedEnv.text } : {}),
      text_preview: resolvedEnv.ephemeral_session ? "[published invoke]" : resolvedEnv.text,
      peer_id: originPeerId,
      created_at: resolvedEnv.created_at,
    });

    await this._updateParentHopOnReply(resolvedEnv, isErrReply);

    await this.store.appendAudit({
      event: auditEvent,
      msg_id: resolvedEnv.msg_id,
      trace_id: resolvedEnv.trace_id,
      reply_to: resolvedEnv.reply_to,
      exchange_mode: exchangeMode,
      from: resolvedEnv.from,
      to: targetAgent,
      ...(originalTo && originalTo !== targetAgent ? { exchange_target: originalTo } : {}),
      ...(originPeerId ? { peer_id: originPeerId } : {}),
      kind: resolvedEnv.kind,
      hop_count: resolvedEnv.hop_count,
      ttl_ms: resolvedEnv.ttl_ms,
      blob_count: resolvedEnv.blobs.length,
    });
    this.broadcast({
      type: broadcastType,
      msg_id: resolvedEnv.msg_id,
      trace_id: resolvedEnv.trace_id,
      parent_msg_id: resolvedEnv.parent_msg_id,
      reply_to: resolvedEnv.reply_to,
      exchange_mode: exchangeMode,
      from: resolvedEnv.from,
      to: targetAgent,
      resolved_to: targetAgent,
      ...(originalTo && originalTo !== targetAgent ? { exchange_target: originalTo } : {}),
      ...(originPeerId ? { peer_id: originPeerId } : {}),
      kind: resolvedEnv.kind,
      hop_count: resolvedEnv.hop_count,
      timestamp: new Date().toISOString(),
    });

    let woke = false;
    if (
      pushed === 0 &&
      targetAgent !== "owner" &&
      this.onInboxReady &&
      !this.isWakePaused(targetAgent)
    ) {
      woke = true;
      Promise.resolve(this.onInboxReady(targetAgent, resolvedEnv)).catch(() => {});
    }

    const baseResult = {
      ok: true,
      msg_id: resolvedEnv.msg_id,
      trace_id: resolvedEnv.trace_id,
      exchange_mode: exchangeMode,
      resolved_to: targetAgent,
      delivered: pushed > 0,
      wake_triggered: woke,
      status: pushed > 0 ? "delivered_live" : woke ? "queued_waking" : "queued_offline",
      envelope: resolvedEnv,
    };

    if (waitReply && waiterPromise) {
      const reply = await waiterPromise;
      return {
        ...baseResult,
        reply,
      };
    }

    return baseResult;
  }

  async postMessage(rawBody, principal, { rawByteLength = null, waitReply = false, timeoutMs = 60_000, signal = null } = {}) {
    const envelope = this.normalizeAndValidateEnvelope(rawBody, principal, rawByteLength);

    if (envelope.hop_count > envelope.max_hops) {
      await this._tripMaxHops(envelope);
    }

    if (this.seenMsgIds.has(envelope.msg_id)) {
      this.stats.deduplicated += 1;
      return {
        ok: true,
        duplicate: true,
        msg_id: envelope.msg_id,
        trace_id: envelope.trace_id,
        status: "deduplicated",
        envelope,
      };
    }

    if (envelope.delivery !== "ephemeral" && envelope.reply_to && this.replyWaiters.has(envelope.reply_to)) {
      if (envelope.blobs.length > 0 && this.blobStore) {
        for (const blobRef of envelope.blobs) {
          await this.blobStore.checkBlobAccess(blobRef.sha256, principal);
        }
      }
      this._rememberMsgId(envelope.msg_id, { from: envelope.from, to: envelope.to, ts: Date.now() });
      this.stats.enqueued += 1;
      this._resolveWaiters(envelope.reply_to, envelope);
      await this._recordReplyTrace(envelope);
      await this.store.appendAudit({
        event: "message.reply.delivered",
        msg_id: envelope.msg_id,
        trace_id: envelope.trace_id,
        reply_to: envelope.reply_to,
        from: envelope.from,
        to: envelope.to,
        kind: envelope.kind,
        hop_count: envelope.hop_count,
      });
      this.broadcast({
        type: "agent.message.reply",
        msg_id: envelope.msg_id,
        trace_id: envelope.trace_id,
        parent_msg_id: envelope.parent_msg_id,
        reply_to: envelope.reply_to,
        exchange_mode: envelope.exchange_mode,
        from: envelope.from,
        to: envelope.to,
        kind: envelope.kind,
        timestamp: new Date().toISOString(),
      });
      if (envelope.to === "owner") {
        this._pushToStreams("owner", "message", envelope);
      }
      return {
        ok: true,
        msg_id: envelope.msg_id,
        trace_id: envelope.trace_id,
        delivered: true,
        consumed_by_waiter: true,
        status: "reply_delivered",
        envelope,
      };
    }

    const target = parseExchangeTarget(envelope.to);
    const localNodeId = this.peerMesh?.getNodeId() || "";
    const upstreamPeerId = this.peerMesh?.getUpstreamPeerId() || null;

    if (target?.mode === "capability") {
      if (envelope.delivery === "ephemeral") {
        throw createHttpError(400, "Capability Exchange routes require durable delivery.", {
          code: "InvalidDeliveryMode",
        });
      }
      const bestAgent = await this._selectCapabilityCandidate(target.capability);
      if (bestAgent) {
        const result = await this._deliverLocalDurable(
          { ...envelope, exchange_target: target.raw },
          {
            targetAgent: bestAgent,
            originalTo: target.raw,
            exchangeMode: "capability",
            principal,
            rawMaxAttempts: rawBody.max_attempts,
            waitReply,
            timeoutMs,
            signal,
          },
        );
        return {
          ...result,
          capability: target.capability,
        };
      }
      if (upstreamPeerId) {
        return await this._forwardToPeer(envelope, upstreamPeerId, principal, {
          waitReply,
          timeoutMs,
          signal,
          preserveOriginalTo: true,
          exchangeMode: "capability",
        });
      }
      throw createHttpError(404, `No Super Agent with capability "${target.capability}" is registered.`, {
        code: "CapabilityNotFound",
        fix: `Create an agent with \`--caps ${target.capability}\` or configure an upstream team router via \`agentnet upstream set\`.`,
      });
    }

    if (target?.mode === "topic") {
      if (envelope.delivery === "ephemeral") {
        throw createHttpError(400, "Topic Exchange routes require durable delivery.", {
          code: "InvalidDeliveryMode",
        });
      }
      const subscribers = await this._matchTopicSubscribers(target.topic);
      if (subscribers.length === 0) {
        if (upstreamPeerId) {
          return await this._forwardToPeer(envelope, upstreamPeerId, principal, {
            waitReply: false,
            timeoutMs,
            signal,
            preserveOriginalTo: true,
            exchangeMode: "topic",
          });
        }
        throw createHttpError(404, `No subscribers matched topic "${target.topic}".`, {
          code: "NoTopicSubscribers",
          fix: `Create an agent with \`--topics "${target.topic}"\` or configure an upstream team router.`,
        });
      }

      this._rememberMsgId(envelope.msg_id, { from: envelope.from, to: target.raw, ts: Date.now() });
      const deliveries = [];
      for (const subId of subscribers) {
        const childMsgId = subscribers.length === 1 ? envelope.msg_id : generateMsgId();
        const childEnv = {
          ...envelope,
          msg_id: childMsgId,
          to: subId,
          exchange_mode: "topic",
          exchange_target: target.raw,
        };
        const res = await this._deliverLocalDurable(childEnv, {
          targetAgent: subId,
          originalTo: target.raw,
          exchangeMode: "topic",
          principal,
          rawMaxAttempts: rawBody.max_attempts,
          waitReply: false,
        });
        deliveries.push({
          msg_id: res.msg_id,
          to: subId,
          status: res.status,
          delivered: res.delivered,
          wake_triggered: res.wake_triggered,
          trace_id: res.trace_id,
        });
      }

      if (rawBody.forward_to_upstream === true && upstreamPeerId) {
        await this._forwardToPeer(envelope, upstreamPeerId, principal, {
          waitReply: false,
          timeoutMs,
          signal,
          preserveOriginalTo: true,
          exchangeMode: "topic",
        }).catch(() => {});
      }

      return {
        ok: true,
        msg_id: envelope.msg_id,
        trace_id: envelope.trace_id,
        exchange_mode: "topic",
        topic: target.topic,
        fanout_count: deliveries.length,
        deliveries,
      };
    }

    if (target?.peerId) {
      if (localNodeId && target.peerId === localNodeId) {
        envelope.to = target.agentId;
      } else if (this.peerMesh?.getPeer(target.peerId)) {
        return await this._forwardToPeer(envelope, target, principal, {
          waitReply,
          timeoutMs,
          signal,
          preserveOriginalTo: false,
          exchangeMode: "direct",
        });
      } else if (upstreamPeerId) {
        return await this._forwardToPeer(envelope, upstreamPeerId, principal, {
          waitReply,
          timeoutMs,
          signal,
          preserveOriginalTo: true,
          exchangeMode: "upstream",
        });
      } else {
        throw createHttpError(404, `Trusted peer "${target.peerId}" is not registered.`, {
          code: "PeerNotFound",
          fix: `Register peer via \`agentnet peer add --id ${target.peerId} --url <url> --pubkey <key>\` or configure \`agentnet upstream set\`.`,
        });
      }
    }

    if (envelope.to !== "owner") {
      const targetRec = await this.store.getRegisteredAgent(envelope.to);
      if (!targetRec) {
        if (upstreamPeerId) {
          return await this._forwardToPeer(envelope, upstreamPeerId, principal, {
            waitReply,
            timeoutMs,
            signal,
            preserveOriginalTo: true,
            exchangeMode: "upstream",
          });
        }
        throw createHttpError(404, `Recipient agent "${envelope.to}" is not registered.`, {
          code: "AgentNotFound",
          fix: `Create the agent first via \`agentnet create ${envelope.to}\` or list agents via \`agentnet ps\`.`,
        });
      }
    }

    if (envelope.delivery === "ephemeral") {
      if (envelope.blobs.length > 0 && this.blobStore) {
        for (const blobRef of envelope.blobs) {
          await this.blobStore.grantBlobAccess(blobRef.sha256, [envelope.to], principal);
        }
      }
      this._rememberMsgId(envelope.msg_id, { from: envelope.from, to: envelope.to, ts: Date.now() });
      const key = `${envelope.to}:${envelope.kind}`;
      this.latestEphemeral.set(key, envelope);

      if (envelope.kind.startsWith("telemetry.") || envelope.kind.startsWith("agent.")) {
        this.broadcast({
          type: envelope.kind,
          agent_id: envelope.from,
          to: envelope.to,
          msg_id: envelope.msg_id,
          trace_id: envelope.trace_id,
          text: envelope.text,
          payload: envelope.payload,
          timestamp: envelope.created_at,
        });
      }

      const pushedCount = this._pushToStreams(envelope.to, "message", envelope);
      if (pushedCount > 0 || envelope.to === "owner") {
        this.stats.ephemeral_delivered += 1;
        return {
          ok: true,
          msg_id: envelope.msg_id,
          trace_id: envelope.trace_id,
          delivered: pushedCount > 0 || envelope.to === "owner",
          status: pushedCount > 0 || envelope.to === "owner" ? "delivered_ephemeral" : "recipient_offline_ephemeral",
          envelope,
        };
      }

      this.stats.ephemeral_dropped_offline += 1;
      return {
        ok: true,
        msg_id: envelope.msg_id,
        trace_id: envelope.trace_id,
        delivered: false,
        status: "recipient_offline_ephemeral",
        envelope,
      };
    }

    return await this._deliverLocalDurable(envelope, {
      targetAgent: envelope.to,
      originalTo: envelope.to,
      exchangeMode: envelope.exchange_mode,
      principal,
      rawMaxAttempts: rawBody.max_attempts,
      waitReply,
      timeoutMs,
      signal,
    });
  }

  _normalizePeerEnvelope(rawEnvelope, peerPrincipal) {
    if (!rawEnvelope || typeof rawEnvelope !== "object" || Array.isArray(rawEnvelope)) {
      throw createHttpError(400, "Peer forward payload must include an envelope object.", {
        code: "InvalidEnvelope",
      });
    }

    const toRaw = String(rawEnvelope.to || "").trim();
    const targetAddr = parseExchangeTarget(toRaw);
    const localNodeId = this.peerMesh?.getNodeId() || "";
    if (!targetAddr) {
      throw createHttpError(400, `Invalid peer target "${toRaw}" for node "${localNodeId}".`, {
        code: "InvalidRecipient",
      });
    }
    const normalizedTo =
      targetAddr.mode === "direct" && targetAddr.peerId === localNodeId
        ? targetAddr.agentId
        : targetAddr.raw;

    const rawFrom = String(rawEnvelope.from || "").trim();
    if (!rawFrom) {
      throw createHttpError(400, "Peer envelope missing sender 'from'.", { code: "InvalidEnvelope" });
    }
    const qualifiedFrom = rawFrom.includes("@") ? rawFrom : `${rawFrom}@${peerPrincipal.peerId}`;

    const hopCount = rawEnvelope.hop_count !== undefined ? Number(rawEnvelope.hop_count) : 1;
    if (!Number.isInteger(hopCount) || hopCount < 0) {
      throw createHttpError(400, `Invalid hop_count: ${rawEnvelope.hop_count}`, {
        code: "InvalidHopCount",
      });
    }
    const maxHops =
      rawEnvelope.max_hops !== undefined && Number.isInteger(Number(rawEnvelope.max_hops))
        ? Math.max(1, Math.min(DEFAULT_MAX_HOPS, Number(rawEnvelope.max_hops)))
        : DEFAULT_MAX_HOPS;

    const msgId = String(rawEnvelope.msg_id || "").trim() || generateMsgId();
    const replyTo = rawEnvelope.reply_to ? String(rawEnvelope.reply_to).trim() : null;
    const parentMsgId = rawEnvelope.parent_msg_id
      ? String(rawEnvelope.parent_msg_id).trim()
      : replyTo || null;
    const traceId = String(rawEnvelope.trace_id || "").trim() || generateTraceId();
    const rawExMode = rawEnvelope.exchange_mode ? String(rawEnvelope.exchange_mode).trim() : "";
    const exchangeMode = ALLOWED_EXCHANGE_MODES.has(rawExMode) ? rawExMode : targetAddr.mode;

    const delivery = rawEnvelope.delivery === "ephemeral" ? "ephemeral" : "at_least_once";
    const lane = rawEnvelope.lane === "control" || !rawEnvelope.lane ? "control" : String(rawEnvelope.lane);
    const kind = String(rawEnvelope.kind || "task.request").trim() || "task.request";

    const maxAttempts =
      rawEnvelope.max_attempts !== undefined && Number.isInteger(Number(rawEnvelope.max_attempts))
        ? Math.max(1, Math.min(20, Number(rawEnvelope.max_attempts)))
        : DEFAULT_MAX_ATTEMPTS;

    const ttlMs =
      rawEnvelope.ttl_ms !== undefined && Number.isFinite(Number(rawEnvelope.ttl_ms))
        ? Math.max(1, Number(rawEnvelope.ttl_ms))
        : DEFAULT_TTL_MS;

    return {
      v: 1,
      msg_id: msgId,
      trace_id: traceId,
      parent_msg_id: parentMsgId,
      exchange_mode: exchangeMode,
      from: qualifiedFrom,
      to: normalizedTo,
      kind,
      lane,
      delivery,
      reply_to: replyTo,
      correlation_id: rawEnvelope.correlation_id ? String(rawEnvelope.correlation_id).trim() : null,
      hop_count: hopCount,
      max_hops: maxHops,
      attempts: 0,
      max_attempts: maxAttempts,
      ttl_ms: ttlMs,
      created_at: rawEnvelope.created_at ? String(rawEnvelope.created_at) : new Date().toISOString(),
      subject: rawEnvelope.subject !== undefined ? String(rawEnvelope.subject) : "",
      text: rawEnvelope.text !== undefined ? String(rawEnvelope.text) : "",
      payload: rawEnvelope.payload && typeof rawEnvelope.payload === "object" ? rawEnvelope.payload : {},
      blobs: this._normalizeBlobDescriptors(rawEnvelope.blobs),
      origin_peer:
        rawEnvelope.origin_peer && isValidPeerId(String(rawEnvelope.origin_peer).trim())
          ? String(rawEnvelope.origin_peer).trim()
          : peerPrincipal.peerId,
    };
  }

  async _relayPeerForwardEnvelope(
    envelope,
    targetPeerId,
    peerPrincipal,
    { preserveOriginalTo = false, exchangeMode = "upstream", waitReply = false, timeoutMs = 60_000, signal = null } = {},
  ) {
    const localAdmin = { isAdmin: true, agentId: "owner" };
    if (envelope.blobs.length > 0) {
      await this._pullBlobsFromPeer(envelope.blobs, {
        defaultPeerId: peerPrincipal.peerId,
        targetRecipient: `peer:${targetPeerId}`,
      });
    }
    const targetAddr = preserveOriginalTo
      ? targetPeerId
      : { peerId: targetPeerId, agentId: parseExchangeTarget(envelope.to)?.agentId || envelope.to };
    const fwdRes = await this._forwardToPeer(envelope, targetAddr, localAdmin, {
      waitReply,
      timeoutMs,
      signal,
      preserveOriginalTo,
      exchangeMode,
    });
    return {
      ...fwdRes,
      peer_id: this.peerMesh.getNodeId(),
      via_peer_id: targetPeerId,
      receipt: fwdRes.receipt || { ok: true, msg_id: envelope.msg_id, status: fwdRes.status },
    };
  }

  async receivePeerForward(
    rawEnvelope,
    peerPrincipal,
    { waitReply = false, timeoutMs = 60_000, signal = null } = {},
  ) {
    if (!this.peerMesh) {
      throw createHttpError(501, "PeerMesh is not enabled on this daemon.", { code: "PeerMeshDisabled" });
    }
    const envelope = this._normalizePeerEnvelope(rawEnvelope, peerPrincipal);

    if (envelope.hop_count > envelope.max_hops) {
      await this._tripMaxHops(envelope);
    }

    if (this.seenMsgIds.has(envelope.msg_id)) {
      this.stats.deduplicated += 1;
      return {
        ok: true,
        forwarded: true,
        remote: true,
        duplicate: true,
        peer_id: this.peerMesh.getNodeId(),
        msg_id: envelope.msg_id,
        trace_id: envelope.trace_id,
        receipt: { ok: true, duplicate: true, msg_id: envelope.msg_id, status: "deduplicated" },
      };
    }

    const target = parseExchangeTarget(envelope.to);
    const localNodeId = this.peerMesh.getNodeId();
    const upstreamPeerId = this.peerMesh.getUpstreamPeerId();

    if (target?.mode === "capability") {
      const bestAgent = await this._selectCapabilityCandidate(target.capability);
      if (bestAgent) {
        if (!this.peerMesh.isAgentAllowedForPeer(peerPrincipal.peer, bestAgent)) {
          throw createHttpError(
            403,
            `PeerAgentForbidden: peer "${peerPrincipal.peerId}" is not allowed to message agent "${bestAgent}".`,
            { code: "PeerAgentForbidden" },
          );
        }
        envelope.to = bestAgent;
        envelope.exchange_mode = "capability";
        envelope.exchange_target = target.raw;
      } else if (upstreamPeerId && upstreamPeerId !== peerPrincipal.peerId) {
        return await this._relayPeerForwardEnvelope(envelope, upstreamPeerId, peerPrincipal, {
          preserveOriginalTo: true,
          exchangeMode: "capability",
          waitReply,
          timeoutMs,
          signal,
        });
      } else {
        throw createHttpError(404, `No Super Agent with capability "${target.capability}" on node "${localNodeId}".`, {
          code: "CapabilityNotFound",
        });
      }
    } else if (target?.mode === "topic") {
      const subscribers = (await this._matchTopicSubscribers(target.topic)).filter((subId) =>
        this.peerMesh.isAgentAllowedForPeer(peerPrincipal.peer, subId),
      );
      if (subscribers.length === 0) {
        if (upstreamPeerId && upstreamPeerId !== peerPrincipal.peerId) {
          return await this._relayPeerForwardEnvelope(envelope, upstreamPeerId, peerPrincipal, {
            preserveOriginalTo: true,
            exchangeMode: "topic",
            waitReply: false,
            timeoutMs,
            signal,
          });
        }
        throw createHttpError(404, `No subscribers matched topic "${target.topic}" on node "${localNodeId}".`, {
          code: "NoTopicSubscribers",
        });
      }
      if (envelope.blobs.length > 0) {
        await this._pullBlobsFromPeer(envelope.blobs, {
          defaultPeerId: peerPrincipal.peerId,
          targetRecipient: subscribers[0],
        });
      }
      this._rememberMsgId(envelope.msg_id, { from: envelope.from, to: target.raw, ts: Date.now() });
      this.stats.peer_received += 1;
      const localAdmin = { isAdmin: true, agentId: "owner" };
      const deliveries = [];
      for (const subId of subscribers) {
        const childMsgId = subscribers.length === 1 ? envelope.msg_id : generateMsgId();
        const res = await this._deliverLocalDurable(
          {
            ...envelope,
            msg_id: childMsgId,
            to: subId,
            exchange_mode: "topic",
            exchange_target: target.raw,
          },
          {
            targetAgent: subId,
            originalTo: target.raw,
            exchangeMode: "topic",
            principal: localAdmin,
            rawMaxAttempts: rawEnvelope.max_attempts,
            originPeerId: peerPrincipal.peerId,
            auditEvent: "message.peer_received",
            broadcastType: "agent.message.peer_received",
          },
        );
        deliveries.push({ msg_id: res.msg_id, to: subId, status: res.status });
      }
      return {
        ok: true,
        forwarded: true,
        remote: true,
        peer_id: localNodeId,
        exchange_mode: "topic",
        topic: target.topic,
        fanout_count: deliveries.length,
        deliveries,
        receipt: { ok: true, msg_id: envelope.msg_id, status: "topic_fanned_out", fanout_count: deliveries.length },
      };
    } else if (target?.peerId && target.peerId !== localNodeId) {
      if (this.peerMesh.getPeer(target.peerId) && target.peerId !== peerPrincipal.peerId) {
        return await this._relayPeerForwardEnvelope(envelope, target.peerId, peerPrincipal, {
          preserveOriginalTo: false,
          exchangeMode: envelope.exchange_mode || "upstream",
          waitReply,
          timeoutMs,
          signal,
        });
      }
      if (upstreamPeerId && upstreamPeerId !== peerPrincipal.peerId) {
        return await this._relayPeerForwardEnvelope(envelope, upstreamPeerId, peerPrincipal, {
          preserveOriginalTo: true,
          exchangeMode: "upstream",
          waitReply,
          timeoutMs,
          signal,
        });
      }
      throw createHttpError(404, `Trusted peer "${target.peerId}" is not registered on node "${localNodeId}".`, {
        code: "PeerNotFound",
      });
    }

    if (!this.peerMesh.isAgentAllowedForPeer(peerPrincipal.peer, envelope.to)) {
      throw createHttpError(
        403,
        `PeerAgentForbidden: peer "${peerPrincipal.peerId}" is not allowed to message agent "${envelope.to}".`,
        { code: "PeerAgentForbidden" },
      );
    }

    if (envelope.to !== "owner") {
      const targetRec = await this.store.getRegisteredAgent(envelope.to);
      if (!targetRec) {
        if (upstreamPeerId && upstreamPeerId !== peerPrincipal.peerId) {
          return await this._relayPeerForwardEnvelope(envelope, upstreamPeerId, peerPrincipal, {
            preserveOriginalTo: true,
            exchangeMode: "upstream",
            waitReply,
            timeoutMs,
            signal,
          });
        }
        throw createHttpError(404, `Recipient agent "${envelope.to}" is not registered on node "${localNodeId}".`, {
          code: "AgentNotFound",
        });
      }
      if (rawEnvelope.max_attempts === undefined) {
        const targetManifest = await readJsonIfExists(this.store.getAgentManifestPath(envelope.to));
        const configuredMaxAttempts = Number(targetManifest?.lifecycle?.max_attempts);
        if (Number.isInteger(configuredMaxAttempts) && configuredMaxAttempts >= 1) {
          envelope.max_attempts = Math.min(20, configuredMaxAttempts);
        }
      }
    }

    if (envelope.blobs.length > 0) {
      await this._pullBlobsFromPeer(envelope.blobs, {
        defaultPeerId: peerPrincipal.peerId,
        targetRecipient: envelope.to,
      });
    }

    let waiterPromise = null;
    if (waitReply && envelope.delivery !== "ephemeral") {
      waiterPromise = this.registerReplyWaiter(envelope.msg_id, timeoutMs, signal);
      waiterPromise.catch(() => {});
    }

    this._rememberMsgId(envelope.msg_id, { from: envelope.from, to: envelope.to, ts: Date.now() });
    this.stats.peer_received += 1;

    if (envelope.delivery === "ephemeral") {
      const pushed = this._pushToStreams(envelope.to, "message", envelope);
      if (pushed > 0 || envelope.to === "owner") {
        this.stats.ephemeral_delivered += 1;
      } else {
        this.stats.ephemeral_dropped_offline += 1;
      }
      return {
        ok: true,
        forwarded: true,
        remote: true,
        peer_id: localNodeId,
        receipt: {
          ok: true,
          msg_id: envelope.msg_id,
          delivered: pushed > 0 || envelope.to === "owner",
          status: pushed > 0 || envelope.to === "owner" ? "delivered_ephemeral" : "recipient_offline_ephemeral",
        },
      };
    }

    this.stats.enqueued += 1;
    const resolvedWaiter = envelope.reply_to
      ? this._resolveWaiters(envelope.reply_to, envelope)
      : false;
    if (resolvedWaiter) {
      await this._recordReplyTrace(envelope, { peerId: peerPrincipal.peerId });
      await this.store.appendAudit({
        event: "message.reply.delivered",
        msg_id: envelope.msg_id,
        trace_id: envelope.trace_id,
        reply_to: envelope.reply_to,
        from: envelope.from,
        to: envelope.to,
        kind: envelope.kind,
        hop_count: envelope.hop_count,
        peer_id: peerPrincipal.peerId,
      });
      if (envelope.to === "owner") {
        this._pushToStreams("owner", "message", envelope);
      }
      return {
        ok: true,
        forwarded: true,
        remote: true,
        peer_id: localNodeId,
        receipt: {
          ok: true,
          msg_id: envelope.msg_id,
          delivered: true,
          consumed_by_waiter: true,
          status: "reply_delivered",
        },
      };
    }

    await this.store.appendInboxEnvelope(envelope.to, envelope);
    const pushed = this._pushToStreams(envelope.to, "message", envelope);
    const isErrReply = envelope.kind === "task.error";
    await this.store.recordTraceHop({
      msg_id: envelope.msg_id,
      parent_msg_id: envelope.parent_msg_id || envelope.reply_to || null,
      trace_id: envelope.trace_id,
      from: envelope.from,
      to: envelope.exchange_target || envelope.to,
      resolved_to: envelope.to,
      exchange_mode: envelope.exchange_mode || "direct",
      kind: envelope.kind,
      hop_count: envelope.hop_count,
      lane: envelope.lane || "control",
      delivery: envelope.delivery || "at_least_once",
      status: isErrReply ? "failed" : envelope.kind === "task.reply" ? "replied" : pushed > 0 ? "delivered" : "queued",
      blob_bytes: this._totalBlobBytes(envelope),
      ...(isErrReply ? { error_code: "TaskError", error: envelope.text } : {}),
      text_preview: envelope.text,
      peer_id: peerPrincipal.peerId,
      created_at: envelope.created_at,
    });
    await this._updateParentHopOnReply(envelope, isErrReply);

    await this.store.appendAudit({
      event: "message.peer_received",
      msg_id: envelope.msg_id,
      trace_id: envelope.trace_id,
      reply_to: envelope.reply_to,
      exchange_mode: envelope.exchange_mode,
      from: envelope.from,
      to: envelope.to,
      peer_id: peerPrincipal.peerId,
      kind: envelope.kind,
      hop_count: envelope.hop_count,
      blob_count: envelope.blobs.length,
    });
    this.broadcast({
      type: "agent.message.peer_received",
      msg_id: envelope.msg_id,
      trace_id: envelope.trace_id,
      parent_msg_id: envelope.parent_msg_id,
      reply_to: envelope.reply_to,
      exchange_mode: envelope.exchange_mode,
      from: envelope.from,
      to: envelope.to,
      resolved_to: envelope.to,
      peer_id: peerPrincipal.peerId,
      kind: envelope.kind,
      hop_count: envelope.hop_count,
      timestamp: new Date().toISOString(),
    });

    let woke = false;
    if (
      pushed === 0 &&
      envelope.to !== "owner" &&
      this.onInboxReady &&
      !this.isWakePaused(envelope.to)
    ) {
      woke = true;
      Promise.resolve(this.onInboxReady(envelope.to, envelope)).catch(() => {});
    }

    const receipt = {
      ok: true,
      msg_id: envelope.msg_id,
      delivered: pushed > 0,
      wake_triggered: woke,
      status: pushed > 0 ? "delivered_live" : woke ? "queued_waking" : "queued_offline",
      resolved_to: envelope.to,
    };

    if (waitReply && waiterPromise) {
      const rawReply = await waiterPromise;
      const replyFrom = String(rawReply?.from || envelope.to);
      const reply = {
        ...rawReply,
        from: replyFrom.includes("@") ? replyFrom : `${replyFrom}@${localNodeId}`,
        origin_peer: localNodeId,
      };
      if (Array.isArray(reply.blobs) && reply.blobs.length > 0 && this.blobStore) {
        const localAdmin = { isAdmin: true, agentId: "owner" };
        for (const b of reply.blobs) {
          if (b?.sha256) {
            await this.blobStore.grantBlobAccess(b.sha256, [`peer:${peerPrincipal.peerId}`], localAdmin);
          }
        }
      }
      return {
        ok: true,
        forwarded: true,
        remote: true,
        peer_id: localNodeId,
        resolved_to: envelope.to,
        receipt,
        reply,
      };
    }

    return {
      ok: true,
      forwarded: true,
      remote: true,
      peer_id: localNodeId,
      resolved_to: envelope.to,
      receipt,
    };
  }

  async attachStream(agentId, req, res, { role = "runner" } = {}) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    const client = { res, role, connectedAt: Date.now() };
    if (!this.streams.has(agentId)) {
      this.streams.set(agentId, new Set());
    }
    this.streams.get(agentId).add(client);

    res.write(
      `event: connected\ndata: ${JSON.stringify({
        agent_id: agentId,
        role,
        timestamp: new Date().toISOString(),
      })}\n\n`,
    );

    const cleanup = () => {
      const set = this.streams.get(agentId);
      if (set) {
        set.delete(client);
        if (set.size === 0) {
          this.streams.delete(agentId);
        }
      }
    };
    req.on("close", cleanup);
    res.on("close", cleanup);

    const nowMs = Date.now();
    const { pending, expired } = await this.store.getPendingInbox(agentId, nowMs);
    if (expired.length > 0) {
      this.stats.expired_pruned += expired.length;
      for (const exp of expired) {
        await this.store.appendAudit({
          event: "message.expired",
          msg_id: exp.msg_id,
          from: exp.from,
          to: exp.to,
          ttl_ms: exp.ttl_ms,
        });
      }
      await this.store.compactInbox(agentId, nowMs);
    }

    for (const env of pending) {
      if (isEnvelopeExpired(env, Date.now())) continue;
      try {
        res.write(`event: message\ndata: ${JSON.stringify(env)}\n\n`);
      } catch {
        cleanup();
        return;
      }
    }
  }

  async ackMessage(agentId, msgId, principal) {
    this.authGate.enforceAgentScope(principal, agentId);
    await this.store.ackInboxMessage(agentId, msgId, principal.agentId);
    this.stats.acked += 1;
    const existingHop = this.store.getTraceHop(msgId);
    if (existingHop && existingHop.status === "queued") {
      await this.store.recordTraceHop({
        msg_id: msgId,
        trace_id: existingHop.trace_id,
        status: "delivered",
      });
    }
    await this.store.appendAudit({
      event: "message.acked",
      agent_id: agentId,
      msg_id: msgId,
      acked_by: principal.agentId,
    });
    this.broadcast({
      type: "agent.message.acked",
      agent_id: agentId,
      msg_id: msgId,
      timestamp: new Date().toISOString(),
    });
    return { ok: true, agent_id: agentId, msg_id: msgId, acked: true };
  }

  async failMessage(agentId, msgId, { error = "" } = {}, principal) {
    this.authGate.enforceAgentScope(principal, agentId);
    let defaultMaxAttempts = DEFAULT_MAX_ATTEMPTS;
    if (agentId !== "owner") {
      const manifest = await readJsonIfExists(this.store.getAgentManifestPath(agentId));
      const configured = Number(manifest?.lifecycle?.max_attempts);
      if (Number.isInteger(configured) && configured >= 1) {
        defaultMaxAttempts = Math.min(20, configured);
      }
    }

    const res = await this.store.recordInboxFailure(agentId, msgId, {
      error,
      failedBy: principal.agentId,
      defaultMaxAttempts,
    });
    if (!res) {
      throw createHttpError(404, `Pending message "${msgId}" not found in "${agentId}" inbox.`, {
        code: "MessageNotFound",
      });
    }

    if (res.dead_lettered) {
      this.stats.dead_lettered += 1;
      const existingHop = this.store.getTraceHop(msgId);
      await this.store.recordTraceHop({
        msg_id: msgId,
        parent_msg_id:
          res.entry.envelope?.parent_msg_id || res.entry.envelope?.reply_to || existingHop?.parent_msg_id || null,
        trace_id: res.entry.envelope?.trace_id || existingHop?.trace_id || generateTraceId(),
        from: res.entry.envelope?.from || existingHop?.from || "owner",
        to: res.entry.envelope?.exchange_target || res.entry.envelope?.to || agentId,
        resolved_to: agentId,
        exchange_mode: res.entry.envelope?.exchange_mode || existingHop?.exchange_mode || "direct",
        kind: res.entry.envelope?.kind || existingHop?.kind || "task.request",
        hop_count: res.entry.envelope?.hop_count ?? existingHop?.hop_count ?? 0,
        status: "dead_lettered",
        attempts: res.attempts,
        error_code: "DeadLettered",
        error: res.entry.last_error || "delivery failed",
      });
      await this.store.appendAudit({
        event: "message.dead_lettered",
        agent_id: agentId,
        msg_id: msgId,
        trace_id: res.entry.envelope?.trace_id || existingHop?.trace_id || null,
        from: res.entry.envelope?.from || null,
        to: agentId,
        attempts: res.attempts,
        max_attempts: res.max_attempts,
        last_error: res.entry.last_error,
      });
      this.broadcast({
        type: "message.dead_lettered",
        agent_id: agentId,
        msg_id: msgId,
        trace_id: res.entry.envelope?.trace_id || existingHop?.trace_id || null,
        from: res.entry.envelope?.from || null,
        to: agentId,
        attempts: res.attempts,
        max_attempts: res.max_attempts,
        last_error: res.entry.last_error,
        timestamp: res.entry.dead_lettered_at,
      });
      return {
        ok: true,
        agent_id: agentId,
        msg_id: msgId,
        dead_lettered: true,
        attempts: res.attempts,
        max_attempts: res.max_attempts,
        dlq_entry: res.entry,
      };
    }

    const retryHop = this.store.getTraceHop(msgId);
    if (retryHop) {
      await this.store.recordTraceHop({
        msg_id: msgId,
        trace_id: retryHop.trace_id,
        attempts: res.attempts,
        error: String(error || ""),
      });
    }

    await this.store.appendAudit({
      event: "message.delivery_failed",
      agent_id: agentId,
      msg_id: msgId,
      attempt: res.attempts,
      max_attempts: res.max_attempts,
      error: String(error || ""),
    });

    const timer = setTimeout(() => {
      this._retryTimers.delete(timer);
      const pushed = this._pushToStreams(agentId, "message", res.envelope);
      if (pushed === 0 && agentId !== "owner" && this.onInboxReady && !this.isWakePaused(agentId)) {
        Promise.resolve(this.onInboxReady(agentId, res.envelope)).catch(() => {});
      }
    }, 50);
    timer.unref?.();
    this._retryTimers.add(timer);

    return {
      ok: true,
      agent_id: agentId,
      msg_id: msgId,
      dead_lettered: false,
      attempts: res.attempts,
      max_attempts: res.max_attempts,
      retry_scheduled: true,
    };
  }

  async getDlq(agentId, principal) {
    if (agentId) {
      this.authGate.enforceAgentScope(principal, agentId);
    }
    const filterAgent = agentId || (principal?.isAdmin ? null : principal?.agentId);
    const messages = await this.store.getDlqMessages(filterAgent);
    return {
      ok: true,
      agent_id: filterAgent,
      messages,
      count: messages.length,
    };
  }

  async replayDlqMessage(msgId, principal) {
    const found = await this.store.findDlqMessageById(msgId);
    if (!found) {
      throw createHttpError(404, `DLQ message "${msgId}" not found.`, {
        code: "DlqMessageNotFound",
      });
    }
    const { agentId, entry } = found;
    this.authGate.enforceAgentScope(principal, agentId);

    const now = new Date().toISOString();
    const replayedEnvelope = {
      ...entry.envelope,
      attempts: 0,
      created_at: now,
      replayed_at: now,
    };

    this.recentReplies.delete(msgId);
    await this.store.markDlqReplayed(agentId, msgId, { replayedBy: principal.agentId });
    await this.store.appendInboxEnvelope(agentId, replayedEnvelope);

    this.stats.dlq_replayed += 1;
    const pushed = this._pushToStreams(agentId, "message", replayedEnvelope);
    const existingHop = this.store.getTraceHop(msgId);
    await this.store.recordTraceHop({
      msg_id: msgId,
      trace_id: replayedEnvelope.trace_id || existingHop?.trace_id || generateTraceId(),
      status: pushed > 0 ? "delivered" : "queued",
      attempts: 0,
      error_code: null,
      error: null,
      updated_at: now,
    });
    await this.store.appendAudit({
      event: "message.dlq_replayed",
      msg_id: msgId,
      trace_id: replayedEnvelope.trace_id || existingHop?.trace_id || null,
      agent_id: agentId,
      replayed_by: principal.agentId,
      from: replayedEnvelope.from,
      to: replayedEnvelope.to,
    });
    this.broadcast({
      type: "message.dlq_replayed",
      msg_id: msgId,
      trace_id: replayedEnvelope.trace_id || existingHop?.trace_id || null,
      agent_id: agentId,
      from: replayedEnvelope.from,
      to: replayedEnvelope.to,
      timestamp: now,
    });

    let woke = false;
    if (
      pushed === 0 &&
      agentId !== "owner" &&
      this.onInboxReady &&
      !this.isWakePaused(agentId)
    ) {
      woke = true;
      Promise.resolve(this.onInboxReady(agentId, replayedEnvelope)).catch(() => {});
    }

    return {
      ok: true,
      msg_id: msgId,
      agent_id: agentId,
      replayed: true,
      delivered: pushed > 0,
      wake_triggered: woke,
      status: pushed > 0 ? "delivered_live" : woke ? "queued_waking" : "queued_offline",
      envelope: replayedEnvelope,
    };
  }

  async runGc({ dryRun = false, nowMs = Date.now() } = {}) {
    const activeRefs = await this.store.collectActiveBlobRefs(nowMs);
    const blobStats = this.blobStore
      ? await this.blobStore.gc({ activeRefs, nowMs, dryRun })
      : {
          dry_run: Boolean(dryRun),
          deleted_blobs: 0,
          reclaimed_bytes: 0,
          retained_active_blobs: 0,
          retained_unexpired_blobs: 0,
          deleted_temp_files: 0,
          deleted_sha256s: [],
        };
    const inboxStats = await this.store.compactAllInboxes({ nowMs, dryRun });

    if (!dryRun) {
      this.stats.gc_runs += 1;
      await this.store.appendAudit({
        event: "router.gc",
        deleted_blobs: blobStats.deleted_blobs,
        reclaimed_bytes: blobStats.reclaimed_bytes,
        retained_active_blobs: blobStats.retained_active_blobs,
        compacted_inboxes: inboxStats.compacted_inboxes,
        removed_inbox_rows: inboxStats.removed_inbox_rows,
      });
      this.broadcast({
        type: "agent.router.gc",
        ...blobStats,
        compacted_inboxes: inboxStats.compacted_inboxes,
        removed_inbox_rows: inboxStats.removed_inbox_rows,
        timestamp: new Date().toISOString(),
      });
    }

    return {
      ok: true,
      ...blobStats,
      compacted_inboxes: inboxStats.compacted_inboxes,
      removed_inbox_rows: inboxStats.removed_inbox_rows,
      expired_pruned: inboxStats.expired_pruned,
    };
  }

  async getInbox(agentId, principal) {
    this.authGate.enforceAgentScope(principal, agentId);
    const nowMs = Date.now();
    const { pending, expired } = await this.store.getPendingInbox(agentId, nowMs);
    if (expired.length > 0) {
      this.stats.expired_pruned += expired.length;
      await this.store.compactInbox(agentId, nowMs);
    }
    return {
      ok: true,
      agent_id: agentId,
      pending,
      pending_count: pending.length,
      expired_pruned: expired.length,
    };
  }

  async getStatus() {
    const agents = await this.store.listRegisteredAgents();
    const inboxCounts = {};
    for (const a of agents) {
      inboxCounts[a.agent_id] = await this.store.countPendingInbox(a.agent_id);
    }
    const dlqEntries = await this.store.getDlqMessages(null);
    const dlqCounts = {};
    for (const entry of dlqEntries) {
      dlqCounts[entry.agent_id] = (dlqCounts[entry.agent_id] || 0) + 1;
    }
    return {
      ok: true,
      node_id: this.peerMesh?.getNodeId() || null,
      peer_count: this.peerMesh ? this.peerMesh.listPeers().length : 0,
      upstream_peer_id: this.peerMesh?.getUpstreamPeerId() || null,
      max_control_frame_bytes: MAX_CONTROL_FRAME_BYTES,
      default_max_hops: DEFAULT_MAX_HOPS,
      default_max_attempts: DEFAULT_MAX_ATTEMPTS,
      connected_streams: this.getConnectedAgentIds(),
      registered_agents: agents.length,
      inbox_counts: inboxCounts,
      dlq_counts: dlqCounts,
      dlq_total: dlqEntries.length,
      wake_paused: Array.from(this.wakePaused),
      stats: { ...this.stats },
    };
  }

  close() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    for (const timer of this._retryTimers) {
      clearTimeout(timer);
    }
    this._retryTimers.clear();
    for (const set of this.streams.values()) {
      for (const client of set) {
        try {
          client.res.end();
        } catch {
          // ignore
        }
      }
    }
    this.streams.clear();
    for (const waiters of this.replyWaiters.values()) {
      for (const w of waiters) {
        w.reject(createHttpError(503, "Router shutting down.", { code: "RouterClosed" }));
      }
    }
    this.replyWaiters.clear();
  }
}
