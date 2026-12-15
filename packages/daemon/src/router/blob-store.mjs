import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { chmod, readdir, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import {
  createHttpError,
  ensurePrivateDir,
  isValidAgentId,
  isValidPeerId,
  isValidPrincipalName,
  readJsonIfExists,
  writeJsonAtomic,
} from "./router-store.mjs";

export const SHA256_RE = /^[a-f0-9]{64}$/;
export const DEFAULT_MAX_BLOB_BYTES = 512 * 1024 * 1024;
export const DEFAULT_BUCKET_MAX_STORAGE_BYTES = 512 * 1024 * 1024;
export const DEFAULT_BLOB_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function isValidSha256(hash) {
  return typeof hash === "string" && SHA256_RE.test(hash.toLowerCase());
}

export function isValidBlobRecipient(recipient) {
  const clean = String(recipient || "").trim();
  if (!clean) return false;
  if (isValidPrincipalName(clean)) return true;
  if (clean.startsWith("peer:")) {
    return isValidPeerId(clean.slice("peer:".length));
  }
  return false;
}

export class BlobStore {
  constructor({
    store,
    maxBlobBytes = DEFAULT_MAX_BLOB_BYTES,
    defaultBucketQuotaBytes = DEFAULT_BUCKET_MAX_STORAGE_BYTES,
    defaultTtlMs = DEFAULT_BLOB_TTL_MS,
  }) {
    this.store = store;
    this.maxBlobBytes = maxBlobBytes;
    this.defaultBucketQuotaBytes = defaultBucketQuotaBytes;
    this.defaultTtlMs = defaultTtlMs;
    this._activeUploadTmps = new Set();
  }

  getBlobPath(sha256) {
    const clean = String(sha256 || "").toLowerCase();
    if (!isValidSha256(clean)) {
      throw createHttpError(400, `Invalid SHA-256 digest "${sha256}".`, { code: "InvalidSha256" });
    }
    return path.join(this.store.blobsDir, `${clean}.blob`);
  }

  getMetaPath(sha256) {
    const clean = String(sha256 || "").toLowerCase();
    if (!isValidSha256(clean)) {
      throw createHttpError(400, `Invalid SHA-256 digest "${sha256}".`, { code: "InvalidSha256" });
    }
    return path.join(this.store.blobsDir, `${clean}.meta.json`);
  }

  async getBucketQuota(uploader) {
    if (uploader && isValidAgentId(uploader)) {
      const manifest = await readJsonIfExists(this.store.getAgentManifestPath(uploader));
      const configured = Number(manifest?.storage?.max_bytes);
      if (Number.isFinite(configured) && configured > 0) {
        return Math.floor(configured);
      }
    }
    return this.defaultBucketQuotaBytes;
  }

  async getBucketUsage(uploader) {
    let entries = [];
    try {
      entries = await readdir(this.store.blobsDir);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        return { uploader, used_bytes: 0, blob_count: 0 };
      }
      throw err;
    }

    let usedBytes = 0;
    let blobCount = 0;
    for (const entry of entries) {
      if (!entry.endsWith(".meta.json")) continue;
      const sha256 = entry.slice(0, -".meta.json".length).toLowerCase();
      if (!isValidSha256(sha256)) continue;
      if (!existsSync(this.getBlobPath(sha256))) continue;
      const meta = await readJsonIfExists(path.join(this.store.blobsDir, entry));
      if (meta && meta.uploader === uploader) {
        usedBytes += Number(meta.size || 0);
        blobCount += 1;
      }
    }
    return { uploader, used_bytes: usedBytes, blob_count: blobCount };
  }

  async getAllBucketUsage() {
    const usageMap = new Map();
    let entries = [];
    try {
      entries = await readdir(this.store.blobsDir);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        return usageMap;
      }
      throw err;
    }

    for (const entry of entries) {
      if (!entry.endsWith(".meta.json")) continue;
      const sha256 = entry.slice(0, -".meta.json".length).toLowerCase();
      if (!isValidSha256(sha256)) continue;
      if (!existsSync(this.getBlobPath(sha256))) continue;
      const meta = await readJsonIfExists(path.join(this.store.blobsDir, entry));
      if (!meta || !meta.uploader) continue;
      const prev = usageMap.get(meta.uploader) || { used_bytes: 0, blob_count: 0 };
      prev.used_bytes += Number(meta.size || 0);
      prev.blob_count += 1;
      usageMap.set(meta.uploader, prev);
    }
    return usageMap;
  }

  async putBlobStream(
    readable,
    {
      expectedSha256 = "",
      uploader = "owner",
      recipients = [],
      filename = "",
      contentType = "application/octet-stream",
      contentLength = null,
      ttlMs = null,
    } = {},
  ) {
    const normalizedExpected = expectedSha256 ? String(expectedSha256).trim().toLowerCase() : "";
    if (normalizedExpected && !isValidSha256(normalizedExpected)) {
      throw createHttpError(400, `Invalid expected SHA-256 "${expectedSha256}".`, {
        code: "InvalidSha256",
      });
    }

    const quotaBytes = await this.getBucketQuota(uploader);
    const usage = await this.getBucketUsage(uploader);
    const usedBytes = usage.used_bytes;

    let alreadyCounted = false;
    if (normalizedExpected && existsSync(this.getBlobPath(normalizedExpected))) {
      const existingByHash = await this.getBlobMeta(normalizedExpected);
      if (existingByHash && existingByHash.uploader === uploader) {
        alreadyCounted = true;
      }
    }

    const declaredLength =
      contentLength !== null && contentLength !== undefined && contentLength !== ""
        ? Number(contentLength)
        : null;
    if (
      !alreadyCounted &&
      Number.isFinite(declaredLength) &&
      declaredLength >= 0 &&
      usedBytes + declaredLength > quotaBytes
    ) {
      readable.resume?.();
      throw createHttpError(
        507,
        `BucketQuotaExceeded: uploader "${uploader}" uses ${usedBytes} bytes and cannot store ${declaredLength} more bytes (quota ${quotaBytes} bytes).`,
        {
          code: "BucketQuotaExceeded",
          fix: "Run `agentnet router gc` to reclaim expired blobs or raise agent storage.max_bytes.",
          details: {
            uploader,
            used_bytes: usedBytes,
            attempted_bytes: declaredLength,
            max_storage_bytes: quotaBytes,
          },
        },
      );
    }

    await ensurePrivateDir(this.store.blobsDir);
    const tmpPath = path.join(
      this.store.blobsDir,
      `.upload-${process.pid}-${randomBytes(6).toString("hex")}.tmp`,
    );

    const hash = createHash("sha256");
    let totalBytes = 0;
    const maxBytes = this.maxBlobBytes;

    const meterAndHash = new Transform({
      transform(chunk, _enc, cb) {
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          cb(
            createHttpError(413, `Blob exceeds maximum streaming size (${maxBytes} bytes).`, {
              code: "BlobTooLarge",
            }),
          );
          return;
        }
        if (!alreadyCounted && usedBytes + totalBytes > quotaBytes) {
          cb(
            createHttpError(
              507,
              `BucketQuotaExceeded: uploader "${uploader}" exceeded ${quotaBytes}-byte bucket quota during upload (${usedBytes + totalBytes} bytes).`,
              {
                code: "BucketQuotaExceeded",
                fix: "Run `agentnet router gc` to reclaim expired blobs or raise agent storage.max_bytes.",
                details: {
                  uploader,
                  used_bytes: usedBytes,
                  attempted_bytes: totalBytes,
                  max_storage_bytes: quotaBytes,
                },
              },
            ),
          );
          return;
        }
        hash.update(chunk);
        cb(null, chunk);
      },
    });

    this._activeUploadTmps.add(tmpPath);
    const writer = createWriteStream(tmpPath, { mode: 0o600 });

    try {
      await pipeline(readable, meterAndHash, writer);
    } catch (err) {
      readable.resume?.();
      try {
        await unlink(tmpPath);
      } catch {
        // ignore cleanup error
      }
      this._activeUploadTmps.delete(tmpPath);
      throw err;
    }

    const actualSha256 = hash.digest("hex");
    if (normalizedExpected && normalizedExpected !== actualSha256) {
      try {
        await unlink(tmpPath);
      } catch {
        // ignore
      }
      this._activeUploadTmps.delete(tmpPath);
      throw createHttpError(
        400,
        `SHA-256 mismatch: expected ${normalizedExpected}, got ${actualSha256}.`,
        {
          code: "Sha256Mismatch",
          details: { expected: normalizedExpected, actual: actualSha256 },
        },
      );
    }

    const blobPath = this.getBlobPath(actualSha256);
    const metaPath = this.getMetaPath(actualSha256);
    const existingMeta = await readJsonIfExists(metaPath);

    try {
      await chmod(tmpPath, 0o600);
    } catch {
      // ignore
    }

    if (existsSync(blobPath)) {
      try {
        await unlink(tmpPath);
      } catch {
        // ignore
      }
    } else {
      const latestUsage = await this.getBucketUsage(uploader);
      if (latestUsage.used_bytes + totalBytes > quotaBytes) {
        try {
          await unlink(tmpPath);
        } catch {
          // ignore
        }
        this._activeUploadTmps.delete(tmpPath);
        throw createHttpError(
          507,
          `BucketQuotaExceeded: uploader "${uploader}" uses ${latestUsage.used_bytes} bytes and cannot store ${totalBytes} more bytes (quota ${quotaBytes} bytes).`,
          {
            code: "BucketQuotaExceeded",
            fix: "Run `agentnet router gc` to reclaim expired blobs or raise agent storage.max_bytes.",
            details: {
              uploader,
              used_bytes: latestUsage.used_bytes,
              attempted_bytes: totalBytes,
              max_storage_bytes: quotaBytes,
            },
          },
        );
      }
      await rename(tmpPath, blobPath);
    }
    this._activeUploadTmps.delete(tmpPath);

    const allowedSet = new Set(Array.isArray(existingMeta?.allowed_recipients) ? existingMeta.allowed_recipients : []);
    allowedSet.add("owner");
    if (uploader && isValidPrincipalName(uploader)) {
      allowedSet.add(uploader);
    }
    for (const r of recipients || []) {
      const clean = String(r || "").trim();
      if (clean && isValidBlobRecipient(clean)) {
        allowedSet.add(clean);
      }
    }

    const parsedTtl = ttlMs !== null && ttlMs !== undefined && ttlMs !== "" ? Number(ttlMs) : this.defaultTtlMs;
    const resolvedTtlMs =
      Number.isFinite(parsedTtl) && parsedTtl > 0 ? Math.floor(parsedTtl) : this.defaultTtlMs;

    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const candidateExpiresMs = nowMs + resolvedTtlMs;
    const existingExpiresMs = existingMeta?.expires_at ? Date.parse(existingMeta.expires_at) : NaN;
    const finalExpiresMs = Number.isFinite(existingExpiresMs)
      ? Math.max(existingExpiresMs, candidateExpiresMs)
      : candidateExpiresMs;

    const meta = {
      sha256: actualSha256,
      size: totalBytes,
      content_type: String(contentType || existingMeta?.content_type || "application/octet-stream"),
      filename: String(filename || existingMeta?.filename || `${actualSha256.slice(0, 12)}.bin`),
      uploader: existingMeta?.uploader || uploader,
      allowed_recipients: Array.from(allowedSet),
      ttl_ms: resolvedTtlMs,
      expires_at: new Date(finalExpiresMs).toISOString(),
      created_at: existingMeta?.created_at || now,
      updated_at: now,
    };

    await writeJsonAtomic(metaPath, meta, { mode: 0o600 });
    return meta;
  }

  putStream(readable, opts = {}) {
    return this.putBlobStream(readable, opts);
  }

  async getBlobMeta(sha256) {
    const metaPath = this.getMetaPath(sha256);
    const meta = await readJsonIfExists(metaPath);
    if (!meta) return null;
    return meta;
  }

  async checkBlobAccess(sha256, principal) {
    const clean = String(sha256 || "").toLowerCase();
    const meta = await this.getBlobMeta(clean);
    if (!meta || !existsSync(this.getBlobPath(clean))) {
      throw createHttpError(404, `Blob "${clean}" not found.`, { code: "BlobNotFound" });
    }
    if (principal?.isAdmin) {
      return meta;
    }
    if (principal?.isPeer && principal?.peerId) {
      const peerRecipient = `peer:${principal.peerId}`;
      if (!Array.isArray(meta.allowed_recipients) || !meta.allowed_recipients.includes(peerRecipient)) {
        throw createHttpError(
          403,
          `Forbidden: peer "${principal.peerId}" is not authorized to access blob "${clean}".`,
          { code: "BlobAccessDenied" },
        );
      }
      return meta;
    }
    const agentId = principal?.agentId;
    if (!agentId || !Array.isArray(meta.allowed_recipients) || !meta.allowed_recipients.includes(agentId)) {
      throw createHttpError(
        403,
        `Forbidden: agent "${agentId || "unknown"}" is not authorized to access blob "${clean}".`,
        { code: "BlobAccessDenied" },
      );
    }
    return meta;
  }

  async grantBlobAccess(sha256, recipientIds = [], granterPrincipal) {
    const clean = String(sha256 || "").toLowerCase();
    const meta = await this.checkBlobAccess(clean, granterPrincipal);
    const allowedSet = new Set(Array.isArray(meta.allowed_recipients) ? meta.allowed_recipients : []);
    let changed = false;
    for (const r of recipientIds) {
      const id = String(r || "").trim();
      if (id && isValidBlobRecipient(id) && !allowedSet.has(id)) {
        allowedSet.add(id);
        changed = true;
      }
    }
    if (changed) {
      meta.allowed_recipients = Array.from(allowedSet);
      meta.updated_at = new Date().toISOString();
      await writeJsonAtomic(this.getMetaPath(clean), meta, { mode: 0o600 });
    }
    return meta;
  }

  async openBlobStream(sha256, principal) {
    const clean = String(sha256 || "").toLowerCase();
    const meta = await this.checkBlobAccess(clean, principal);
    const blobPath = this.getBlobPath(clean);
    return {
      meta,
      stream: createReadStream(blobPath),
    };
  }

  async gc({ activeRefs = new Set(), nowMs = Date.now(), dryRun = false } = {}) {
    const activeSet = new Set(Array.from(activeRefs || []).map((s) => String(s || "").toLowerCase()));
    let entries = [];
    try {
      entries = await readdir(this.store.blobsDir);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        return {
          dry_run: Boolean(dryRun),
          deleted_blobs: 0,
          reclaimed_bytes: 0,
          retained_active_blobs: 0,
          retained_unexpired_blobs: 0,
          deleted_temp_files: 0,
          deleted_sha256s: [],
        };
      }
      throw err;
    }

    let deletedBlobs = 0;
    let reclaimedBytes = 0;
    let retainedActiveBlobs = 0;
    let retainedUnexpiredBlobs = 0;
    let deletedTempFiles = 0;
    const deletedSha256s = [];

    for (const entry of entries) {
      if (entry.endsWith(".tmp") || entry.startsWith(".upload-")) {
        const fullPath = path.join(this.store.blobsDir, entry);
        if (!this._activeUploadTmps.has(fullPath)) {
          deletedTempFiles += 1;
          if (!dryRun) {
            await unlink(fullPath).catch(() => {});
          }
        }
      }
    }

    const handledSha = new Set();
    for (const entry of entries) {
      if (!entry.endsWith(".meta.json")) continue;
      const sha256 = entry.slice(0, -".meta.json".length).toLowerCase();
      if (!isValidSha256(sha256)) continue;
      handledSha.add(sha256);

      const metaPath = path.join(this.store.blobsDir, entry);
      const blobPath = path.join(this.store.blobsDir, `${sha256}.blob`);
      const meta = await readJsonIfExists(metaPath);
      const blobStat = await stat(blobPath).catch(() => null);
      const sizeBytes = Number(blobStat?.size ?? meta?.size ?? 0);

      const expiresMs = meta?.expires_at ? Date.parse(meta.expires_at) : NaN;
      const isExpired = Number.isFinite(expiresMs) && expiresMs <= nowMs;
      const isReferenced = activeSet.has(sha256);

      if (isExpired && !isReferenced) {
        deletedBlobs += 1;
        reclaimedBytes += sizeBytes;
        deletedSha256s.push(sha256);
        if (!dryRun) {
          await unlink(blobPath).catch(() => {});
          await unlink(metaPath).catch(() => {});
        }
      } else if (isReferenced) {
        retainedActiveBlobs += 1;
      } else {
        retainedUnexpiredBlobs += 1;
      }
    }

    for (const entry of entries) {
      if (!entry.endsWith(".blob")) continue;
      const sha256 = entry.slice(0, -".blob".length).toLowerCase();
      if (!isValidSha256(sha256) || handledSha.has(sha256)) continue;
      const blobPath = path.join(this.store.blobsDir, entry);
      if (!activeSet.has(sha256)) {
        const blobStat = await stat(blobPath).catch(() => null);
        deletedBlobs += 1;
        reclaimedBytes += Number(blobStat?.size || 0);
        deletedSha256s.push(sha256);
        if (!dryRun) {
          await unlink(blobPath).catch(() => {});
        }
      } else {
        retainedActiveBlobs += 1;
      }
    }

    return {
      dry_run: Boolean(dryRun),
      deleted_blobs: deletedBlobs,
      reclaimed_bytes: reclaimedBytes,
      retained_active_blobs: retainedActiveBlobs,
      retained_unexpired_blobs: retainedUnexpiredBlobs,
      deleted_temp_files: deletedTempFiles,
      deleted_sha256s: deletedSha256s,
    };
  }
}
