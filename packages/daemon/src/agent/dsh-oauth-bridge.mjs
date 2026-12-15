import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  ENV_VARS,
  SECRET_ENV_KEY_RE,
  SENSITIVE_ENV_KEYS,
  maskCredentialSecret,
} from "../../../protocol/src/index.mjs";
import {
  createHttpError,
  ensurePrivateDir,
  writeFileAtomic,
} from "../router/router-store.mjs";
import { withFileLock } from "./dsh-switchboard.mjs";

export const DEFAULT_DSH_INSTALL_DIR = "/opt/homebrew/lib/node_modules/@deepseek-ai/dsh";

export const UNSERVED_OAUTH_PROVIDERS = new Set(["openai"]);

export const ACTIVE_PI_AI_OAUTH_PROVIDERS = Object.freeze([
  "anthropic",
  "openai-codex",
  "github-copilot",
  "kimi-coding",
  "xai",
  "openrouter",
  "meta",
  "radius",
]);

const STATIC_PI_AI_OAUTH_METADATA = Object.freeze({
  anthropic: {
    id: "anthropic",
    name: "Anthropic",
    loginLabel: "Anthropic (Claude Pro/Max)",
    isSubscription: true,
    envRefs: ["ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY"],
  },
  "openai-codex": {
    id: "openai-codex",
    name: "OpenAI Codex",
    loginLabel: "OpenAI (ChatGPT Plus/Pro)",
    isSubscription: true,
    envRefs: ["OPENAI_API_KEY"],
  },
  "github-copilot": {
    id: "github-copilot",
    name: "GitHub Copilot",
    loginLabel: "GitHub Copilot",
    isSubscription: true,
    envRefs: ["GITHUB_TOKEN"],
  },
  "kimi-coding": {
    id: "kimi-coding",
    name: "Kimi For Coding",
    loginLabel: "Sign in with Kimi Code",
    isSubscription: true,
    envRefs: ["KIMI_API_KEY"],
  },
  xai: {
    id: "xai",
    name: "xAI",
    loginLabel: "Sign in with SuperGrok or X Premium",
    isSubscription: true,
    envRefs: ["XAI_API_KEY"],
  },
  openrouter: {
    id: "openrouter",
    name: "OpenRouter",
    loginLabel: "Sign in with OpenRouter",
    isSubscription: false,
    envRefs: ["OPENROUTER_API_KEY"],
  },
  meta: {
    id: "meta",
    name: "Meta",
    loginLabel: "Sign in with Meta",
    isSubscription: true,
    envRefs: [],
  },
  radius: {
    id: "radius",
    name: "Radius",
    loginLabel: "Radius",
    isSubscription: false,
    envRefs: [],
  },
});

/**
 * Construct a strict Brain-Hand clean child environment:
 * strips all LLM OAuth/API secrets, admin tokens, and Brain credential paths.
 */
export function scrubBrainCredentialsEnv(baseEnv = process.env, { preserveAgentToken = false } = {}) {
  const clean = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (v === undefined) continue;
    if (SENSITIVE_ENV_KEYS.has(k)) continue;
    if (k === ENV_VARS.DSH_HOME || k === "DSH_HOME" || k === "AGENTNET_DSH_HOME") continue;
    if (!preserveAgentToken && (k === ENV_VARS.TOKEN || k === "MOYU_AGENT_TOKEN")) continue;
    if (SECRET_ENV_KEY_RE.test(k) && k !== ENV_VARS.TOKEN && k !== ENV_VARS.ORIGIN_PULL_SECRET) {
      continue;
    }
    clean[k] = v;
  }
  return clean;
}

export function maskSecretValue(value) {
  return maskCredentialSecret(value);
}

function parseSimpleYamlScalar(raw) {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "null" || trimmed === "~") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    try {
      if (trimmed.startsWith('"')) return JSON.parse(trimmed);
    } catch {}
    return trimmed.slice(1, -1);
  }
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed);
    } catch {}
  }
  return trimmed;
}

