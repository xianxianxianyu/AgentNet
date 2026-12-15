import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, copyFile, mkdir, readFile, readdir } from "node:fs/promises";
import path from "node:path";

import { DEFAULT_SUPER_AGENT_LEAD_MODEL, DEFAULT_SUPER_AGENT_PARTNER_MODEL } from "../../../protocol/src/index.mjs";
import { ensurePrivateDir, readJsonIfExists, writeFileAtomic, writeJsonAtomic } from "../router/router-store.mjs";

const DEFAULT_EOQ_THRESHOLD_TOKENS = 8192;

function sha256Hex(bufOrStr) {
  return createHash("sha256").update(bufOrStr).digest("hex");
}

function approxTokensFromBytes(byteLen) {
  return Math.max(0, Math.ceil(Number(byteLen || 0) / 4));
}

function normalizeStringList(items) {
  if (!Array.isArray(items)) return [];
  const out = [];
  for (const item of items) {
    const clean = String(item || "").trim();
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

function parseJsonlCards(rawText) {
  const out = [];
  for (const line of String(rawText || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === "object") out.push(obj);
    } catch {}
  }
  return out;
}

function buildInitialEpochMarkdown({ sa_id, displayName = "", purpose = "", capabilities = [], verifyCommands = [] } = {}) {
  const caps = Array.isArray(capabilities) && capabilities.length ? capabilities.join(", ") : "none";
  const cmds = Array.isArray(verifyCommands) && verifyCommands.length ? verifyCommands.map((c) => `- \`${c}\``).join("\n") : "- (defined per Lead delegation gate)";
  return [
    `# Super Agent Background Truth — ${sa_id} (Epoch v1)`,
    "",
    `- **Super Agent**: ${displayName || sa_id} (\`${sa_id}\`)`,
    `- **Purpose**: ${purpose || `Domain Super Agent (${sa_id})`}`,
    `- **Capabilities**: ${caps}`,
    `- **Lead Model**: ${DEFAULT_SUPER_AGENT_LEAD_MODEL.provider}/${DEFAULT_SUPER_AGENT_LEAD_MODEL.model} (reasoningEffort=${DEFAULT_SUPER_AGENT_LEAD_MODEL.reasoningEffort})`,
    `- **Partner Model**: ${DEFAULT_SUPER_AGENT_PARTNER_MODEL.provider}/${DEFAULT_SUPER_AGENT_PARTNER_MODEL.model} (reasoningEffort=${DEFAULT_SUPER_AGENT_PARTNER_MODEL.reasoningEffort})`,
    "",
    "## Architectural Invariants",
    "- Isolated zero-credential Hand workspaces; Brain credentials never enter child shell env.",
    "- Continuous byte-invariant BG prefix within active Epoch: L0 frozen base + strict tail-append YAMATO deltas.",
    "",
    "## Canonical Verification Commands",
    cmds,
    "",
  ].join("\n");
}

function buildRotatedEpochMarkdown({
  sa_id,
  nextEpoch,
  prevBaseMarkdown,
  cards,
  rotatedAt,
}) {
  const allFiles = [];
  const allVerifyCmds = [];
  const allConstraints = [];
  const allSpills = [];
  const summaries = [];

  for (const c of cards) {
    for (const f of c.changedFiles || []) {
      const s = String(f || "").trim();
      if (s && !allFiles.includes(s)) allFiles.push(s);
    }
    if (c.verifyCmd) {
      const v = String(c.verifyCmd).trim();
      if (v && !allVerifyCmds.includes(v)) allVerifyCmds.push(v);
    }
    for (const con of c.constraintsAndDeadEnds || []) {
      const s = String(con || "").trim();
      if (s && !allConstraints.includes(s)) allConstraints.push(s);
    }
    for (const sp of c.spillLocators || []) {
      const s = String(sp || "").trim();
      if (s && !allSpills.includes(s)) allSpills.push(s);
    }
    if (c.summary) {
      summaries.push(`- [seq #${c.seq} wid=${c.wid} exit=${c.exitCode ?? "-"}] ${c.summary}`);
    }
  }

  return {
    markdown: [
      prevBaseMarkdown.trimEnd(),
      "",
      `---`,
      `## EOQ Rollup into Epoch v${nextEpoch} (${rotatedAt})`,
      `Merged ${cards.length} YAMATO deltas from Epoch v${nextEpoch - 1}.`,
      "",
      "### Preserved Constraints & Dead Ends",
      ...(allConstraints.length ? allConstraints.map((c) => `- ${c}`) : ["- (none recorded)"]),
      "",
      "### Verified Files & Changes",
      ...(allFiles.length ? allFiles.map((f) => `- ${f}`) : ["- (none)"]),
      "",
      "### Verification Commands",
      ...(allVerifyCmds.length ? allVerifyCmds.map((v) => `- \`${v}\``) : ["- (none)"]),
      "",
      "### Spill Locators",
      ...(allSpills.length ? allSpills.map((s) => `- ${s}`) : ["- (none)"]),
      "",
      "### Episode Outcomes",
      ...(summaries.length ? summaries : ["- (none)"]),
      "",
    ].join("\n"),
    preservedConstraintsCount: allConstraints.length,
  };
}

export class BackgroundTruthEngine {
  constructor({
    store,
    superAgentRegistry = null,
    getActiveWorkCount = null,
    eoqThresholdTokens = DEFAULT_EOQ_THRESHOLD_TOKENS,
  } = {}) {
    this.store = store;
    this.superAgentRegistry = superAgentRegistry;
    this.getActiveWorkCount = typeof getActiveWorkCount === "function" ? getActiveWorkCount : () => 0;
    this.eoqThresholdTokens = Math.max(64, Number(eoqThresholdTokens) || DEFAULT_EOQ_THRESHOLD_TOKENS);
    this._locks = new Map();
  }

  _withLock(saId, fn) {
    const key = String(saId || "").trim().toLowerCase() || "default";
    const prev = this._locks.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this._locks.set(key, next);
    next.finally(() => {
      if (this._locks.get(key) === next) {
        this._locks.delete(key);
      }
    });
    return next;
  }

  getBgDir(saId) {
    return path.join(this.store.agentsDir, String(saId || "").trim().toLowerCase(), "bg");
  }

  _epochPath(saId, epoch) {
    return path.join(this.getBgDir(saId), `epoch.v${epoch}.md`);
  }

  _deltasPath(saId, epoch) {
    return path.join(this.getBgDir(saId), `deltas.v${epoch}.jsonl`);
  }

  _metaPath(saId) {
    return path.join(this.getBgDir(saId), "meta.json");
  }

  _archiveDir(saId, epoch) {
    return path.join(this.getBgDir(saId), "archive", `v${epoch}`);
  }

  _prefixDelimiter(epoch) {
    return `\n\n<!-- BG-DELTA-LEDGER:v${epoch} -->\n`;
  }

  async init() {
    if (!this.superAgentRegistry) return;
    const agents = this.superAgentRegistry.listAgents();
    for (const sa of agents) {
      await this.initAgentBg(sa.sa_id, {
        displayName: sa.displayName,
        purpose: sa.purpose,
        capabilities: sa.capabilities,
      });
    }
  }

  async initAgentBg(saId, opts = {}) {
    const cleanId = String(saId || "").trim().toLowerCase();
    return this._withLock(cleanId, async () => this._ensureInitializedUnlocked(cleanId, opts));
  }

  async _ensureInitializedUnlocked(saId, opts = {}) {
    const bgDir = this.getBgDir(saId);
    await ensurePrivateDir(bgDir);
    const metaPath = this._metaPath(saId);
    let meta = await readJsonIfExists(metaPath);
    if (!meta || typeof meta !== "object") {
      const sa = this.superAgentRegistry?.getAgent?.(saId) || null;
      const baseText =
        typeof opts.baseContent === "string" && opts.baseContent.length > 0
          ? opts.baseContent
          : buildInitialEpochMarkdown({
              sa_id: saId,
              displayName: opts.displayName || sa?.displayName || saId,
              purpose: opts.purpose || sa?.purpose || "",
              capabilities: opts.capabilities || sa?.capabilities || [],
              verifyCommands: opts.verifyCommands || [],
            });
      const epochPath = this._epochPath(saId, 1);
      const deltasPath = this._deltasPath(saId, 1);
      if (!existsSync(epochPath)) {
        await writeFileAtomic(epochPath, baseText, 0o600);
      }
      if (!existsSync(deltasPath)) {
        await writeFileAtomic(deltasPath, "", 0o600);
      }
      const rendered = await this._readRenderedUnlocked(saId, 1);
      meta = {
        v: 1,
        sa_id: saId,
        activeEpoch: 1,
        eoqThresholdTokens: this.eoqThresholdTokens,
        deltaCount: rendered.deltaCount,
        deltaApproxTokens: rendered.deltaApproxTokens,
        baseSha256: rendered.baseSha256,
        latestPrefixSha256: rendered.prefixSha256,
        latestPrefixBytes: rendered.prefixBytes,
        lastRotatedAt: null,
        archiveEpochs: [],
        checkpoints: [
          {
            seq: rendered.deltaCount,
            epoch: 1,
            prefixBytes: rendered.prefixBytes,
            prefixSha256: rendered.prefixSha256,
            ts: new Date().toISOString(),
          },
        ],
      };
      await writeJsonAtomic(metaPath, meta, { mode: 0o600 });
    } else {
      const epoch = Number(meta.activeEpoch || 1);
      if (!existsSync(this._epochPath(saId, epoch))) {
        await writeFileAtomic(this._epochPath(saId, epoch), buildInitialEpochMarkdown({ sa_id: saId }), 0o600);
      }
      if (!existsSync(this._deltasPath(saId, epoch))) {
        await writeFileAtomic(this._deltasPath(saId, epoch), "", 0o600);
      }
    }
    return meta;
  }

  async _readRenderedUnlocked(saId, epoch) {
    const epochPath = this._epochPath(saId, epoch);
    const deltasPath = this._deltasPath(saId, epoch);
    const baseBuf = await readFile(epochPath);
    const delimBuf = Buffer.from(this._prefixDelimiter(epoch), "utf8");
    const deltasBuf = existsSync(deltasPath) ? await readFile(deltasPath) : Buffer.alloc(0);
    const prefixBuf = Buffer.concat([baseBuf, delimBuf, deltasBuf]);
    const deltasText = deltasBuf.toString("utf8");
    const cards = parseJsonlCards(deltasText);
    return {
      sa_id: saId,
      epoch,
      baseBuf,
      deltasBuf,
      prefixBuf,
      baseSha256: sha256Hex(baseBuf),
      prefixText: prefixBuf.toString("utf8"),
      prefixBytes: prefixBuf.length,
      prefixSha256: sha256Hex(prefixBuf),
      deltaCount: cards.length,
      deltaApproxTokens: approxTokensFromBytes(deltasBuf.length),
      cards,
    };
  }

  async renderPrefix(saId) {
    const cleanId = String(saId || "").trim().toLowerCase();
    return this._withLock(cleanId, async () => {
      const meta = await this._ensureInitializedUnlocked(cleanId);
      const rendered = await this._readRenderedUnlocked(cleanId, meta.activeEpoch);
      return {
        sa_id: cleanId,
        epoch: rendered.epoch,
        baseSha256: rendered.baseSha256,
        prefixText: rendered.prefixText,
        prefixBytes: rendered.prefixBytes,
        prefixSha256: rendered.prefixSha256,
        deltaCount: rendered.deltaCount,
        deltaApproxTokens: rendered.deltaApproxTokens,
      };
    });
  }

  async verifyPrefixInvariance(saId, prevPrefixBytes, prevPrefixSha256) {
    const cleanId = String(saId || "").trim().toLowerCase();
    return this._withLock(cleanId, async () => {
      const meta = await this._ensureInitializedUnlocked(cleanId);
      const rendered = await this._readRenderedUnlocked(cleanId, meta.activeEpoch);
      const sliceLen = Math.max(0, Number(prevPrefixBytes || 0));
      const sliceBuf = rendered.prefixBuf.subarray(0, sliceLen);
      const sliceSha256 = sha256Hex(sliceBuf);
      return {
        ok: true,
        sa_id: cleanId,
        epoch: rendered.epoch,
        invariant: rendered.prefixBuf.length >= sliceLen && sliceSha256 === String(prevPrefixSha256 || ""),
        prevPrefixBytes: sliceLen,
        prevPrefixSha256: String(prevPrefixSha256 || ""),
        currentPrefixBytes: rendered.prefixBytes,
        currentPrefixSha256: rendered.prefixSha256,
        sliceSha256,
      };
    });
  }

  async appendYamatoDelta(saId, cardInput = {}) {
    const cleanId = String(saId || "").trim().toLowerCase();
    return this._withLock(cleanId, async () => {
      const meta = await this._ensureInitializedUnlocked(cleanId);
      const epoch = Number(meta.activeEpoch || 1);
      const before = await this._readRenderedUnlocked(cleanId, epoch);

      const card = {
        seq: before.deltaCount + 1,
        ts: cardInput.ts || new Date().toISOString(),
        wid: String(cardInput.wid || "").trim(),
        tid: String(cardInput.tid || cardInput.thread_id || "").trim(),
        status: String(cardInput.status || "completed").trim(),
        verifyCmd: String(cardInput.verifyCmd || cardInput.verify_cmd || "").trim(),
        exitCode: cardInput.exitCode !== undefined && cardInput.exitCode !== null ? Number(cardInput.exitCode) : null,
        summary: String(cardInput.summary || "").trim(),
        changedFiles: normalizeStringList(cardInput.changedFiles || cardInput.changed_files || []),
        constraintsAndDeadEnds: normalizeStringList(
          cardInput.constraintsAndDeadEnds || cardInput.constraints_and_dead_ends || cardInput.constraints || [],
        ),
        spillLocators: normalizeStringList(cardInput.spillLocators || cardInput.spill_locators || []),
      };

      const deltasPath = this._deltasPath(cleanId, epoch);
      await appendFile(deltasPath, `${JSON.stringify(card)}\n`, { encoding: "utf8", mode: 0o600 });

      const after = await this._readRenderedUnlocked(cleanId, epoch);
      const prefixSliceSha = sha256Hex(after.prefixBuf.subarray(0, before.prefixBytes));
      const prefixInvariant =
        after.prefixBuf.length >= before.prefixBytes && prefixSliceSha === before.prefixSha256;
      if (!prefixInvariant) {
        throw new Error(`BG prefix invariance violation on ${cleanId} epoch v${epoch} seq #${card.seq}`);
      }

      meta.deltaCount = after.deltaCount;
      meta.deltaApproxTokens = after.deltaApproxTokens;
      meta.baseSha256 = after.baseSha256;
      meta.latestPrefixSha256 = after.prefixSha256;
      meta.latestPrefixBytes = after.prefixBytes;
      meta.checkpoints = Array.isArray(meta.checkpoints) ? meta.checkpoints : [];
      meta.checkpoints.push({
        seq: card.seq,
        epoch,
        prefixBytes: after.prefixBytes,
        prefixSha256: after.prefixSha256,
        ts: card.ts,
      });
      if (meta.checkpoints.length > 200) {
        meta.checkpoints = meta.checkpoints.slice(-200);
      }
      await writeJsonAtomic(this._metaPath(cleanId), meta, { mode: 0o600 });

      return {
        ok: true,
        sa_id: cleanId,
        epoch,
        card,
        baseSha256: after.baseSha256,
        beforePrefixSha256: before.prefixSha256,
        beforePrefixBytes: before.prefixBytes,
        afterPrefixSha256: after.prefixSha256,
        afterPrefixBytes: after.prefixBytes,
        prefixInvariant,
      };
    });
  }

  async compactBg(saId, { force = false, eoqThresholdTokens = null } = {}) {
    const cleanId = String(saId || "").trim().toLowerCase();
    return this._withLock(cleanId, async () => {
      const meta = await this._ensureInitializedUnlocked(cleanId);
      const epoch = Number(meta.activeEpoch || 1);
      const activeWorkers = Math.max(0, Number(await Promise.resolve(this.getActiveWorkCount(cleanId))) || 0);
      if (activeWorkers > 0) {
        return {
          ok: true,
          sa_id: cleanId,
          rotated: false,
          deferred: true,
          reason: "active_work_in_progress",
          activeWorkers,
          activeEpoch: epoch,
        };
      }

      const rendered = await this._readRenderedUnlocked(cleanId, epoch);
      const threshold = Math.max(
        1,
        Number(eoqThresholdTokens ?? meta.eoqThresholdTokens ?? this.eoqThresholdTokens),
      );
      if (!force && rendered.deltaApproxTokens < threshold) {
        return {
          ok: true,
          sa_id: cleanId,
          rotated: false,
          deferred: false,
          reason: "below_eoq_threshold",
          activeEpoch: epoch,
          deltaCount: rendered.deltaCount,
          deltaApproxTokens: rendered.deltaApproxTokens,
          threshold,
        };
      }

      const rotatedAt = new Date().toISOString();
      const archiveDir = this._archiveDir(cleanId, epoch);
      await ensurePrivateDir(archiveDir);
      await copyFile(this._epochPath(cleanId, epoch), path.join(archiveDir, `epoch.v${epoch}.md`));
      await copyFile(this._deltasPath(cleanId, epoch), path.join(archiveDir, `deltas.v${epoch}.jsonl`));
      await writeJsonAtomic(path.join(archiveDir, `meta.v${epoch}.json`), meta, { mode: 0o600 });

      const nextEpoch = epoch + 1;
      const rolled = buildRotatedEpochMarkdown({
        sa_id: cleanId,
        nextEpoch,
        prevBaseMarkdown: rendered.baseBuf.toString("utf8"),
        cards: rendered.cards,
        rotatedAt,
      });

      await writeFileAtomic(this._epochPath(cleanId, nextEpoch), rolled.markdown, 0o600);
      await writeFileAtomic(this._deltasPath(cleanId, nextEpoch), "", 0o600);
      const nextRendered = await this._readRenderedUnlocked(cleanId, nextEpoch);

      meta.activeEpoch = nextEpoch;
      meta.deltaCount = 0;
      meta.deltaApproxTokens = 0;
      meta.lastRotatedAt = rotatedAt;
      meta.baseSha256 = nextRendered.baseSha256;
      meta.latestPrefixSha256 = nextRendered.prefixSha256;
      meta.latestPrefixBytes = nextRendered.prefixBytes;
      meta.archiveEpochs = Array.isArray(meta.archiveEpochs) ? meta.archiveEpochs : [];
      if (!meta.archiveEpochs.includes(epoch)) meta.archiveEpochs.push(epoch);
      meta.checkpoints = [
        {
          seq: 0,
          epoch: nextEpoch,
          prefixBytes: nextRendered.prefixBytes,
          prefixSha256: nextRendered.prefixSha256,
          ts: rotatedAt,
        },
      ];
      await writeJsonAtomic(this._metaPath(cleanId), meta, { mode: 0o600 });

      return {
        ok: true,
        sa_id: cleanId,
        rotated: true,
        deferred: false,
        previousEpoch: epoch,
        activeEpoch: nextEpoch,
        archivedPath: archiveDir,
        mergedDeltaCount: rendered.deltaCount,
        preservedConstraintsCount: rolled.preservedConstraintsCount,
        baseSha256: nextRendered.baseSha256,
        latestPrefixSha256: nextRendered.prefixSha256,
      };
    });
  }

  async getSummary(saId) {
    const cleanId = String(saId || "").trim().toLowerCase();
    return this._withLock(cleanId, async () => {
      const meta = await this._ensureInitializedUnlocked(cleanId);
      const rendered = await this._readRenderedUnlocked(cleanId, meta.activeEpoch);
      const activeWorkers = Math.max(0, Number(await Promise.resolve(this.getActiveWorkCount(cleanId))) || 0);
      return {
        sa_id: cleanId,
        activeEpoch: meta.activeEpoch,
        deltaCount: rendered.deltaCount,
        deltaApproxTokens: rendered.deltaApproxTokens,
        eoqThresholdTokens: Number(meta.eoqThresholdTokens || this.eoqThresholdTokens),
        baseSha256: rendered.baseSha256,
        latestPrefixSha256: rendered.prefixSha256,
        latestPrefixBytes: rendered.prefixBytes,
        lastRotatedAt: meta.lastRotatedAt || null,
        archiveEpochs: meta.archiveEpochs || [],
        activeWorkers,
      };
    });
  }

  async inspectBg(saId) {
    const cleanId = String(saId || "").trim().toLowerCase();
    return this._withLock(cleanId, async () => {
      const meta = await this._ensureInitializedUnlocked(cleanId);
      const epoch = Number(meta.activeEpoch || 1);
      const rendered = await this._readRenderedUnlocked(cleanId, epoch);
      const activeWorkers = Math.max(0, Number(await Promise.resolve(this.getActiveWorkCount(cleanId))) || 0);
      const spillSet = new Set();
      const constraints = [];
      for (const c of rendered.cards) {
        for (const sp of c.spillLocators || []) spillSet.add(sp);
        for (const con of c.constraintsAndDeadEnds || []) {
          if (!constraints.includes(con)) constraints.push(con);
        }
      }
      const archiveRoot = path.join(this.getBgDir(cleanId), "archive");
      let archiveDirs = [];
      try {
        archiveDirs = (await readdir(archiveRoot)).sort();
      } catch {}
      return {
        ok: true,
        sa_id: cleanId,
        activeEpoch: epoch,
        deltaCount: rendered.deltaCount,
        deltaApproxTokens: rendered.deltaApproxTokens,
        eoqThresholdTokens: Number(meta.eoqThresholdTokens || this.eoqThresholdTokens),
        baseSha256: rendered.baseSha256,
        latestPrefixSha256: rendered.prefixSha256,
        latestPrefixBytes: rendered.prefixBytes,
        lastRotatedAt: meta.lastRotatedAt || null,
        activeWorkers,
        baseMarkdown: rendered.baseBuf.toString("utf8"),
        recentDeltas: rendered.cards.slice(-30),
        deltas: rendered.cards,
        constraintsAndDeadEnds: constraints,
        spillLocators: [...spillSet],
        archiveEpochs: meta.archiveEpochs || [],
        archiveDirs,
        checkpoints: (meta.checkpoints || []).slice(-20),
      };
    });
  }
}
