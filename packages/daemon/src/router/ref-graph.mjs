import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { INLINE_PREVIEW_MAX_CHARS, buildInlinePreview, createTrigger } from "../../../protocol/src/index.mjs";
import { createHttpError, readJsonIfExists, writeJsonAtomic } from "./router-store.mjs";

const MAX_NODES = 1000;

export class RefGraph {
  constructor({ store, blobStore = null } = {}) {
    this.store = store;
    this.blobStore = blobStore;
    this.graphPath = path.join(store.routerDir, "ref-graph.json");
    this.nodes = new Map();
    this.edges = new Map(); // id -> Set<id>
  }

  async init() {
    const saved = await readJsonIfExists(this.graphPath);
    this.nodes.clear();
    this.edges.clear();
    if (saved && Array.isArray(saved.nodes)) {
      for (const n of saved.nodes) {
        if (n && n.id) {
          this.nodes.set(n.id, n);
          if (!this.edges.has(n.id)) this.edges.set(n.id, new Set());
        }
      }
    }
    if (saved && Array.isArray(saved.links)) {
      for (const [a, b] of saved.links) {
        this._linkMemory(a, b);
      }
    }
  }

  _linkMemory(a, b) {
    if (!a || !b || a === b) return;
    if (!this.edges.has(a)) this.edges.set(a, new Set());
    if (!this.edges.has(b)) this.edges.set(b, new Set());
    this.edges.get(a).add(b);
    this.edges.get(b).add(a);
  }

  _upsertNodeMemory(id, data) {
    if (!id) return;
    const prev = this.nodes.get(id) || {};
    this.nodes.set(id, { ...prev, ...data, id });
    if (!this.edges.has(id)) this.edges.set(id, new Set());
    while (this.nodes.size > MAX_NODES) {
      const oldest = this.nodes.keys().next().value;
      if (!oldest) break;
      this.nodes.delete(oldest);
      const neighbors = this.edges.get(oldest);
      if (neighbors) {
        for (const nb of neighbors) this.edges.get(nb)?.delete(oldest);
      }
      this.edges.delete(oldest);
    }
  }

  async _persist() {
    const linkPairs = [];
    const seen = new Set();
    for (const [a, set] of this.edges.entries()) {
      for (const b of set) {
        const key = a < b ? `${a}|${b}` : `${b}|${a}`;
        if (seen.has(key)) continue;
        seen.add(key);
        linkPairs.push([a, b]);
      }
    }
    await writeJsonAtomic(
      this.graphPath,
      {
        v: 1,
        nodes: Array.from(this.nodes.values()),
        links: linkPairs,
      },
      { mode: 0o600 },
    );
  }

  async _spillTextToCas(text, recipients = []) {
    const raw = String(text ?? "");
    const buf = Buffer.from(raw, "utf8");
    const sha256 = createHash("sha256").update(buf).digest("hex");
    if (this.blobStore) {
      const existing = await this.blobStore.getBlobMeta(sha256).catch(() => null);
      if (!existing) {
        await this.blobStore.putBlobStream(Readable.from([buf]), {
          expectedSha256: sha256,
          filename: `${sha256.slice(0, 12)}.txt`,
          contentType: "text/plain; charset=utf-8",
          contentLength: buf.length,
          uploader: "owner",
          recipients: recipients.length > 0 ? recipients : ["owner"],
        });
      }
    }
    const casRef = `cas://${sha256}`;
    this._upsertNodeMemory(casRef, {
      kind: "cas_blob",
      sha256,
      bytes: buf.length,
      inline_preview: buildInlinePreview(raw, INLINE_PREVIEW_MAX_CHARS),
      created_at: new Date().toISOString(),
    });
    return casRef;
  }