function parseYamlFallback(text) {
  const lines = String(text || "").split(/\r?\n/);
  const root = {};
  const stack = [{ indent: -1, obj: root }];
  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const indent = line.match(/^(\s*)/)[1].length;
    const trimmed = line.trim();
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx === -1) continue;
    const key = trimmed.slice(0, colonIdx).trim().replace(/^["']|["']$/g, "");
    const rest = trimmed.slice(colonIdx + 1).trim();
    while (stack.length > 1 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    const parent = stack[stack.length - 1].obj;
    if (rest === "" || rest.startsWith("#")) {
      parent[key] = {};
      stack.push({ indent, obj: parent[key] });
    } else {
      parent[key] = parseSimpleYamlScalar(rest);
    }
  }
  return root;
}

function dumpYamlValue(val, indent = 0) {
  const pad = " ".repeat(indent);
  if (val === null || val === undefined) return "null";
  if (typeof val === "boolean" || typeof val === "number") return String(val);
  if (typeof val === "string") return JSON.stringify(val);
  if (Array.isArray(val)) return JSON.stringify(val);
  if (typeof val === "object") {
    const entries = Object.entries(val).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return "{}";
    return entries
      .map(([k, v]) => {
        const safeKey = /^[A-Za-z0-9_./-]+$/.test(k) ? k : JSON.stringify(k);
        if (v !== null && typeof v === "object" && !Array.isArray(v)) {
          const inner = dumpYamlValue(v, indent + 2);
          return inner === "{}" ? `${pad}${safeKey}: {}` : `${pad}${safeKey}:\n${inner}`;
        }
        return `${pad}${safeKey}: ${dumpYamlValue(v, indent)}`;
      })
      .join("\n");
  }
  return JSON.stringify(String(val));
}

function recordKeyParts(providerId) {
  if (providerId === "deepseek-account") {
    return {
      credentialKey: "deepseek-account-platform:default",
      recordKey: "deepseek-account-platform/default",
    };
  }
  return {
    credentialKey: `llm-pi-ai:${providerId}`,
    recordKey: `llm-pi-ai/${providerId}`,
  };
}

export class DshOAuthBridge {
  constructor({
    store,
    dshHome = null,
    dshInstallDir = null,
    env = process.env,
    broadcast = null,
  } = {}) {
    this.store = store;
    this.env = env;
    this.dshHome = dshHome ? path.resolve(dshHome) : path.join(store.agentnetHome, "dsh");
    this.dshInstallDir =
      dshInstallDir ||
      env?.[ENV_VARS.DSH_INSTALL_DIR] ||
      DEFAULT_DSH_INSTALL_DIR;
    this.credentialsPath = path.join(this.dshHome, ".credentials.yaml");
    this.broadcast = typeof broadcast === "function" ? broadcast : () => {};
    this._piAiAll = null;
    this._piAiModels = null;
    this._googleUltraMod = null;
    this._yamlMod = null;
    this._activeAttempts = new Map(); // providerId -> attempt
    this._writeQueue = Promise.resolve();
  }

  async init() {
    await ensurePrivateDir(this.dshHome);
    if (!existsSync(this.credentialsPath)) {
      await withFileLock(this.credentialsPath, async () => {
        if (!existsSync(this.credentialsPath)) {
          await this._writeCredentialsDoc({ version: 1, refs: {}, records: {} });
        }
      });
    }
    await this._tryLoadPiAiModules();
  }

  async _tryLoadPiAiModules() {
    if (this._piAiAll) return;
    const piRoot = path.join(this.dshInstallDir, "node_modules", "@earendil-works", "pi-ai", "dist");
    try {
      const yamlPath = path.join(this.dshInstallDir, "node_modules", "js-yaml", "dist", "js-yaml.mjs");
      if (existsSync(yamlPath)) {
        this._yamlMod = await import(pathToFileURL(yamlPath).href);
      }
    } catch {
      this._yamlMod = null;
    }

    try {
      const allPath = path.join(piRoot, "providers", "all.js");
      const modelsPath = path.join(piRoot, "models.js");
      const ultraPath = path.join(piRoot, "providers", "google-ai-ultra.js");
      if (existsSync(allPath)) {
        this._piAiAll = await import(pathToFileURL(allPath).href);
      }
      if (existsSync(modelsPath)) {
        this._piAiModels = await import(pathToFileURL(modelsPath).href);
      }
      if (existsSync(ultraPath)) {
        this._googleUltraMod = await import(pathToFileURL(ultraPath).href);
      }
    } catch {
      // Fall back to static metadata cleanly if @earendil-works/pi-ai is absent
    }
  }

  async _readCredentialsDoc() {
    try {
      const raw = await readFile(this.credentialsPath, "utf8");
      const parsed = this._yamlMod?.load
        ? this._yamlMod.load(raw)
        : parseYamlFallback(raw);
      const doc = parsed && typeof parsed === "object" ? parsed : {};
      return {
        version: 1,
        refs: doc.refs && typeof doc.refs === "object" && !Array.isArray(doc.refs) ? { ...doc.refs } : {},
        records:
          doc.records && typeof doc.records === "object" && !Array.isArray(doc.records)
            ? { ...doc.records }
            : {},
      };
    } catch (err) {
      if (err?.code === "ENOENT") {
        return { version: 1, refs: {}, records: {} };
      }
      throw err;
    }
  }

  async _writeCredentialsDoc(doc) {
    await ensurePrivateDir(this.dshHome);
    const normalized = {
      version: 1,
      refs: doc.refs || {},
      records: doc.records || {},
    };
    const serialized = this._yamlMod?.dump
      ? this._yamlMod.dump(normalized, { lineWidth: 120, noRefs: true })
      : `${dumpYamlValue(normalized, 0)}\n`;
    await writeFileAtomic(this.credentialsPath, serialized, { mode: 0o600 });
    try {
      await chmod(this.credentialsPath, 0o600);
    } catch {}
  }

  async _modifyCredentials(fn) {
    const run = this._writeQueue.then(async () =>
      withFileLock(this.credentialsPath, async () => {
        const current = await this._readCredentialsDoc();
        const next = await fn(current);
        if (next) await this._writeCredentialsDoc(next);
        return next || current;
      }),
    );
    this._writeQueue = run.catch(() => {});
    return run;
  }

  _buildProviderCatalog() {
    const builtinMap = new Map();
    if (this._piAiAll?.builtinProviders) {
      for (const p of this._piAiAll.builtinProviders()) {
        builtinMap.set(p.id, p);
      }
    }

    const entries = [];
    for (const providerId of ACTIVE_PI_AI_OAUTH_PROVIDERS) {
      const liveProv = builtinMap.get(providerId);
      const meta = STATIC_PI_AI_OAUTH_METADATA[providerId];
      const oauthMeta = liveProv?.auth?.oauth;
      const apiKeyMeta = liveProv?.auth?.apiKey;
      const { credentialKey, recordKey } = recordKeyParts(providerId);
      entries.push({
        provider: providerId,
        credential_key: credentialKey,
        record_key: recordKey,
        label: liveProv?.name || meta?.name || providerId,
        is_subscription: Boolean(oauthMeta?.isSubscription ?? meta?.isSubscription),
        oauth_supported: true,
        unserved_oauth: false,
        unserved_oauth_reason: null,
        client_configured: true,
        env_refs: meta?.envRefs || [],
        methods: [
          { id: "oauth", label: oauthMeta?.loginLabel || oauthMeta?.name || meta?.loginLabel || providerId },
          ...(apiKeyMeta || (meta?.envRefs?.length || 0) > 0
            ? [{ id: "api-key", label: apiKeyMeta?.name || `${meta?.name || providerId} API Key` }]
            : []),
        ],
      });
    }

    // google-ai-ultra (uses googleAiUltraProvider(client) when Google OAuth client is supplied)
    const googleClient = this._resolveGoogleClient({});
    const googleProv =
      googleClient && this._googleUltraMod?.googleAiUltraProvider
        ? this._googleUltraMod.googleAiUltraProvider(googleClient)
        : null;
    entries.push({
      provider: "google-ai-ultra",
      credential_key: "llm-pi-ai:google-ai-ultra",
      record_key: "llm-pi-ai/google-ai-ultra",
      label: googleProv?.name || "Google AI Ultra plan",
      is_subscription: true,
      oauth_supported: true,
      unserved_oauth: false,
      unserved_oauth_reason: null,
      client_configured: Boolean(googleClient),
      env_refs: ["GOOGLE_AI_ULTRA_CLIENT_ID", "GOOGLE_AI_ULTRA_CLIENT_SECRET"],
      methods: [{ id: "oauth", label: "Sign in with Google (AI Ultra)" }],
    });

    // deepseek-account
    entries.push({
      provider: "deepseek-account",
      credential_key: "deepseek-account-platform:default",
      record_key: "deepseek-account-platform/default",
      label: "DeepSeek Account",
      is_subscription: true,
      oauth_supported: true,
      unserved_oauth: false,
      unserved_oauth_reason: null,
      client_configured: true,
      env_refs: ["DEEPSEEK_API_KEY"],
      methods: [
        { id: "oauth", label: "Sign in with DeepSeek Account" },
        { id: "api-key", label: "DeepSeek API Key" },
      ],
    });

    // custom gateway: apiconnect
    entries.push({
      provider: "apiconnect",
      credential_key: "llm-pi-ai:apiconnect",
      record_key: "llm-pi-ai/apiconnect",
      label: "API Connect Gateway",
      is_subscription: false,
      oauth_supported: false,
      unserved_oauth: false,
      unserved_oauth_reason: null,
      client_configured: true,
      env_refs: ["APICONNECT_API_KEY"],
      methods: [{ id: "api-key", label: "API Key + Custom Base URL" }],
    });

    // bare openai (explicitly marked UNSERVED_OAUTH matching DSH dsh-llm-pi-ai)
    entries.push({
      provider: "openai",
      credential_key: "llm-pi-ai:openai",
      record_key: "llm-pi-ai/openai",
      label: "OpenAI (API Key)",
      is_subscription: false,
      oauth_supported: false,
      unserved_oauth: true,
      unserved_oauth_reason:
        "Bare openai OAuth is in DSH UNSERVED_OAUTH (requires app getDeviceId); use openai-codex for ChatGPT Plus/Pro OAuth or supply an OpenAI API key.",
      client_configured: false,
      env_refs: ["OPENAI_API_KEY"],
      methods: [{ id: "api-key", label: "OpenAI API Key" }],
    });

    return entries;
  }

  _resolveGoogleClient(input = {}) {
    const clientObj = input?.client && typeof input.client === "object" ? input.client : input;
    const clientId = String(
      clientObj?.clientId ||
        clientObj?.client_id ||
        this.env?.[ENV_VARS.GOOGLE_AI_ULTRA_CLIENT_ID] ||
        "",
    ).trim();
    const clientSecret = String(
      clientObj?.clientSecret ||
        clientObj?.client_secret ||
        this.env?.[ENV_VARS.GOOGLE_AI_ULTRA_CLIENT_SECRET] ||
        "",
    ).trim();
    if (!clientId) return null;
    return { clientId, clientSecret };
  }

  _createPiCredentialStore() {
    const bridge = this;
    return {
      async read(providerId) {
        const doc = await bridge._readCredentialsDoc();
        const { recordKey } = recordKeyParts(providerId);
        const rec = doc.records[recordKey];
        if (!rec) return undefined;
        if (rec.kind === "api-key") {
          return {
            type: "api_key",
            ...(rec.key !== undefined ? { key: rec.key } : {}),
            ...(rec.env !== undefined ? { env: { ...rec.env } } : {}),
          };
        }
        return rec.payload;
      },
      async list() {
        const doc = await bridge._readCredentialsDoc();
        const out = [];
        for (const [k, rec] of Object.entries(doc.records || {})) {
          if (!k.startsWith("llm-pi-ai/")) continue;
          out.push({
            providerId: k.slice("llm-pi-ai/".length),
            type: rec?.kind === "api-key" ? "api_key" : "oauth",
          });
        }
        return out;
      },
      async modify(providerId, mutate) {
        let updatedPi = undefined;
        await bridge._modifyCredentials(async (doc) => {
          const { recordKey } = recordKeyParts(providerId);
          const curRec = doc.records[recordKey];
          const curPi = !curRec
            ? undefined
            : curRec.kind === "api-key"
              ? {
                  type: "api_key",
                  ...(curRec.key !== undefined ? { key: curRec.key } : {}),
                  ...(curRec.env !== undefined ? { env: { ...curRec.env } } : {}),
                }
              : curRec.payload;
          const next = await mutate(curPi);
          if (next === undefined) return null;
          updatedPi = next;
          doc.records[recordKey] =
            next.type === "api_key"
              ? {
                  kind: "api-key",
                  ...(next.key !== undefined ? { key: next.key } : {}),
                  ...(next.env !== undefined ? { env: { ...next.env } } : {}),
                }
              : {
                  kind: "grant",
                  payload: next,
                };
          return doc;
        });
        return updatedPi;
      },
      async delete(providerId) {
        await bridge._modifyCredentials(async (doc) => {
          const { recordKey } = recordKeyParts(providerId);
          delete doc.records[recordKey];
          return doc;
        });
      },
    };
  }

  async _describeEntry(entry, doc) {
    const rec = doc.records?.[entry.record_key] || null;
    let configured = false;
    let authKind = null;
    let source = null;
    let masked = null;
    let extra = {};

    if (rec) {
      configured = true;
      authKind = rec.kind === "api-key" ? "api-key" : "oauth";
      source = "credentials-file";
      if (rec.kind === "api-key") {
        masked = maskSecretValue(rec.key || "");
        if (rec.base_url) extra.base_url = rec.base_url;
        if (rec.api) extra.api = rec.api;
      } else {
        masked = maskSecretValue(rec.payload?.access || rec.payload?.refresh || "oauth-grant");
        if (rec.payload?.expires) extra.expires = rec.payload.expires;
      }
    } else {
      for (const refName of entry.env_refs || []) {
        const storedRef = doc.refs?.[refName];
        const envVal = storedRef || this.env?.[refName];
        if (envVal && String(envVal).trim()) {
          configured = true;
          authKind = refName.includes("OAUTH") ? "oauth" : "api-key";
          source = storedRef ? "credentials-ref" : `env:${refName}`;
          masked = maskSecretValue(envVal);
          break;
        }
      }
    }

    const attempt = this._activeAttempts.get(entry.provider) || null;
    return {
      ...entry,
      configured,
      auth_kind: authKind,
      source,
      masked,
      ...extra,
      in_flight: Boolean(attempt && attempt.status === "in_flight"),
      active_attempt: attempt
        ? {
            attempt_id: attempt.attempt_id,
            method: attempt.method,
            status: attempt.status,
            notices: [...attempt.notices],
            pending_prompt: attempt.pending_prompt ? { ...attempt.pending_prompt } : null,
            error: attempt.error || null,
          }
        : null,
    };
  }

  async listFlows() {
    await this._tryLoadPiAiModules();
    const doc = await this._readCredentialsDoc();
    const catalog = this._buildProviderCatalog();
    const flows = [];
    for (const entry of catalog) {
      flows.push(await this._describeEntry(entry, doc));
    }
    return {
      ok: true,
      dsh_home: this.dshHome,
      credentials_path: this.credentialsPath,
      pi_ai_loaded: Boolean(this._piAiAll && this._googleUltraMod),
      unserved_oauth: [...UNSERVED_OAUTH_PROVIDERS],
      flows,
      count: flows.length,
    };
  }

  async getFlow(providerId) {
    const clean = String(providerId || "").trim().toLowerCase();
    const all = await this.listFlows();
    return all.flows.find((f) => f.provider === clean) || null;
  }

  async hasLiveCredential(providerId) {
    const flow = await this.getFlow(providerId);
    return Boolean(flow?.configured);
  }

  async handleFlowAction(providerId, body = {}) {
    await this._tryLoadPiAiModules();
    const cleanId = String(providerId || "").trim().toLowerCase();
    const catalog = this._buildProviderCatalog();
    const entry = catalog.find((item) => item.provider === cleanId);
    if (!entry) {
      throw createHttpError(404, `Unknown auth provider "${providerId}".`, {
        code: "NotFound",
      });
    }

    const action = String(body.action || "start").trim().toLowerCase();

    if (action === "logout" || action === "revoke" || action === "delete") {
      const existing = this._activeAttempts.get(cleanId);
      if (existing) {
        existing.controller.abort();
        this._activeAttempts.delete(cleanId);
      }
      await this._modifyCredentials(async (doc) => {
        delete doc.records[entry.record_key];
        for (const refName of entry.env_refs || []) {
          delete doc.refs[refName];
        }
        return doc;
      });
      const updated = await this.getFlow(cleanId);
      this.broadcast({
        type: "auth.flow.updated",
        provider: cleanId,
        action: "logout",
        configured: false,
        timestamp: new Date().toISOString(),
      });
      return { ok: true, status: "revoked", provider: cleanId, flow: updated };
    }

    if (action === "cancel") {
      const existing = this._activeAttempts.get(cleanId);
      if (existing) {
        existing.status = "cancelled";
        existing.controller.abort();
        if (existing.rejectPrompt) {
          existing.rejectPrompt(new Error("Authorization cancelled"));
        }
        this._activeAttempts.delete(cleanId);
      }
      const updated = await this.getFlow(cleanId);
      this.broadcast({
        type: "auth.flow.updated",
        provider: cleanId,
        action: "cancel",
        timestamp: new Date().toISOString(),
      });
      return { ok: true, status: "cancelled", provider: cleanId, flow: updated };
    }

    if (action === "respond") {
      const attempt = this._activeAttempts.get(cleanId);
      if (!attempt || attempt.status !== "in_flight") {
        throw createHttpError(404, `No in-flight authorization attempt for "${cleanId}".`, {
          code: "NoActiveAuthFlow",
        });
      }
      const answer = String(body.answer ?? body.code ?? body.value ?? "").trim();
      if (!answer) {
        throw createHttpError(400, "Missing prompt response answer/code.", {
          code: "InvalidAuthPromptResponse",
        });
      }
      if (attempt.resolvePrompt) {
        const resolver = attempt.resolvePrompt;
        attempt.resolvePrompt = null;
        attempt.rejectPrompt = null;
        attempt.pending_prompt = null;
        resolver(answer);
      }
      await attempt.completionPromise.catch(() => {});
      const updated = await this.getFlow(cleanId);
      return {
        ok: true,
        status: updated?.configured ? "authorized" : attempt.status,
        provider: cleanId,
        flow: updated,
      };
    }

    // Start authorization flow (oauth or api-key)
    const defaultMethod = entry.methods[0]?.id || "api-key";
    const method = String(body.method || defaultMethod).trim().toLowerCase();

    if (method === "oauth" && UNSERVED_OAUTH_PROVIDERS.has(cleanId)) {
      throw createHttpError(
        400,
        entry.unserved_oauth_reason ||
          `OAuth login for "${cleanId}" is unserved by DSH (UNSERVED_OAUTH). Use openai-codex or api-key.`,
        { code: "OAuthProviderUnserved" },
      );
    }

    if (!entry.methods.some((m) => m.id === method)) {
      throw createHttpError(
        400,
        `Provider "${cleanId}" does not offer method "${method}". Available: ${entry.methods.map((m) => m.id).join(", ")}.`,
        { code: "BadRequest" },
      );
    }

    // API key / Gateway commit path
    if (method === "api-key") {
      const apiKey = String(body.api_key || body.key || "").trim();
      if (!apiKey) {
        throw createHttpError(400, `Provider "${cleanId}" api-key method requires non-empty api_key.`, {
          code: "BadRequest",
        });
      }
      const baseUrl = body.base_url ? String(body.base_url).trim() : undefined;
      const apiProto = body.api ? String(body.api).trim() : undefined;
      await this._modifyCredentials(async (doc) => {
        doc.records[entry.record_key] = {
          kind: "api-key",
          key: apiKey,
          ...(baseUrl ? { base_url: baseUrl } : {}),
          ...(apiProto ? { api: apiProto } : {}),
        };
        if (entry.env_refs?.[0] && cleanId !== "apiconnect") {
          doc.refs[entry.env_refs[0]] = apiKey;
        }
        return doc;
      });
      const updated = await this.getFlow(cleanId);
      this.broadcast({
        type: "auth.flow.updated",
        provider: cleanId,
        status: "authorized",
        timestamp: new Date().toISOString(),
      });
      return {
        ok: true,
        status: "authorized",
        provider: cleanId,
        credential_key: entry.credential_key,
        flow: updated,
      };
    }

    // Google AI Ultra client check & provider construction via pi-ai googleAiUltraProvider(client)
    let googleProviderInstance = null;
    if (cleanId === "google-ai-ultra") {
      const googleClient = this._resolveGoogleClient(body);
      if (!googleClient) {
        throw createHttpError(
          400,
          "google-ai-ultra requires a Google Desktop OAuth client (GOOGLE_AI_ULTRA_CLIENT_ID or request client.clientId).",
          { code: "GoogleClientRequired" },
        );
      }
      if (this._googleUltraMod?.googleAiUltraProvider) {
        googleProviderInstance = this._googleUltraMod.googleAiUltraProvider(googleClient);
      }
    }

    if (this._activeAttempts.has(cleanId)) {
      const active = this._activeAttempts.get(cleanId);
      if (active.status === "in_flight") {
        return {
          ok: true,
          status: "in_flight",
          attempt_id: active.attempt_id,
          provider: cleanId,
          notices: [...active.notices],
          pending_prompt: active.pending_prompt,
          flow: await this.getFlow(cleanId),
        };
      }
    }

    const controller = new AbortController();
    const attemptId = `auth_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
    const attempt = {
      attempt_id: attemptId,
      provider: cleanId,
      method,
      status: "in_flight",
      controller,
      notices: [],
      pending_prompt: null,
      resolvePrompt: null,
      rejectPrompt: null,
      error: null,
      completionPromise: null,
    };
    this._activeAttempts.set(cleanId, attempt);

    let notifyFirstWaiter = null;
    const firstSignalPromise = new Promise((resolve) => {
      notifyFirstWaiter = resolve;
    });

    const recordNotice = (notice) => {
      attempt.notices.push({ ...notice, at: new Date().toISOString() });
      this.broadcast({
        type: "auth.flow.notice",
        provider: cleanId,
        attempt_id: attemptId,
        notice,
        timestamp: new Date().toISOString(),
      });
      notifyFirstWaiter?.();
    };

    const askPrompt = (promptSpec) => {
      attempt.pending_prompt = {
        kind: promptSpec.kind || "text",
        message: promptSpec.message || "Enter authorization code",
        placeholder: promptSpec.placeholder || null,
        options: promptSpec.options || null,
      };
      this.broadcast({
        type: "auth.flow.prompt",
        provider: cleanId,
        attempt_id: attemptId,
        prompt: attempt.pending_prompt,
        timestamp: new Date().toISOString(),
      });
      notifyFirstWaiter?.();
      return new Promise((resolve, reject) => {
        attempt.resolvePrompt = resolve;
        attempt.rejectPrompt = reject;
        promptSpec.signal?.addEventListener("abort", () => {
          reject(new Error("Prompt aborted"));
        }, { once: true });
      });
    };

    const runInteractiveFlow = async () => {
      try {
        if (body.simulate === true || !this._piAiModels?.createModels) {
          const fakeCode = `DSH-${randomBytes(2).toString("hex").toUpperCase()}-${randomBytes(2).toString("hex").toUpperCase()}`;
          recordNotice({
            type: "device_code",
            message: `Authorize ${entry.label} via AgentNet Brain OAuth bridge.`,
            url: `https://auth.example.invalid/oauth/${cleanId}`,
            code: fakeCode,
          });
          const answer = await askPrompt({
            kind: "text",
            message: `Paste authorization code for ${entry.label} (or submit ${fakeCode}):`,
            placeholder: fakeCode,
            signal: controller.signal,
          });
          await this._modifyCredentials(async (doc) => {
            doc.records[entry.record_key] = {
              kind: "grant",
              payload: {
                type: "oauth",
                provider: cleanId,
                access: `oat_${cleanId}_${randomBytes(12).toString("hex")}`,
                refresh: `ort_${cleanId}_${randomBytes(12).toString("hex")}`,
                expires: Date.now() + 3600_000,
                verified_code: answer,
                ...(googleProviderInstance ? { provider_id: googleProviderInstance.id } : {}),
              },
            };
            return doc;
          });
          attempt.status = "authorized";
        } else {
          const credStore = this._createPiCredentialStore();
          const models = this._piAiModels.createModels({
            credentials: credStore,
            auth: {
              env: async (name) => {
                const doc = await this._readCredentialsDoc();
                return doc.refs?.[name] ?? this.env?.[name];
              },
              fileExists: async (p) => {
                const expanded = p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
                return existsSync(expanded);
              },
            },
          });

          const targetProvider =
            googleProviderInstance ||
            this._piAiAll?.builtinProviders?.().find((p) => p.id === cleanId);
          if (!targetProvider) {
            throw new Error(`Provider "${cleanId}" is unavailable in pi-ai catalog.`);
          }
          models.setProvider(targetProvider);

          await models.login(cleanId, "oauth", {
            signal: controller.signal,
            notify: (event) => {
              if (event.type === "device_code") {
                recordNotice({
                  type: "device_code",
                  message: "Enter this code on the verification page to finish signing in.",
                  url: event.verificationUri,
                  code: event.userCode,
                });
              } else if (event.type === "auth_url") {
                recordNotice({
                  type: "auth_url",
                  message: event.instructions || "Open this URL to continue signing in.",
                  url: event.url,
                });
              } else {
                recordNotice({
                  type: event.type || "info",
                  message: event.message || "Signing in...",
                  ...(event.links?.[0]?.url ? { url: event.links[0].url } : {}),
                });
              }
            },
            prompt: (p) =>
              askPrompt({
                kind: p.type === "select" ? "select" : p.type === "secret" ? "secret" : "text",
                message: p.message,
                placeholder: p.placeholder,
                options: p.options,
                signal: p.signal,
              }),
          });
          attempt.status = "authorized";
        }
      } catch (err) {
        if (controller.signal.aborted) {
          attempt.status = "cancelled";
        } else {
          attempt.status = "failed";
          attempt.error = err?.message || String(err);
        }
      } finally {
        notifyFirstWaiter?.();
        if (attempt.status !== "in_flight") {
          this.broadcast({
            type: "auth.flow.updated",
            provider: cleanId,
            status: attempt.status,
            timestamp: new Date().toISOString(),
          });
        }
      }
    };

    attempt.completionPromise = runInteractiveFlow();

    await Promise.race([
      firstSignalPromise,
      attempt.completionPromise,
      new Promise((r) => setTimeout(r, 600)),
    ]);

    const flow = await this.getFlow(cleanId);
    return {
      ok: attempt.status !== "failed",
      status: attempt.status,
      attempt_id: attemptId,
      provider: cleanId,
      credential_key: entry.credential_key,
      google_provider_wired: Boolean(googleProviderInstance),
      notices: [...attempt.notices],
      pending_prompt: attempt.pending_prompt,
      ...(attempt.error ? { error: attempt.error } : {}),
      flow,
    };
  }
}
