import { randomBytes } from "node:crypto";

import { TOKEN_PREFIXES } from "../../../protocol/src/index.mjs";
import { constantTimeHexEqual, sha256Hex } from "./auth-gate.mjs";
import {
  appendJsonl,
  createHttpError,
  ensurePrivateDir,
  isValidTenantId,
  readJsonIfExists,
  readJsonl,
  writeJsonAtomic,
} from "./router-store.mjs";

const RPM_WINDOW_MS = 60_000;

export function generateTenantToken(tenantId) {
  const secret = randomBytes(24).toString("hex");
  const token = `${TOKEN_PREFIXES.TENANT}${tenantId}_${secret}`;
  return {
    token,
    sha256: sha256Hex(token),
    prefix: `${TOKEN_PREFIXES.TENANT}${tenantId}_${secret.slice(0, 6)}...`,
  };
}

function normalizeAllowedSlugs(rawSlugs) {
  if (rawSlugs === undefined || rawSlugs === null || rawSlugs === "") {
    return ["*"];
  }
  const list = Array.isArray(rawSlugs)
    ? rawSlugs
    : String(rawSlugs)
        .split(",")
        .map((s) => s.trim());
  const cleaned = Array.from(new Set(list.map((s) => String(s).trim()).filter(Boolean)));
  return cleaned.length > 0 ? cleaned : ["*"];
}

export class TenantLedger {
  constructor({ store }) {
    this.store = store;
    this.tenants = new Map();
    this._rpmWindows = new Map();
    this._inFlight = new Map();
    this._writeQueue = Promise.resolve();
  }

  async init() {
    await ensurePrivateDir(this.store.routerDir);
    const loaded = await readJsonIfExists(this.store.tenantsPath);
    if (!loaded || typeof loaded !== "object" || !loaded.tenants || typeof loaded.tenants !== "object") {
      await writeJsonAtomic(this.store.tenantsPath, { v: 1, tenants: {} }, { mode: 0o600 });
      this.tenants.clear();
      return;
    }
    this.tenants.clear();
    for (const [id, rec] of Object.entries(loaded.tenants)) {
      if (rec && typeof rec === "object") {
        this.tenants.set(id, {
          ...rec,
          tenant_id: rec.tenant_id || id,
          credits_balance: Number(rec.credits_balance || 0),
          credits_used: Number(rec.credits_used || 0),
          rpm_limit: Math.max(1, Number(rec.rpm_limit || 20)),
          max_concurrency: Math.max(1, Number(rec.max_concurrency || 2)),
          allowed_slugs: normalizeAllowedSlugs(rec.allowed_slugs),
          revoked: Boolean(rec.revoked),
          scrub_triggers: Number(rec.scrub_triggers || 0),
          scrub_redactions: Number(rec.scrub_redactions || 0),
        });
      }
    }
  }

  _persistTenants() {
    const run = async () => {
      const snapshot = {};
      for (const [id, rec] of this.tenants.entries()) {
        snapshot[id] = { ...rec, allowed_slugs: [...rec.allowed_slugs] };
      }
      await writeJsonAtomic(this.store.tenantsPath, { v: 1, tenants: snapshot }, { mode: 0o600 });
    };
    const next = this._writeQueue.then(run, run);
    this._writeQueue = next.catch(() => {});
    return next;
  }

  _maskTenant(rec) {
    return {
      tenant_id: rec.tenant_id,
      name: rec.name || rec.tenant_id,
      token_prefix: rec.token_prefix || null,
      credits_balance: rec.credits_balance,
      credits_used: rec.credits_used,
      rpm_limit: rec.rpm_limit,
      max_concurrency: rec.max_concurrency,
      allowed_slugs: [...rec.allowed_slugs],
      revoked: Boolean(rec.revoked),
      active_concurrency: this._inFlight.get(rec.tenant_id) || 0,
      scrub_triggers: rec.scrub_triggers || 0,
      scrub_redactions: rec.scrub_redactions || 0,
      created_at: rec.created_at,
      updated_at: rec.updated_at,
    };
  }