  async ingestTrigger({ triggerInput = {}, text = "", recipients = [] } = {}) {
    const fullText = String(text ?? triggerInput.text ?? "");
    const needsSpill = fullText.length > INLINE_PREVIEW_MAX_CHARS;
    const casRef = triggerInput.cas_blob_ref || (needsSpill ? await this._spillTextToCas(fullText, recipients) : null);
    const spillLocator = triggerInput.spill_locator || null;

    const trigger = createTrigger({
      ...triggerInput,
      text: fullText,
      cas_blob_ref: casRef,
      spill_locator: spillLocator,
    });

    this._upsertNodeMemory(trigger.trigger_id, {
      kind: "trigger",
      ...trigger,
    });

    if (trigger.thread_id) {
      if (!this.nodes.has(trigger.thread_id)) {
        this._upsertNodeMemory(trigger.thread_id, {
          kind: "thread",
          thread_id: trigger.thread_id,
          target_agent_id: trigger.target_address || null,
        });
      }
      this._linkMemory(trigger.trigger_id, trigger.thread_id);
    }
    if (casRef) {
      this._linkMemory(trigger.trigger_id, casRef);
    }
    if (spillLocator) {
      this._upsertNodeMemory(spillLocator, {
        kind: "spill",
        spill_locator: spillLocator,
        inline_preview: buildInlinePreview(fullText, INLINE_PREVIEW_MAX_CHARS),
        created_at: new Date().toISOString(),
      });
      this._linkMemory(trigger.trigger_id, spillLocator);
    }

    await this._persist();
    return trigger;
  }

  async spillOutputAndLink({
    workerId,
    threadId = null,
    agentId = "",
    text = "",
    triggerId = null,
    spillLocator = null,
  } = {}) {
    const raw = String(text ?? "");
    let casRef = null;
    if (raw.length > INLINE_PREVIEW_MAX_CHARS) {
      casRef = await this._spillTextToCas(raw, agentId ? [agentId, "owner"] : ["*"]);
    }
    if (workerId) {
      this._upsertNodeMemory(workerId, {
        kind: "worker",
        worker_id: workerId,
        agent_id: agentId,
        thread_id: threadId,
        inline_preview: buildInlinePreview(raw, INLINE_PREVIEW_MAX_CHARS),
        ...(casRef ? { cas_blob_ref: casRef } : {}),
        ...(spillLocator ? { spill_locator: spillLocator } : {}),
      });
      if (threadId) this._linkMemory(workerId, threadId);
      if (triggerId) this._linkMemory(workerId, triggerId);
      if (casRef) this._linkMemory(workerId, casRef);
      if (spillLocator) this._linkMemory(workerId, spillLocator);
    }
    await this._persist();
    return casRef;
  }

  async linkWorkerReferences(targetWid, refWids = [], { agentId = "", preset = "coder", intent = "" } = {}) {
    if (!targetWid) return;
    this._upsertNodeMemory(targetWid, {
      kind: "worker",
      worker_id: targetWid,
      ...(agentId ? { agent_id: agentId } : {}),
      preset,
      ...(intent ? { inline_preview: buildInlinePreview(intent, INLINE_PREVIEW_MAX_CHARS) } : {}),
    });
    for (const refWid of refWids || []) {
      const cleanRef = String(refWid || "").trim();
      if (!cleanRef || cleanRef === targetWid) continue;
      if (!this.nodes.has(cleanRef)) {
        this._upsertNodeMemory(cleanRef, {
          kind: "worker",
          worker_id: cleanRef,
        });
      }
      this._linkMemory(targetWid, cleanRef);
    }
    await this._persist();
  }

  getAdjacency(nodeId, { maxHops = 2 } = {}) {
    const cleanId = String(nodeId || "").trim();
    if (!cleanId || !this.nodes.has(cleanId)) {
      return { id: cleanId, neighbors: [], edges: [] };
    }
    const hops = Math.max(1, Math.min(3, Number(maxHops) || 2));
    const visited = new Map([[cleanId, 0]]);
    const queue = [cleanId];
    const edges = [];
    const seenEdge = new Set();
    while (queue.length > 0) {
      const curr = queue.shift();
      const depth = visited.get(curr) || 0;
      for (const nb of this.edges.get(curr) || new Set()) {
        if (depth < hops && !visited.has(nb)) {
          visited.set(nb, depth + 1);
          queue.push(nb);
        }
        if (visited.has(nb)) {
          const k = curr < nb ? `${curr}|${nb}` : `${nb}|${curr}`;
          if (!seenEdge.has(k)) {
            seenEdge.add(k);
            edges.push({ from: curr, to: nb });
          }
        }
      }
    }
    const neighbors = [];
    for (const [nid, hopDist] of visited.entries()) {
      if (nid === cleanId) continue;
      const n = this.nodes.get(nid);
      if (n) neighbors.push({ ...n, hop_distance: hopDist });
    }
    return { id: cleanId, neighbors, edges };
  }

