import {
  createHttpError,
  ensurePrivateDir,
  isValidAgentId,
  isValidPublishedSlug,
  readJsonIfExists,
  writeJsonAtomic,
} from "./router-store.mjs";

export class PublishedRegistry {
  constructor({ store }) {
    this.store = store;
    this.endpoints = new Map();
    this._writeQueue = Promise.resolve();
  }

  async init() {
    await ensurePrivateDir(this.store.routerDir);
    const loaded = await readJsonIfExists(this.store.publishedPath);
    if (!loaded || typeof loaded !== "object" || !loaded.endpoints || typeof loaded.endpoints !== "object") {
      await writeJsonAtomic(this.store.publishedPath, { v: 1, endpoints: {} }, { mode: 0o600 });
      this.endpoints.clear();
      return;
    }
    this.endpoints.clear();
    for (const [slug, rec] of Object.entries(loaded.endpoints)) {
      if (rec && typeof rec === "object") {
        this.endpoints.set(slug, {
          ...rec,
          slug: rec.slug || slug,
          cost_credits: Number(rec.cost_credits ?? 1),
          rpm_override:
            rec.rpm_override !== null && rec.rpm_override !== undefined
              ? Number(rec.rpm_override)
              : null,
          scrub_enabled: rec.scrub_enabled !== false,
          active: rec.active !== false,
          invoke_count: Number(rec.invoke_count || 0),
          scrub_triggers: Number(rec.scrub_triggers || 0),
          scrub_redactions: Number(rec.scrub_redactions || 0),
        });
      }
    }
  }

  _persist() {
    const run = async () => {
      const snapshot = {};
      for (const [slug, rec] of this.endpoints.entries()) {
        snapshot[slug] = { ...rec };
      }
      await writeJsonAtomic(this.store.publishedPath, { v: 1, endpoints: snapshot }, { mode: 0o600 });
    };
    const next = this._writeQueue.then(run, run);
    this._writeQueue = next.catch(() => {});
    return next;
  }

  async publish(input = {}) {
    const slug = String(input.slug || "").trim();
    if (!isValidPublishedSlug(slug)) {
      throw createHttpError(
        400,
        `Invalid slug "${slug}". Use URL-safe lowercase letters, digits, hyphens, or underscores.`,
        { code: "InvalidSlug" },
      );
    }

    const agentId = String(input.agent_id || input.agentId || "").trim();
    if (!isValidAgentId(agentId)) {
      throw createHttpError(400, `Invalid agent_id "${agentId}".`, { code: "InvalidAgentId" });
    }

    const rawCost = input.cost_credits !== undefined ? input.cost_credits : input.costCredits;
    const costCredits = rawCost !== undefined ? Number(rawCost) : 1;
    if (!Number.isFinite(costCredits) || costCredits < 0) {
      throw createHttpError(400, `Invalid cost_credits "${rawCost}". Expected number >= 0.`, {
        code: "InvalidCostCredits",
      });
    }

    const rawRpm = input.rpm_override !== undefined ? input.rpm_override : input.rpm;
    let rpmOverride = null;
    if (rawRpm !== undefined && rawRpm !== null && rawRpm !== "") {
      const parsed = Math.floor(Number(rawRpm));
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw createHttpError(400, `Invalid rpm_override "${rawRpm}". Expected positive integer.`, {
          code: "InvalidRpmOverride",
        });
      }
      rpmOverride = parsed;
    }

    const prev = this.endpoints.get(slug);
    const now = new Date().toISOString();
    const record = {
      slug,
      agent_id: agentId,
      title: String(input.title || prev?.title || slug).trim(),
      description: String(input.description ?? prev?.description ?? "").trim(),
      cost_credits: costCredits,
      rpm_override: rpmOverride,
      scrub_enabled:
        input.scrub_enabled !== undefined ? input.scrub_enabled !== false : (prev?.scrub_enabled ?? true),
      active: input.active !== undefined ? input.active !== false : true,
      invoke_count: prev?.invoke_count || 0,
      scrub_triggers: prev?.scrub_triggers || 0,
      scrub_redactions: prev?.scrub_redactions || 0,
      created_at: prev?.created_at || now,
      updated_at: now,
    };

    this.endpoints.set(slug, record);
    await this._persist();
    return { ...record };
  }

  async unpublish(slug) {
    const target = String(slug || "").trim();
    if (!this.endpoints.has(target)) {
      throw createHttpError(404, `Published endpoint "${target}" not found.`, {
        code: "PublishedEndpointNotFound",
      });
    }
    this.endpoints.delete(target);
    await this._persist();
    return { ok: true, slug: target, unpublished: true };
  }

  get(slug) {
    const rec = this.endpoints.get(String(slug || "").trim());
    return rec ? { ...rec } : null;
  }

  getActive(slug) {
    const rec = this.endpoints.get(String(slug || "").trim());
    return rec && rec.active !== false ? { ...rec } : null;
  }

  listAdmin() {
    return Array.from(this.endpoints.values())
      .sort((a, b) => a.slug.localeCompare(b.slug))
      .map((rec) => ({ ...rec }));
  }

  /**
   * Public catalog view: strictly omits internal agent_id, workspace, and host paths.
   */
  listPublic({ allowedSlugs = null } = {}) {
    const allowAll = !Array.isArray(allowedSlugs) || allowedSlugs.includes("*");
    return Array.from(this.endpoints.values())
      .filter((ep) => ep.active !== false && (allowAll || allowedSlugs.includes(ep.slug)))
      .sort((a, b) => a.slug.localeCompare(b.slug))
      .map((ep) => ({
        slug: ep.slug,
        title: ep.title,
        description: ep.description,
        cost_credits: ep.cost_credits,
      }));
  }

  async recordInvocation(slug, { scrubbed = false, redactionCount = 0 } = {}) {
    const rec = this.endpoints.get(slug);
    if (!rec) return;
    rec.invoke_count = (rec.invoke_count || 0) + 1;
    if (scrubbed) {
      rec.scrub_triggers = (rec.scrub_triggers || 0) + 1;
      rec.scrub_redactions = (rec.scrub_redactions || 0) + Math.max(0, Number(redactionCount || 0));
    }
    rec.updated_at = new Date().toISOString();
    await this._persist();
  }
}