  async createTenant(input = {}) {
    const tenantId = String(input.tenant_id || input.tenantId || input.id || "").trim();
    if (!isValidTenantId(tenantId)) {
      throw createHttpError(
        400,
        `Invalid tenant_id "${tenantId}". Use lowercase letters, digits, hyphens, or underscores.`,
        { code: "InvalidTenantId" },
      );
    }
    if (this.tenants.has(tenantId)) {
      throw createHttpError(409, `Tenant "${tenantId}" already exists.`, {
        code: "TenantAlreadyExists",
      });
    }

    const rawCredits = input.credits_balance !== undefined ? input.credits_balance : input.credits;
    const creditsBalance = rawCredits !== undefined ? Number(rawCredits) : 0;
    if (!Number.isFinite(creditsBalance) || creditsBalance < 0) {
      throw createHttpError(400, `Invalid credits value "${rawCredits}". Expected number >= 0.`, {
        code: "InvalidCredits",
      });
    }

    const rawRpm = input.rpm_limit !== undefined ? input.rpm_limit : input.rpm;
    const rpmLimit = rawRpm !== undefined ? Math.floor(Number(rawRpm)) : 20;
    if (!Number.isInteger(rpmLimit) || rpmLimit < 1) {
      throw createHttpError(400, `Invalid rpm_limit "${rawRpm}". Expected positive integer.`, {
        code: "InvalidRpmLimit",
      });
    }

    const rawConcurrency = input.max_concurrency;
    const maxConcurrency = rawConcurrency !== undefined ? Math.floor(Number(rawConcurrency)) : 2;
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
      throw createHttpError(400, `Invalid max_concurrency "${rawConcurrency}". Expected positive integer.`, {
        code: "InvalidMaxConcurrency",
      });
    }

    const allowedSlugs = normalizeAllowedSlugs(
      input.allowed_slugs !== undefined ? input.allowed_slugs : input.slugs,
    );
    const { token, sha256, prefix } = generateTenantToken(tenantId);
    const now = new Date().toISOString();

    const rec = {
      tenant_id: tenantId,
      name: String(input.name || tenantId).trim(),
      token_sha256: sha256,
      token_prefix: prefix,
      credits_balance: creditsBalance,
      credits_used: 0,
      rpm_limit: rpmLimit,
      max_concurrency: maxConcurrency,
      allowed_slugs: allowedSlugs,
      revoked: false,
      scrub_triggers: 0,
      scrub_redactions: 0,
      created_at: now,
      updated_at: now,
    };

    this.tenants.set(tenantId, rec);
    await this._persistTenants();
    await appendJsonl(
      this.store.ledgerPath,
      {
        ts: now,
        op: "tenant.created",
        tenant_id: tenantId,
        credits_balance: rec.credits_balance,
        rpm_limit: rec.rpm_limit,
        max_concurrency: rec.max_concurrency,
        allowed_slugs: [...rec.allowed_slugs],
      },
      { mode: 0o600 },
    );