  async linkThreadAndWorker({ threadId, workerId, agentId = "", threadTitle = "", triggerId = null } = {}) {
    if (threadId) {
      this._upsertNodeMemory(threadId, {
        kind: "thread",
        thread_id: threadId,
        target_agent_id: agentId || null,
        ...(threadTitle ? { title: threadTitle } : {}),
      });
    }
    if (workerId) {
      this._upsertNodeMemory(workerId, {
        kind: "worker",
        worker_id: workerId,
        agent_id: agentId || null,
        thread_id: threadId || null,
      });
    }
    if (threadId && workerId) this._linkMemory(threadId, workerId);
    if (triggerId && workerId) this._linkMemory(triggerId, workerId);
    if (triggerId && threadId) this._linkMemory(triggerId, threadId);
    await this._persist();
  }

  async recall({ id, hops = 2, expandCas = false } = {}) {
    const rawId = String(id || "").trim();
    if (!rawId) {
      throw createHttpError(400, "Missing id parameter for /api/refgraph/recall.", { code: "InvalidRecallId" });
    }
    const rootId = /^[0-9a-f]{64}$/i.test(rawId) ? `cas://${rawId.toLowerCase()}` : rawId;
    if (!this.nodes.has(rootId)) {
      throw createHttpError(404, `RefGraph object "${rootId}" not found.`, { code: "RefGraphNotFound" });
    }

    const maxHops = Math.max(1, Math.min(4, Number(hops) || 2));
    const visited = new Map([[rootId, 0]]);
    const queue = [rootId];
    const subgraphEdges = [];
    const seenEdge = new Set();

    while (queue.length > 0) {
      const curr = queue.shift();
      const depth = visited.get(curr) || 0;
      const neighbors = this.edges.get(curr) || new Set();
      for (const nb of neighbors) {
        if (depth < maxHops && !visited.has(nb)) {
          visited.set(nb, depth + 1);
          queue.push(nb);
        }
        if (visited.has(nb)) {
          const k = curr < nb ? `${curr}|${nb}` : `${nb}|${curr}`;
          if (!seenEdge.has(k)) {
            seenEdge.add(k);
            subgraphEdges.push({ from: curr, to: nb });
          }
        }
      }
    }

    const nodes = [];
    const hydratedBlobs = {};
    for (const [nid, hopDist] of visited.entries()) {
      const node = this.nodes.get(nid);
      if (!node) continue;
      const entry = {
        ...node,
        hop_distance: hopDist,
        neighbor_ids: Array.from(this.edges.get(nid) || []),
      };
      if (expandCas && this.blobStore && (node.kind === "cas_blob" || nid.startsWith("cas://"))) {
        const sha = node.sha256 || nid.slice("cas://".length);
        try {
          const blobPath = this.blobStore.getBlobPath(sha);
          const buf = await readFile(blobPath);
          const text = buf.toString("utf8");
          hydratedBlobs[nid] = { sha256: sha, bytes: buf.length, text };
          entry.hydrated_text = text;
        } catch {}
      }
      nodes.push(entry);
    }

    return {
      ok: true,
      root_id: rootId,
      hops: maxHops,
      expand_cas: Boolean(expandCas),
      node_count: nodes.length,
      edge_count: subgraphEdges.length,
      nodes,
      edges: subgraphEdges,
      hydrated_blobs: hydratedBlobs,
    };
  }
}