    return {
      ok: true,
      tenant: this._maskTenant(rec),
      token,
    };
  }

  listTenants() {
    return Array.from(this.tenants.values())
      .sort((a, b) => a.tenant_id.localeCompare(b.tenant_id))
      .map((rec) => this._maskTenant(rec));
  }

  async topupTenant(tenantId, credits) {
    const rec = this.tenants.get(String(tenantId || "").trim());
    if (!rec) {
      throw createHttpError(404, `Tenant "${tenantId}" not found.`, { code: "TenantNotFound" });
    }
    const amount = Number(credits);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw createHttpError(400, `Invalid topup credits "${credits}". Expected positive number.`, {
        code: "InvalidCredits",
      });
    }

    const now = new Date().toISOString();
    rec.credits_balance += amount;
    rec.updated_at = now;

    await this._persistTenants();
    await appendJsonl(
      this.store.ledgerPath,
      {
        ts: now,
        op: "topup",
        tenant_id: rec.tenant_id,
        credits_added: amount,
        credits_balance: rec.credits_balance,
      },
      { mode: 0o600 },
    );

    return {
      ok: true,
      tenant: this._maskTenant(rec),
      added_credits: amount,
    };
  }

  async revokeTenant(tenantId) {
    const rec = this.tenants.get(String(tenantId || "").trim());
    if (!rec) {
      throw createHttpError(404, `Tenant "${tenantId}" not found.`, { code: "TenantNotFound" });
    }

    const now = new Date().toISOString();
    rec.revoked = true;
    rec.updated_at = now;

    await this._persistTenants();
    await appendJsonl(
      this.store.ledgerPath,
      {
        ts: now,
        op: "revoke",
        tenant_id: rec.tenant_id,
      },
      { mode: 0o600 },
    );

    return {
      ok: true,
      tenant: this._maskTenant(rec),
      revoked: true,
    };
  }

  authenticateToken(token, slug = null) {
    if (
      typeof token !== "string" ||
      (!token.startsWith(TOKEN_PREFIXES.TENANT) && !token.startsWith("moyu_pub_"))
    ) {
      throw createHttpError(401, "Unauthorized: valid an_pub_* tenant Bearer token required.", {
        code: "InvalidTenantToken",
      });
    }

    const providedHash = sha256Hex(token);
    let matched = null;
    for (const rec of this.tenants.values()) {
      if (!rec?.token_sha256) continue;
      if (constantTimeHexEqual(providedHash, rec.token_sha256)) {
        matched = rec;
      }
    }

    if (!matched) {
      throw createHttpError(401, "Unauthorized: invalid tenant Bearer token.", {
        code: "InvalidTenantToken",
      });
    }

    if (matched.revoked) {
      throw createHttpError(401, `Unauthorized: tenant "${matched.tenant_id}" has been revoked.`, {
        code: "TenantRevoked",
      });
    }

    if (slug !== null && slug !== undefined) {
      const allowed = matched.allowed_slugs.includes("*") || matched.allowed_slugs.includes(slug);
      if (!allowed) {
        throw createHttpError(
          403,
          `Forbidden: tenant "${matched.tenant_id}" is not authorized for slug "${slug}".`,
          { code: "TenantSlugForbidden" },
        );
      }
    }

    return {
      role: "tenant",
      tenantId: matched.tenant_id,
      isAdmin: false,
      tokenSource: "tenant.token",
      allowedSlugs: [...matched.allowed_slugs],
    };
  }

  reserveInvocation({ tenantId, slug, costCredits = 1, rpmOverride = null, requestId, nowMs = Date.now() }) {
    const rec = this.tenants.get(tenantId);
    if (!rec || rec.revoked) {
      return {
        ok: false,
        status: 401,
        code: "TenantRevoked",
        error: "Tenant is revoked or unknown.",
      };
    }

    const effectiveRpm =
      rpmOverride !== null &&
      rpmOverride !== undefined &&
      Number.isFinite(Number(rpmOverride)) &&
      Number(rpmOverride) > 0
        ? Math.floor(Number(rpmOverride))
        : rec.rpm_limit;

    const cutoff = nowMs - RPM_WINDOW_MS;
    const prevWindow = this._rpmWindows.get(tenantId) || [];
    const activeWindow = prevWindow.filter((ts) => ts > cutoff);
    this._rpmWindows.set(tenantId, activeWindow);

    if (activeWindow.length >= effectiveRpm) {
      const retryAfterMs = Math.max(1, activeWindow[0] + RPM_WINDOW_MS - nowMs);
      return {
        ok: false,
        status: 429,
        code: "TooManyRequests",
        reason: "rpm_limit_exceeded",
        retry_after_ms: retryAfterMs,
        error: `TooManyRequests: rate limit exceeded (${effectiveRpm} req/min).`,
      };
    }

    const activeConcurrency = this._inFlight.get(tenantId) || 0;
    if (activeConcurrency >= rec.max_concurrency) {
      return {
        ok: false,
        status: 429,
        code: "TooManyRequests",
        reason: "max_concurrency_exceeded",
        retry_after_ms: 1000,
        error: `TooManyRequests: concurrency limit exceeded (max ${rec.max_concurrency}).`,
      };
    }

    const cost = Math.max(0, Number(costCredits) || 0);
    if (rec.credits_balance < cost) {
      return {
        ok: false,
        status: 402,
        code: "QuotaExhausted",
        credits_balance: rec.credits_balance,
        cost_credits: cost,
        error: `QuotaExhausted: tenant "${tenantId}" has ${rec.credits_balance} credits remaining (need ${cost}).`,
      };
    }

    activeWindow.push(nowMs);
    this._rpmWindows.set(tenantId, activeWindow);
    this._inFlight.set(tenantId, activeConcurrency + 1);
    rec.credits_balance -= cost;
    rec.credits_used += cost;
    rec.updated_at = new Date(nowMs).toISOString();

    void this._persistTenants();

    return {
      ok: true,
      request_id: requestId,
      tenant_id: tenantId,
      slug,
      cost_credits: cost,
      credits_remaining: rec.credits_balance,
      credits_used: rec.credits_used,
      started_at: nowMs,
      released: false,
      refunded: false,
    };
  }

  releaseConcurrency(reservation) {
    if (!reservation || reservation.released) return;
    reservation.released = true;
    const cur = this._inFlight.get(reservation.tenant_id) || 0;
    if (cur <= 1) {
      this._inFlight.delete(reservation.tenant_id);
    } else {
      this._inFlight.set(reservation.tenant_id, cur - 1);
    }
  }

  async finalizeReservation(reservation, { status = 200, scrubbed = false, redactionCount = 0 } = {}) {
    if (!reservation) return;
    await this._persistTenants();
    await appendJsonl(
      this.store.ledgerPath,
      {
        ts: new Date().toISOString(),
        op: "charge",
        request_id: reservation.request_id,
        tenant_id: reservation.tenant_id,
        slug: reservation.slug,
        cost_credits: reservation.cost_credits,
        credits_remaining: reservation.credits_remaining,
        status,
        scrubbed: Boolean(scrubbed),
        redaction_count: Number(redactionCount || 0),
        duration_ms: Math.max(0, Date.now() - reservation.started_at),
      },
      { mode: 0o600 },
    );
  }

  async refundReservation(reservation, { reason = "SystemError", statusCode = 500 } = {}) {
    if (!reservation || reservation.refunded) return;
    reservation.refunded = true;
    const rec = this.tenants.get(reservation.tenant_id);
    if (rec) {
      rec.credits_balance += reservation.cost_credits;
      rec.credits_used = Math.max(0, rec.credits_used - reservation.cost_credits);
      rec.updated_at = new Date().toISOString();
    }
    await this._persistTenants();
    await appendJsonl(
      this.store.ledgerPath,
      {
        ts: new Date().toISOString(),
        op: "refund",
        request_id: reservation.request_id,
        tenant_id: reservation.tenant_id,
        slug: reservation.slug,
        credits_refunded: reservation.cost_credits,
        credits_balance: rec ? rec.credits_balance : null,
        reason,
        status: statusCode,
      },
      { mode: 0o600 },
    );
  }

  async recordScrubRedaction({ tenantId, redactionCount = 0 }) {
    const rec = this.tenants.get(tenantId);
    if (!rec) return;
    rec.scrub_triggers = (rec.scrub_triggers || 0) + 1;
    rec.scrub_redactions = (rec.scrub_redactions || 0) + Math.max(0, Number(redactionCount || 0));
    rec.updated_at = new Date().toISOString();
    await this._persistTenants();
  }

  async getUsage(tenantId = null) {
    const rows = await readJsonl(this.store.ledgerPath);
    if (!tenantId) {
      return {
        ok: true,
        tenants: this.listTenants(),
        total_tenants: this.tenants.size,
        ledger_entries: rows.length,
      };
    }

    const rec = this.tenants.get(String(tenantId || "").trim());
    if (!rec) {
      throw createHttpError(404, `Tenant "${tenantId}" not found.`, { code: "TenantNotFound" });
    }

    const tenantRows = rows.filter((r) => r.tenant_id === rec.tenant_id);
    const bySlug = {};
    let totalRequests = 0;
    let totalRefunded = 0;
    let totalCreditsCharged = 0;

    for (const row of tenantRows) {
      if (row.op === "charge") {
        totalRequests += 1;
        const cost = Number(row.cost_credits || 0);
        totalCreditsCharged += cost;
        if (row.slug) {
          if (!bySlug[row.slug]) {
            bySlug[row.slug] = { requests: 0, credits: 0, scrubbed: 0 };
          }
          bySlug[row.slug].requests += 1;
          bySlug[row.slug].credits += cost;
          if (row.scrubbed) bySlug[row.slug].scrubbed += 1;
        }
      } else if (row.op === "refund") {
        totalRefunded += Number(row.credits_refunded || 0);
      }
    }

    return {
      ok: true,
      tenant: this._maskTenant(rec),
      usage: {
        credits_balance: rec.credits_balance,
        credits_used: rec.credits_used,
        total_requests: totalRequests,
        total_refunded: totalRefunded,
        total_credits_charged: totalCreditsCharged,
        scrub_triggers: rec.scrub_triggers || 0,
        scrub_redactions: rec.scrub_redactions || 0,
        by_slug: bySlug,
        recent_entries: tenantRows.slice(-50),
      },
    };
  }
}
