import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, open, readFile, stat, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  DEFAULT_ROLE_SLOTS,
  ENV_VARS,
  POSIX_ENV_VAR_RE,
  REASONING_EFFORTS,
  SWITCHBOARD_PRESETS,
  SWITCHBOARD_PROTOCOLS,
  SWITCHBOARD_ROLES,
  deriveProviderApiKeyEnv,
  maskCredentialSecret,
  normalizeProviderId,
  validateApiKeyFormat,
} from "../../../protocol/src/index.mjs";
import {
  createHttpError,
  ensurePrivateDir,
  readJsonIfExists,
  writeFileAtomic,
  writeJsonAtomic,
} from "../router/router-store.mjs";

export const DEFAULT_DSH_INSTALL_DIR = "/opt/homebrew/lib/node_modules/@deepseek-ai/dsh";

export const KNOWN_BUILTIN_PROVIDERS = new Set([
  "deepseek",
  "deepseek-official",
  "deepseek-account",
  "openai-codex",
  "anthropic",
  "google-ai-ultra",
  "github-copilot",
  "kimi-coding",
  "xai",
  "openrouter",
  "meta",
  "radius",
  "apiconnect",
  "openai",
]);

const VALID_INPUT_MODALITIES = new Set(["text", "image"]);
const VALID_REASONING_SET = new Set(REASONING_EFFORTS);
const PRESET_MAP = new Map(SWITCHBOARD_PRESETS.map((p) => [p.id, p]));

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export async function withFileLock(targetPath, fn, { waitMs = 15_000 } = {}) {
  const resolved = path.resolve(targetPath);
  const dir = path.dirname(resolved);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lockPath = `${resolved}.lock`;
  const deadline = Date.now() + Math.max(500, Number(waitMs) || 15_000);
  let acquired = false;

  while (!acquired) {
    try {
      const fh = await open(lockPath, "wx", 0o600);
      try {
        await fh.writeFile(`${process.pid}\n`, "utf8");
      } finally {
        await fh.close();
      }
      acquired = true;
    } catch (err) {
      if (err?.code !== "EEXIST" && err?.code !== "EPERM") {
        throw err;
      }
      let stale = false;
      try {
        const rawPid = await readFile(lockPath, "utf8");
        if (/^\d+\s*$/.test(rawPid)) {
          const holderPid = Number(rawPid.trim());
          if (!isPidAlive(holderPid)) {
            stale = true;
          }
        }
      } catch (readErr) {
        if (readErr?.code === "ENOENT") continue;
      }
      if (stale) {
        await unlink(lockPath).catch(() => {});
        continue;
      }
      if (Date.now() >= deadline) {
        throw createHttpError(409, `Timed out waiting for lock on ${path.basename(resolved)}.`, {
          code: "Conflict",
        });
      }
      const jitter = 15 + Math.floor(Math.random() * 25);
      await new Promise((r) => setTimeout(r, jitter));
    }
  }

  try {
    return await fn();
  } finally {
    await unlink(lockPath).catch(() => {});
  }
}

function scrubSecretFromText(text, secret) {
  let out = String(text ?? "");
  if (secret && secret.length >= 4) {
    out = out.split(secret).join("[REDACTED]");
  }
  return out;
}

function normalizeBaseUrl(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) {
    throw createHttpError(400, "baseURL is required.", { code: "InvalidProviderProfile" });
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw createHttpError(400, `Invalid baseURL "${trimmed}": expected a valid http(s):// URL.`, {
      code: "InvalidProviderProfile",
    });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw createHttpError(400, `Invalid baseURL protocol "${parsed.protocol}": must be http: or https:.`, {
      code: "InvalidProviderProfile",
    });
  }
  return trimmed.replace(/\/+$/, "");
}

function validateHeadersObject(rawHeaders, providerId) {
  if (rawHeaders === undefined || rawHeaders === null) return undefined;
  if (typeof rawHeaders !== "object" || Array.isArray(rawHeaders)) {
    throw createHttpError(400, `Provider "${providerId}" headers must be an object.`, {
      code: "InvalidProviderProfile",
    });
  }
  const clean = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    const key = String(k ?? "").trim();
    if (!key) continue;
    const val = String(v ?? "");
    try {
      new Headers([[key, val]]);
    } catch {
      throw createHttpError(
        400,
        `Provider "${providerId}" header "${key}" is invalid for HTTP Fetch.`,
        { code: "InvalidProviderProfile" },
      );
    }
    clean[key] = val;
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

function normalizeModelEntry(entry, providerId, idx) {
  if (typeof entry === "string") {
    const id = entry.trim();
    if (!id) {
      throw createHttpError(400, `Provider "${providerId}" models[${idx}] cannot be empty.`, {
        code: "InvalidProviderProfile",
      });
    }
    return { id, name: id };
  }
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw createHttpError(400, `Provider "${providerId}" models[${idx}] must be an object or string.`, {
      code: "InvalidProviderProfile",
    });
  }
  const id = String(entry.id ?? "").trim();
  if (!id) {
    throw createHttpError(400, `Provider "${providerId}" models[${idx}].id is required.`, {
      code: "InvalidProviderProfile",
    });
  }
  const out = { id };
  if (entry.name !== undefined && entry.name !== null && String(entry.name).trim()) {
    out.name = String(entry.name).trim();
  }
  if (entry.contextWindow !== undefined && entry.contextWindow !== null && entry.contextWindow !== "") {
    const cw = Number(entry.contextWindow);
    if (!Number.isSafeInteger(cw) || cw <= 0) {
      throw createHttpError(
        400,
        `Provider "${providerId}" model "${id}" contextWindow must be a positive integer.`,
        { code: "InvalidProviderProfile" },
      );
    }
    out.contextWindow = cw;
  }
  if (entry.maxTokens !== undefined && entry.maxTokens !== null && entry.maxTokens !== "") {
    const mt = Number(entry.maxTokens);
    if (!Number.isSafeInteger(mt) || mt <= 0) {
      throw createHttpError(
        400,
        `Provider "${providerId}" model "${id}" maxTokens must be a positive integer.`,
        { code: "InvalidProviderProfile" },
      );
    }
    out.maxTokens = mt;
  }
  if (entry.input !== undefined && entry.input !== null) {
    if (!Array.isArray(entry.input) || entry.input.length === 0) {
      throw createHttpError(
        400,
        `Provider "${providerId}" model "${id}" input must be a non-empty array of modalities.`,
        { code: "InvalidProviderProfile" },
      );
    }
    const cleanInput = [];
    for (const mod of entry.input) {
      const m = String(mod ?? "").trim();
      if (!VALID_INPUT_MODALITIES.has(m)) {
        throw createHttpError(
          400,
          `Provider "${providerId}" model "${id}" has unsupported modality "${m}".`,
          { code: "InvalidProviderProfile" },
        );
      }
      if (!cleanInput.includes(m)) cleanInput.push(m);
    }
    out.input = cleanInput;
  }
  if (entry.reasoningEfforts !== undefined) {
    if (entry.reasoningEfforts === false) {
      out.reasoningEfforts = false;
    } else if (entry.reasoningEfforts && typeof entry.reasoningEfforts === "object" && !Array.isArray(entry.reasoningEfforts)) {
      const cleanEfforts = {};
      for (const [k, v] of Object.entries(entry.reasoningEfforts)) {
        if (!VALID_REASONING_SET.has(k)) {
          throw createHttpError(
            400,
            `Provider "${providerId}" model "${id}" has unknown reasoningEffort level "${k}".`,
            { code: "InvalidProviderProfile" },
          );
        }
        if (v === null || v === undefined) {
          if (k !== "off") {
            throw createHttpError(
              400,
              `Provider "${providerId}" model "${id}" reasoningEffort "${k}" requires a non-empty wire value.`,
              { code: "InvalidProviderProfile" },
            );
          }
          cleanEfforts[k] = null;
        } else if (typeof v === "string" && v.trim()) {
          cleanEfforts[k] = v.trim();
        } else {
          throw createHttpError(
            400,
            `Provider "${providerId}" model "${id}" reasoningEffort "${k}" value must be a string.`,
            { code: "InvalidProviderProfile" },
          );
        }
      }
      if (Object.keys(cleanEfforts).length > 0) {
        out.reasoningEfforts = cleanEfforts;
      }
    } else if (entry.reasoningEfforts !== null) {
      throw createHttpError(
        400,
        `Provider "${providerId}" model "${id}" reasoningEfforts must be false or an object.`,
        { code: "InvalidProviderProfile" },
      );
    }
  }
  return out;
}

function parseSimpleYamlScalarFallback(raw) {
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

function dumpYamlValueFallback(val, indent = 0) {
  const pad = " ".repeat(indent);
  if (val === null || val === undefined) return "null";
  if (typeof val === "boolean" || typeof val === "number") return String(val);
  if (typeof val === "string") return JSON.stringify(val);
  if (Array.isArray(val)) {
    if (val.length === 0) return "[]";
    return val
      .map((item) => {
        if (item !== null && typeof item === "object" && !Array.isArray(item)) {
          const entries = Object.entries(item).filter(([, v]) => v !== undefined);
          if (entries.length === 0) return `${pad}- {}`;
          const [firstKey, firstVal] = entries[0];
          const firstSafeKey = /^[A-Za-z0-9_./-]+$/.test(firstKey) ? firstKey : JSON.stringify(firstKey);
          const firstLine =
            firstVal !== null && typeof firstVal === "object"
              ? `${pad}- ${firstSafeKey}:\n${dumpYamlValueFallback(firstVal, indent + 4)}`
              : `${pad}- ${firstSafeKey}: ${dumpYamlValueFallback(firstVal, indent + 2)}`;
          const rest = entries
            .slice(1)
            .map(([k, v]) => {
              const sk = /^[A-Za-z0-9_./-]+$/.test(k) ? k : JSON.stringify(k);
              if (v !== null && typeof v === "object") {
                const sub = dumpYamlValueFallback(v, indent + 4);
                return sub === "{}" || sub === "[]"
                  ? `${pad}  ${sk}: ${sub}`
                  : `${pad}  ${sk}:\n${sub}`;
              }
              return `${pad}  ${sk}: ${dumpYamlValueFallback(v, indent + 2)}`;
            })
            .join("\n");
          return rest ? `${firstLine}\n${rest}` : firstLine;
        }
        return `${pad}- ${dumpYamlValueFallback(item, indent + 2)}`;
      })
      .join("\n");
  }
  if (typeof val === "object") {
    const entries = Object.entries(val).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return "{}";
    return entries
      .map(([k, v]) => {
        const safeKey = /^[A-Za-z0-9_./-]+$/.test(k) ? k : JSON.stringify(k);
        if (v !== null && typeof v === "object") {
          const inner = dumpYamlValueFallback(v, indent + 2);
          return inner === "{}" || inner === "[]"
            ? `${pad}${safeKey}: ${inner}`
            : `${pad}${safeKey}:\n${inner}`;
        }
        return `${pad}${safeKey}: ${dumpYamlValueFallback(v, indent)}`;
      })
      .join("\n");
  }
  return JSON.stringify(String(val));
}

function parseCredentialsFallback(raw) {
  const lines = String(raw || "").split(/\r?\n/);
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
      parent[key] = parseSimpleYamlScalarFallback(rest);
    }
  }
  return root;
}

function buildProbeRequestSpec({ api, baseURL, model, apiKey, headers = {} }) {
  const base = normalizeBaseUrl(baseURL);
  const customHeaders = headers && typeof headers === "object" ? { ...headers } : {};
  const commonHeaders = {
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    ...customHeaders,
  };

  if (api === "openai-responses") {
    return {
      endpoint: `${base}/responses`,
      headers: {
        ...commonHeaders,
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        input: "ping",
        max_output_tokens: 16,
        stream: true,
        store: false,
      }),
    };
  }

  if (api === "openai-completions") {
    return {
      endpoint: `${base}/chat/completions`,
      headers: {
        ...commonHeaders,
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 16,
        stream: true,
      }),
    };
  }

  if (api === "anthropic-messages") {
    const endpoint = /\/v1$/i.test(base) ? `${base}/messages` : `${base}/v1/messages`;
    return {
      endpoint,
      headers: {
        ...commonHeaders,
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 16,
        stream: true,
      }),
    };
  }

  if (api === "google-generative-ai") {
    return {
      endpoint: `${base}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
      headers: {
        ...commonHeaders,
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: "ping" }] }],
        generationConfig: { maxOutputTokens: 16 },
      }),
    };
  }

  throw createHttpError(400, `Unsupported probe protocol "${api}".`, {
    code: "InvalidProviderProfile",
  });
}

function extractSseErrorMessage(parsed) {
  if (!parsed || typeof parsed !== "object") return null;
  if (parsed.error) {
    if (typeof parsed.error === "string") return parsed.error;
    return parsed.error.message || parsed.error.type || JSON.stringify(parsed.error);
  }
  if (parsed.type === "response.failed" || parsed.response?.error) {
    const respErr = parsed.response?.error;
    if (typeof respErr === "string") return respErr;
    if (respErr && typeof respErr === "object") {
      return respErr.message || respErr.code || respErr.type || JSON.stringify(respErr);
    }
    return parsed.message || "response.failed";
  }
  if (parsed.type === "error") {
    return parsed.message || JSON.stringify(parsed);
  }
  return null;
}

export class DshSwitchboard {
  constructor({
    dshHome = null,
    dshInstallDir = null,
    env = process.env,
    oauthBridge = null,
    dshKernel = null,
    superAgentRegistry = null,
    workerPool = null,
    broadcast = null,
  } = {}) {
    this.env = env || process.env;
    const rawDshHome = dshHome || this.env?.[ENV_VARS.DSH_HOME] || this.env?.DSH_HOME || "";
    this.dshHome = rawDshHome
      ? path.resolve(String(rawDshHome))
      : path.join(os.homedir(), ".dsh");
    this.dshInstallDir =
      dshInstallDir ||
      this.env?.[ENV_VARS.DSH_INSTALL_DIR] ||
      DEFAULT_DSH_INSTALL_DIR;
    this.credentialsPath = path.join(this.dshHome, ".credentials.yaml");
    this.patchPath = path.join(this.dshHome, "agentnet-providers.patch.yml");
    this.metaPath = path.join(this.dshHome, "agentnet-switchboard.meta.json");
    this.oauthBridge = oauthBridge;
    this.dshKernel = dshKernel;
    this.superAgentRegistry = superAgentRegistry;
    this.workerPool = workerPool;
    this.broadcast = typeof broadcast === "function" ? broadcast : () => {};

    this._yamlMod = null;
    this._dshPiAiMod = null;
    this._modulesLoaded = false;

    this._revision = 0;
    this._providers = new Map();
    this._providerMeta = new Map();
    this._roles = structuredClone(DEFAULT_ROLE_SLOTS);
    this._opQueue = Promise.resolve();
  }

  async _loadDshModules() {
    if (this._modulesLoaded) return;
    this._modulesLoaded = true;
    try {
      const yamlPath = path.join(this.dshInstallDir, "node_modules", "yaml", "dist", "index.js");
      if (existsSync(yamlPath)) {
        this._yamlMod = await import(pathToFileURL(yamlPath).href);
      }
    } catch {
      this._yamlMod = null;
    }
    try {
      const piAiAdapterPath = path.join(
        this.dshInstallDir,
        "node_modules",
        "@deepseek-ai",
        "dsh-llm-pi-ai",
        "lib",
        "index.js",
      );
      if (existsSync(piAiAdapterPath)) {
        this._dshPiAiMod = await import(pathToFileURL(piAiAdapterPath).href);
      }
    } catch {
      this._dshPiAiMod = null;
    }
  }

  async init() {
    await this._loadDshModules();
    await this._loadFromDisk();
    this._syncKernel();
    if (this._revision > 0 || existsSync(this.patchPath)) {
      await this.superAgentRegistry?.syncSwitchboardRoles?.(this.getRoles(), {
        changedRoles: SWITCHBOARD_ROLES,
      });
    }
  }

  _syncKernel() {
    if (typeof this.dshKernel?.syncSwitchboardState === "function") {
      const providersObj = {};
      for (const [id, prof] of this._providers.entries()) {
        providersObj[id] = structuredClone(prof);
      }
      this.dshKernel.syncSwitchboardState({
        roles: this.getRoles(),
        providers: providersObj,
        providerPatchPath: existsSync(this.patchPath) ? this.patchPath : null,
        dshHome: this.dshHome,
      });
    }
  }

  _enqueue(fn) {
    const run = this._opQueue.then(fn);
    this._opQueue = run.catch(() => {});
    return run;
  }

  async _loadFromDisk() {
    this._providers.clear();
    this._providerMeta.clear();
    this._roles = structuredClone(DEFAULT_ROLE_SLOTS);
    this._revision = 0;

    if (existsSync(this.patchPath)) {
      try {
        const rawPatch = await readFile(this.patchPath, "utf8");
        const parsed = this._parseYaml(rawPatch);
        if (Array.isArray(parsed)) {
          for (const entry of parsed) {
            if (!entry || typeof entry !== "object") continue;
            if (entry.id === "llm-pi-ai" && entry.config?.providers && typeof entry.config.providers === "object") {
              for (const [pid, prof] of Object.entries(entry.config.providers)) {
                const cleanId = normalizeProviderId(pid);
                if (!cleanId || !prof || typeof prof !== "object") continue;
                this._providers.set(cleanId, structuredClone(prof));
              }
            } else if (entry.id === "agent-default-model" && entry.config?.provider && entry.config?.model) {
              this._roles.lead = {
                provider: String(entry.config.provider),
                model: String(entry.config.model),
                reasoningEffort: entry.config.reasoningEffort ? String(entry.config.reasoningEffort) : null,
              };
            } else if (
              entry.id === "tool-subagent" &&
              entry.config?.agentOptions?.provider &&
              entry.config?.agentOptions?.model
            ) {
              this._roles.partner = {
                provider: String(entry.config.agentOptions.provider),
                model: String(entry.config.agentOptions.model),
                reasoningEffort: entry.config.agentOptions.reasoningEffort
                  ? String(entry.config.agentOptions.reasoningEffort)
                  : null,
              };
            }
          }
        }
      } catch {
        // Keep defaults if patch file on disk cannot be parsed
      }
    }

    const meta = await readJsonIfExists(this.metaPath);
    if (meta && typeof meta === "object") {
      if (Number.isInteger(meta.revision) && meta.revision >= 0) {
        this._revision = meta.revision;
      }
      if (meta.roles?.watchdog?.provider && meta.roles?.watchdog?.model) {
        this._roles.watchdog = {
          provider: String(meta.roles.watchdog.provider),
          model: String(meta.roles.watchdog.model),
          reasoningEffort: meta.roles.watchdog.reasoningEffort
            ? String(meta.roles.watchdog.reasoningEffort)
            : null,
        };
      }
      if (meta.providers && typeof meta.providers === "object") {
        for (const [pid, pmeta] of Object.entries(meta.providers)) {
          const cleanId = normalizeProviderId(pid);
          if (!cleanId || !pmeta || typeof pmeta !== "object") continue;
          this._providerMeta.set(cleanId, structuredClone(pmeta));
        }
      }
    }
  }

  _parseYaml(raw) {
    const text = String(raw ?? "");
    if (!text.trim()) return null;
    if (this._yamlMod?.parseDocument) {
      const doc = this._yamlMod.parseDocument(text, { prettyErrors: true, uniqueKeys: true });
      if (doc.errors?.length > 0) {
        const first = doc.errors[0];
        const pos = first.linePos?.[0];
        throw new Error(
          `Invalid YAML document (${first.code || "YAML_ERROR"}${pos ? ` at line ${pos.line}, col ${pos.col}` : ""})`,
        );
      }
      return doc.toJS();
    }
    return parseCredentialsFallback(text);
  }

  _stringifyYaml(value) {
    if (this._yamlMod?.stringify) {
      return this._yamlMod.stringify(value, { lineWidth: 120 });
    }
    return `${dumpYamlValueFallback(value, 0)}\n`;
  }

  async _readCredentialsSnapshot() {
    let raw = "";
    try {
      raw = await readFile(this.credentialsPath, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") {
        return { version: 1, refs: {}, records: {} };
      }
      throw err;
    }
    if (!raw.trim()) {
      return { version: 1, refs: {}, records: {} };
    }
    const parsed = this._parseYaml(raw);
    const obj = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    return {
      version: 1,
      refs: obj.refs && typeof obj.refs === "object" && !Array.isArray(obj.refs) ? { ...obj.refs } : {},
      records:
        obj.records && typeof obj.records === "object" && !Array.isArray(obj.records)
          ? { ...obj.records }
          : {},
    };
  }

  async _mutateCredentialsFile(mutator) {
    await ensurePrivateDir(this.dshHome);
    return withFileLock(this.credentialsPath, async () => {
      let existingRaw = "";
      try {
        existingRaw = await readFile(this.credentialsPath, "utf8");
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
      }

      if (this._yamlMod?.parseDocument && this._yamlMod?.Document) {
        const doc = existingRaw.trim()
          ? this._yamlMod.parseDocument(existingRaw, { prettyErrors: true, uniqueKeys: true, intAsBigInt: true })
          : new this._yamlMod.Document({});
        if (doc.errors?.length > 0) {
          const first = doc.errors[0];
          throw createHttpError(
            500,
            `Refusing to overwrite unreadable .credentials.yaml (${first.code || "YAML_ERROR"}).`,
            { code: "InternalError" },
          );
        }
        doc.setIn(["version"], 1);
        const changed = await mutator({
          setRef: (refName, secret) => {
            const refsNode = doc.getIn(["refs"], true);
            if (!this._yamlMod.isMap?.(refsNode)) {
              doc.setIn(["refs"], doc.createNode({}));
            }
            doc.setIn(["refs", refName], secret);
            return true;
          },
          deleteRef: (refName) => {
            const refsNode = doc.getIn(["refs"], true);
            if (this._yamlMod.isMap?.(refsNode) && doc.hasIn(["refs", refName])) {
              doc.deleteIn(["refs", refName]);
              return true;
            }
            return false;
          },
        });
        if (changed === false) return;
        const rendered = doc.toString();
        const finalYaml = rendered.endsWith("\n") ? rendered : `${rendered}\n`;
        await writeFileAtomic(this.credentialsPath, finalYaml, { mode: 0o600 });
        await chmod(this.credentialsPath, 0o600).catch(() => {});
        return;
      }

      const snap = await this._readCredentialsSnapshot();
      const changed = await mutator({
        setRef: (refName, secret) => {
          snap.refs[refName] = secret;
          return true;
        },
        deleteRef: (refName) => {
          if (Object.hasOwn(snap.refs, refName)) {
            delete snap.refs[refName];
            return true;
          }
          return false;
        },
      });
      if (changed === false) return;
      const finalYaml = `${dumpYamlValueFallback({ version: 1, refs: snap.refs, records: snap.records }, 0)}\n`;
      await writeFileAtomic(this.credentialsPath, finalYaml, { mode: 0o600 });
      await chmod(this.credentialsPath, 0o600).catch(() => {});
    });
  }

  _describeCredentialRef(apiKeyEnv, credsSnapshot) {
    const cleanRef = String(apiKeyEnv || "").trim();
    if (!cleanRef) {
      return {
        apiKeyEnv: null,
        configured: false,
        source: "unset",
        writable: true,
      };
    }
    const fromFile = credsSnapshot?.refs?.[cleanRef];
    if (typeof fromFile === "string" && fromFile.length > 0) {
      return {
        apiKeyEnv: cleanRef,
        configured: true,
        masked: maskCredentialSecret(fromFile),
        source: "file",
        writable: true,
      };
    }
    const fromEnv = this.env?.[cleanRef];
    if (typeof fromEnv === "string" && fromEnv.length > 0) {
      return {
        apiKeyEnv: cleanRef,
        configured: true,
        masked: maskCredentialSecret(fromEnv),
        source: "env",
        writable: true,
      };
    }
    return {
      apiKeyEnv: cleanRef,
      configured: false,
      source: "unset",
      writable: true,
    };
  }

  _resolveRawCredential(apiKeyEnv, providerId, credsSnapshot) {
    const cleanRef = String(apiKeyEnv || "").trim();
    if (cleanRef) {
      const fromFile = credsSnapshot?.refs?.[cleanRef];
      if (typeof fromFile === "string" && fromFile.length > 0) {
        return { key: fromFile, source: "file" };
      }
      const fromEnv = this.env?.[cleanRef];
      if (typeof fromEnv === "string" && fromEnv.length > 0) {
        return { key: fromEnv, source: "env" };
      }
    }
    if (providerId) {
      const rec = credsSnapshot?.records?.[`llm-pi-ai/${providerId}`];
      if (rec?.kind === "api-key" && typeof rec.key === "string" && rec.key.length > 0) {
        return { key: rec.key, source: "record" };
      }
      if (rec?.kind === "grant" && typeof rec.payload?.access === "string" && rec.payload.access.length > 0) {
        return { key: rec.payload.access, source: "record" };
      }
    }
    return null;
  }

  _buildCordisPatchArray() {
    const providersObj = {};
    for (const [id, profile] of this._providers.entries()) {
      providersObj[id] = structuredClone(profile);
    }

    const lead = this._roles.lead || DEFAULT_ROLE_SLOTS.lead;
    const partner = this._roles.partner || DEFAULT_ROLE_SLOTS.partner;

    const allowedModels = [];
    const seenPairs = new Set();
    const pushModel = (prov, mod) => {
      if (!prov || !mod) return;
      const key = `${prov}/${mod}`;
      if (seenPairs.has(key)) return;
      seenPairs.add(key);
      allowedModels.push({ provider: prov, model: mod });
    };
    pushModel(partner.provider, partner.model);
    pushModel(lead.provider, lead.model);
    for (const [id, prof] of this._providers.entries()) {
      for (const m of prof.models || []) {
        if (m?.id) pushModel(id, m.id);
      }
    }
    pushModel("deepseek-account", "deepseek-flash");
    pushModel("deepseek-account", "deepseek-v4-pro");
    pushModel("deepseek-official", "deepseek-flash");
    pushModel("deepseek-official", "deepseek-v4-pro");

    const partnerAgentOptions = {
      provider: partner.provider,
      model: partner.model,
      ...(partner.reasoningEffort ? { reasoningEffort: partner.reasoningEffort } : {}),
    };

    return [
      {
        id: "llm-pi-ai",
        config: {
          providers: providersObj,
        },
      },
      {
        id: "agent-default-model",
        config: {
          provider: lead.provider,
          model: lead.model,
          ...(lead.reasoningEffort ? { reasoningEffort: lead.reasoningEffort } : {}),
        },
      },
      {
        id: "subagent-model-selection-settings",
        config: {
          enabled: true,
          allowedModels,
        },
      },
      {
        id: "tool-subagent",
        config: {
          provider: "spawn",
          toolName: "subagent",
          agentPreset: "partner",
          modelSelection: true,
          modelDiscovery: true,
          agentOptions: structuredClone(partnerAgentOptions),
        },
      },
      {
        id: "preset-lead",
        config: {
          id: "lead",
          order: 5,
          plugins: [
            {
              id: "persona",
              name: "@deepseek-ai/dsh-persona",
              config: {
                prefix:
                  "You are a Super Agent Lead powered by {{model}}. Delegate by default + define a 1-line runnable verification gate first, then delegate repo exploration, file edits, test execution, and fix loops to continuable `partner` workers using concise <300-word incremental briefs. Two exceptions remain directly in Lead: (1) core architectural boundary decisions and (2) post-circuit-breaker root-cause recovery. Reuse the episode's existing continuable `partner` `:wid` across sequential turns of the same thread; spawn or fork a new `:wid` only for parallel or speculative subtasks.",
              },
            },
            {
              id: "agent-instructions",
              name: "@deepseek-ai/dsh-agent-instructions",
              config: { maxBytes: 65536 },
            },
            {
              id: "time-context",
              name: "@deepseek-ai/dsh-time-context",
            },
            {
              id: "tool-session-query",
              name: "@deepseek-ai/dsh-tool-session-query",
              config: { maxSearchResults: 100, searchTimeoutMs: 30000 },
            },
            {
              id: "compaction",
              name: "cordis:group",
              group: true,
              isolate: { compaction: true, toolResultPruner: true },
              config: [
                { id: "compaction-basic", name: "@deepseek-ai/dsh-compaction-basic" },
                { id: "command-compact", name: "@deepseek-ai/dsh-command-compact" },
                {
                  id: "tool-result-pruner",
                  name: "@deepseek-ai/dsh-compaction-tool-result-pruner",
                  config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 },
                },
              ],
            },
            {
              id: "delegation",
              name: "cordis:group",
              group: true,
              isolate: { workflowEngine: true },
              config: [
                {
                  id: "tool-subagent-control",
                  name: "@deepseek-ai/dsh-tool-subagent-control",
                  config: { interrupt: true },
                },
                {
                  id: "tool-subagent",
                  name: "@deepseek-ai/dsh-tool-subagent",
                  config: {
                    provider: "spawn",
                    toolName: "subagent",
                    agentPreset: "partner",
                    allowedAgentPresets: ["partner", "coder", "researcher"],
                    modelSelection: true,
                    modelDiscovery: true,
                    agentOptions: structuredClone(partnerAgentOptions),
                  },
                },
                {
                  id: "tool-subagent-fork",
                  name: "@deepseek-ai/dsh-tool-subagent",
                  config: { provider: "fork", toolName: "subagent_fork" },
                },
              ],
            },
          ],
        },
      },
    ];
  }

  async _persistPatchAndMeta() {
    await ensurePrivateDir(this.dshHome);
    const patchArr = this._buildCordisPatchArray();
    const header = "# AgentNet Switchboard Provider & Role Overlay (secret-free; managed by dsh-switchboard)\n";
    const patchYaml = `${header}${this._stringifyYaml(patchArr)}`;
    await withFileLock(this.patchPath, async () => {
      await writeFileAtomic(this.patchPath, patchYaml, { mode: 0o600 });
    });

    const providersMeta = {};
    for (const id of this._providers.keys()) {
      const m = this._providerMeta.get(id);
      if (m) providersMeta[id] = structuredClone(m);
    }
    const metaPayload = {
      v: 1,
      revision: this._revision,
      roles: {
        watchdog: structuredClone(this._roles.watchdog || DEFAULT_ROLE_SLOTS.watchdog),
      },
      providers: providersMeta,
      updatedAt: new Date().toISOString(),
    };
    await writeJsonAtomic(this.metaPath, metaPayload, { mode: 0o600 });
    this._syncKernel();
  }

  _validateWithDshSchema(providerId, cleanProfile) {
    if (!this._dshPiAiMod?.Config) return;
    try {
      this._dshPiAiMod.Config({
        providers: {
          [providerId]: cleanProfile,
        },
      });
    } catch (err) {
      throw createHttpError(
        400,
        `DSH llm-pi-ai schema rejected provider "${providerId}": ${err?.message || String(err)}`,
        { code: "InvalidProviderProfile" },
      );
    }
  }

  _validateProviderProfile(providerId, input = {}, existing = null) {
    const presetId = input.preset !== undefined
      ? String(input.preset || "").trim()
      : existing
        ? this._providerMeta.get(providerId)?.preset || "custom-gateway"
        : "custom-gateway";
    const preset = PRESET_MAP.get(presetId) || null;

    const rawApi =
      input.api !== undefined && input.api !== null && String(input.api).trim() !== ""
        ? String(input.api).trim()
        : existing?.api || preset?.api || "";
    if (rawApi === "openai-codex-responses") {
      throw createHttpError(
        400,
        'Protocol "openai-codex-responses" requires ChatGPT OAuth JWT decoding and zstd bodies; use "openai-responses" for API key relays.',
        { code: "InvalidProviderProfile" },
      );
    }
    if (!SWITCHBOARD_PROTOCOLS.includes(rawApi)) {
      throw createHttpError(
        400,
        `Invalid protocol "${rawApi}". Expected one of: ${SWITCHBOARD_PROTOCOLS.join(", ")}.`,
        { code: "InvalidProviderProfile" },
      );
    }

    const rawBaseUrl =
      input.baseURL !== undefined
        ? input.baseURL
        : existing?.baseURL ?? preset?.defaultBaseURL ?? "";
    const baseURL = normalizeBaseUrl(rawBaseUrl);

    const displayName = String(
      input.displayName !== undefined ? input.displayName : existing?.displayName || preset?.label || providerId,
    ).trim();
    if (!displayName) {
      throw createHttpError(400, `Provider "${providerId}" displayName cannot be empty.`, {
        code: "InvalidProviderProfile",
      });
    }

    let apiKeyEnv = existing?.apiKeyEnv || preset?.defaultApiKeyEnv || deriveProviderApiKeyEnv(providerId);
    if (input.apiKeyEnv !== undefined && input.apiKeyEnv !== null && String(input.apiKeyEnv).trim() !== "") {
      const candidateRef = String(input.apiKeyEnv).trim();
      if (!POSIX_ENV_VAR_RE.test(candidateRef)) {
        throw createHttpError(
          400,
          `Invalid apiKeyEnv "${candidateRef}": must be a POSIX environment variable name.`,
          { code: "InvalidProviderProfile" },
        );
      }
      apiKeyEnv = candidateRef;
    }

    const headers =
      input.headers !== undefined
        ? validateHeadersObject(input.headers, providerId)
        : existing?.headers
          ? validateHeadersObject(existing.headers, providerId)
          : undefined;

    let rawModels = input.models !== undefined ? input.models : existing?.models;
    if (rawModels === undefined && preset?.defaultModels?.length) {
      rawModels = preset.defaultModels.map((m) => structuredClone(m));
    }
    if (!Array.isArray(rawModels) || rawModels.length === 0) {
      throw createHttpError(
        400,
        `Provider "${providerId}" must define at least one model entry.`,
        { code: "InvalidProviderProfile" },
      );
    }

    const seenModelIds = new Set();
    const models = [];
    for (let i = 0; i < rawModels.length; i += 1) {
      const normalized = normalizeModelEntry(rawModels[i], providerId, i);
      if (seenModelIds.has(normalized.id)) {
        throw createHttpError(
          400,
          `Provider "${providerId}" has duplicate model id "${normalized.id}".`,
          { code: "InvalidProviderProfile" },
        );
      }
      seenModelIds.add(normalized.id);
      models.push(normalized);
    }

    const cleanProfile = {
      displayName,
      api: rawApi,
      baseURL,
      apiKeyEnv,
      models,
      ...(headers ? { headers } : {}),
    };

    this._validateWithDshSchema(providerId, cleanProfile);
    return {
      preset: preset ? preset.id : presetId || "custom-gateway",
      profile: cleanProfile,
    };
  }

  _assertRevision(expectedRevision) {
    if (expectedRevision === undefined || expectedRevision === null || expectedRevision === "") {
      return;
    }
    const num = Number(expectedRevision);
    if (!Number.isInteger(num) || num !== this._revision) {
      throw createHttpError(
        409,
        `RevisionConflict: expected revision ${expectedRevision}, current revision is ${this._revision}. Reload switchboard state and retry.`,
        {
          code: "RevisionConflict",
          details: { expectedRevision, currentRevision: this._revision },
        },
      );
    }
  }

  _rolesUsingProvider(providerId) {
    const bound = [];
    for (const role of SWITCHBOARD_ROLES) {
      if (this._roles[role]?.provider === providerId) {
        bound.push(role);
      }
    }
    return bound;
  }

  getRoles() {
    return structuredClone(this._roles);
  }

  getRoleSelection(role) {
    const key = String(role || "").trim().toLowerCase();
    if (!SWITCHBOARD_ROLES.includes(key)) return null;
    const sel = this._roles[key] || DEFAULT_ROLE_SLOTS[key];
    return sel ? { provider: sel.provider, model: sel.model, reasoningEffort: sel.reasoningEffort ?? null } : null;
  }

  getSummary() {
    return {
      revision: this._revision,
      providerCount: this._providers.size,
      roles: this.getRoles(),
      patchPath: existsSync(this.patchPath) ? this.patchPath : null,
    };
  }

  async getSwitchboardView() {
    await this._loadDshModules();
    const creds = await this._readCredentialsSnapshot();
    const providers = [];
    for (const [id, profile] of this._providers.entries()) {
      const meta = this._providerMeta.get(id) || {};
      providers.push({
        id,
        displayName: profile.displayName || id,
        preset: meta.preset || "custom-gateway",
        api: profile.api,
        baseURL: profile.baseURL,
        apiKeyEnv: profile.apiKeyEnv || null,
        models: structuredClone(profile.models || []),
        headers: profile.headers ? { ...profile.headers } : {},
        credential: this._describeCredentialRef(profile.apiKeyEnv, creds),
        inUseByRoles: this._rolesUsingProvider(id),
        lastProbe: meta.lastProbe ? structuredClone(meta.lastProbe) : null,
        updatedAt: meta.updatedAt || null,
      });
    }

    const oauthRes = this.oauthBridge
      ? await this.oauthBridge.listFlows().catch(() => ({ flows: [] }))
      : { flows: [] };

    return {
      ok: true,
      revision: this._revision,
      dshHome: this.dshHome,
      patchPath: this.patchPath,
      credentialsPath: this.credentialsPath,
      roles: this.getRoles(),
      presets: SWITCHBOARD_PRESETS,
      protocols: SWITCHBOARD_PROTOCOLS,
      reasoningEfforts: REASONING_EFFORTS,
      providers,
      oauthFlows: oauthRes.flows || [],
    };
  }

  async upsertProvider(rawId, body = {}) {
    await this._loadDshModules();
    return this._enqueue(async () => {
      const id = normalizeProviderId(rawId);
      if (!id) {
        throw createHttpError(
          400,
          `Invalid provider id "${rawId}". Use lowercase letters, digits, ".", "_", or "-".`,
          { code: "InvalidProviderProfile" },
        );
      }
      this._assertRevision(body.expectedRevision);

      const existing = this._providers.get(id) || null;
      const { preset, profile } = this._validateProviderProfile(id, body, existing);

      let validatedKey = null;
      if (body.apiKey !== undefined && body.apiKey !== null && body.apiKey !== "") {
        const keyCheck = validateApiKeyFormat(body.apiKey);
        if (!keyCheck.ok) {
          throw createHttpError(400, keyCheck.message, {
            code: "InvalidApiKey",
            details: { reason: keyCheck.reason },
          });
        }
        validatedKey = keyCheck.value;
      }

      if (validatedKey !== null) {
        await this._mutateCredentialsFile(({ setRef }) => {
          setRef(profile.apiKeyEnv, validatedKey);
          return true;
        });
      }

      const prevMeta = this._providerMeta.get(id) || {};
      this._providers.set(id, profile);
      this._providerMeta.set(id, {
        ...prevMeta,
        preset,
        createdAt: prevMeta.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      this._revision += 1;
      await this._persistPatchAndMeta();

      const view = await this.getSwitchboardView();
      const updatedProvider = view.providers.find((p) => p.id === id) || null;
      this.broadcast({
        type: "switchboard.updated",
        action: "provider.upserted",
        providerId: id,
        revision: this._revision,
        timestamp: new Date().toISOString(),
      });
      return {
        ok: true,
        revision: this._revision,
        provider: updatedProvider,
        switchboard: view,
      };
    });
  }

  async deleteProvider(rawId, { expectedRevision } = {}) {
    await this._loadDshModules();
    return this._enqueue(async () => {
      const id = normalizeProviderId(rawId);
      if (!id || !this._providers.has(id)) {
        throw createHttpError(404, `Provider "${rawId}" not found.`, { code: "ProviderNotFound" });
      }
      this._assertRevision(expectedRevision);

      const boundRoles = this._rolesUsingProvider(id);
      if (boundRoles.length > 0) {
        throw createHttpError(
          409,
          `Provider "${id}" is currently in use by role slot(s): ${boundRoles.join(", ")}. Switch those roles before deleting.`,
          {
            code: "ProviderInUse",
            details: { providerId: id, roles: boundRoles },
          },
        );
      }

      const removedProfile = this._providers.get(id);
      this._providers.delete(id);
      this._providerMeta.delete(id);

      let credentialRemoved = false;
      const refName = String(removedProfile?.apiKeyEnv || "").trim();
      const stillReferenced =
        refName &&
        Array.from(this._providers.values()).some((p) => p.apiKeyEnv === refName);
      if (refName.startsWith("AGENTNET_PROVIDER_") && !stillReferenced) {
        if (existsSync(this.credentialsPath)) {
          await this._mutateCredentialsFile(({ deleteRef }) => deleteRef(refName));
          credentialRemoved = true;
        }
      }

      this._revision += 1;
      await this._persistPatchAndMeta();

      const view = await this.getSwitchboardView();
      this.broadcast({
        type: "switchboard.updated",
        action: "provider.deleted",
        providerId: id,
        revision: this._revision,
        timestamp: new Date().toISOString(),
      });
      return {
        ok: true,
        deleted: id,
        credentialRemoved,
        revision: this._revision,
        switchboard: view,
      };
    });
  }

  _validateRoleSelection(role, input, current) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw createHttpError(400, `Role "${role}" must be an object { provider, model, reasoningEffort? }.`, {
        code: "InvalidRoleSelection",
      });
    }
    const provider = String(input.provider ?? current?.provider ?? "").trim();
    const model = String(input.model ?? current?.model ?? "").trim();
    if (!provider || !model) {
      throw createHttpError(400, `Role "${role}" requires both provider and model.`, {
        code: "InvalidRoleSelection",
      });
    }
    if (!this._providers.has(provider) && !KNOWN_BUILTIN_PROVIDERS.has(provider)) {
      throw createHttpError(
        400,
        `Role "${role}" references unknown provider "${provider}". Save the provider first or choose a built-in provider.`,
        { code: "InvalidRoleSelection" },
      );
    }
    let reasoningEffort = current?.reasoningEffort ?? null;
    if (input.reasoningEffort !== undefined) {
      if (input.reasoningEffort === null || input.reasoningEffort === "") {
        reasoningEffort = null;
      } else {
        const eff = String(input.reasoningEffort).trim().toLowerCase();
        if (!VALID_REASONING_SET.has(eff)) {
          throw createHttpError(
            400,
            `Role "${role}" invalid reasoningEffort "${eff}". Expected one of: ${REASONING_EFFORTS.join(", ")}.`,
            { code: "InvalidRoleSelection" },
          );
        }
        reasoningEffort = eff;
      }
    }
    return { provider, model, reasoningEffort };
  }

  async updateRoles(body = {}) {
    await this._loadDshModules();
    return this._enqueue(async () => {
      this._assertRevision(body.expectedRevision);

      const nextRoles = this.getRoles();
      const changedRoles = [];
      for (const role of SWITCHBOARD_ROLES) {
        if (body[role] !== undefined) {
          const validated = this._validateRoleSelection(role, body[role], nextRoles[role]);
          const prev = nextRoles[role];
          if (
            prev.provider !== validated.provider ||
            prev.model !== validated.model ||
            (prev.reasoningEffort || null) !== (validated.reasoningEffort || null)
          ) {
            changedRoles.push(role);
          }
          nextRoles[role] = validated;
        }
      }

      this._roles = nextRoles;
      this._revision += 1;
      await this._persistPatchAndMeta();

      const effectiveChanged = changedRoles.length > 0 ? changedRoles : SWITCHBOARD_ROLES;
      await this.superAgentRegistry?.syncSwitchboardRoles?.(this.getRoles(), {
        changedRoles: effectiveChanged,
      });

      const applyToRunningWorkers = body.applyToRunningWorkers === true;
      let appliedWorkers = [];
      if (
        applyToRunningWorkers &&
        typeof this.dshKernel?.applyRolesToRunningSessions === "function"
      ) {
        appliedWorkers = await this.dshKernel.applyRolesToRunningSessions(this.getRoles(), {
          changedRoles: effectiveChanged,
        });
        if (this.workerPool?.workers instanceof Map && appliedWorkers.length > 0) {
          let touchedWorkers = false;
          for (const item of appliedWorkers) {
            const wk = this.workerPool.workers.get(item.wid);
            if (wk) {
              wk.model_route = item.model_route;
              wk.updated_at = new Date().toISOString();
              touchedWorkers = true;
            }
          }
          if (touchedWorkers && typeof this.workerPool._persist === "function") {
            await this.workerPool._persist().catch(() => {});
          }
        }
      }

      const view = await this.getSwitchboardView();
      this.broadcast({
        type: "switchboard.updated",
        action: "roles.updated",
        roles: this.getRoles(),
        applyToRunningWorkers,
        revision: this._revision,
        timestamp: new Date().toISOString(),
      });
      return {
        ok: true,
        revision: this._revision,
        roles: this.getRoles(),
        applyToRunningWorkers,
        appliedWorkers,
        switchboard: view,
      };
    });
  }

  async _executeProtocolProbe({
    api,
    baseURL,
    model,
    apiKey,
    headers = {},
    timeoutMs = 12_000,
  }) {
    const clampedTimeout = Math.max(1000, Math.min(30_000, Number(timeoutMs) || 12_000));
    let reqSpec;
    try {
      reqSpec = buildProbeRequestSpec({ api, baseURL, model, apiKey, headers });
    } catch (err) {
      return {
        ok: false,
        stage: "config",
        status: null,
        api,
        model,
        ttftMs: null,
        errorHint: err?.message || "Invalid probe configuration.",
        checkedAt: new Date().toISOString(),
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`Probe timed out after ${clampedTimeout}ms`));
    }, clampedTimeout);
    timer.unref?.();

    const startedAt = performance.now();
    try {
      const response = await fetch(reqSpec.endpoint, {
        method: "POST",
        headers: reqSpec.headers,
        body: reqSpec.body,
        signal: controller.signal,
      });

      const status = response.status;
      const contentType = String(response.headers.get("content-type") || "").toLowerCase();

      if (!response.ok) {
        let errBody = "";
        try {
          errBody = await response.text();
        } catch {}
        const cleanSnippet = scrubSecretFromText(errBody.slice(0, 320).replace(/\s+/g, " ").trim(), apiKey);

        if (status === 401 || status === 403) {
          return {
            ok: false,
            stage: "auth",
            status,
            api,
            model,
            endpoint: reqSpec.endpoint,
            ttftMs: null,
            errorHint: `API Key 鉴权失败 (HTTP ${status})：请检查密钥是否正确、未过期或具备模型 ${model} 的访问权限。`,
            checkedAt: new Date().toISOString(),
          };
        }
        if (api === "openai-responses" && (status === 404 || status === 405)) {
          return {
            ok: false,
            stage: "protocol",
            status,
            api,
            model,
            endpoint: reqSpec.endpoint,
            ttftMs: null,
            suggestedApi: "openai-completions",
            errorHint: `当前中转不支持 Responses API (/responses, HTTP ${status})，建议切换协议为 openai-completions (/chat/completions)。`,
            checkedAt: new Date().toISOString(),
          };
        }
        if (status === 404) {
          return {
            ok: false,
            stage: "upstream",
            status,
            api,
            model,
            endpoint: reqSpec.endpoint,
            ttftMs: null,
            errorHint: `上游返回 HTTP 404（路径不存在）：请检查 Base URL 是否缺少 /v1 或协议 (${api}) 不匹配。`,
            checkedAt: new Date().toISOString(),
          };
        }
        return {
          ok: false,
          stage: "upstream",
          status,
          api,
          model,
          endpoint: reqSpec.endpoint,
          ttftMs: null,
          errorHint: `上游返回 HTTP ${status}${cleanSnippet ? `：${cleanSnippet}` : ""}`,
          checkedAt: new Date().toISOString(),
        };
      }

      if (contentType.includes("text/html")) {
        controller.abort();
        return {
          ok: false,
          stage: "protocol",
          status,
          api,
          model,
          endpoint: reqSpec.endpoint,
          ttftMs: null,
          errorHint: "上游返回了 HTML 页面而非 SSE 流，请检查 Base URL 是否填写了前端页面地址。",
          checkedAt: new Date().toISOString(),
        };
      }

      const reader = response.body?.getReader?.();
      if (!reader) {
        return {
          ok: false,
          stage: "protocol",
          status,
          api,
          model,
          endpoint: reqSpec.endpoint,
          ttftMs: null,
          errorHint: "响应不包含可读取的 SSE 数据流。",
          checkedAt: new Date().toISOString(),
        };
      }

      const decoder = new TextDecoder();
      let buffer = "";
      let preview = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunkText = decoder.decode(value, { stream: true });
        if (preview.length < 512) {
          preview += chunkText.slice(0, 512 - preview.length);
          const trimmedLower = preview.trimStart().toLowerCase();
          if (trimmedLower.startsWith("<!doctype") || trimmedLower.startsWith("<html")) {
            await reader.cancel().catch(() => {});
            controller.abort();
            return {
              ok: false,
              stage: "protocol",
              status,
              api,
              model,
              endpoint: reqSpec.endpoint,
              ttftMs: null,
              errorHint: "上游返回了 HTML 网页而非 JSON/SSE 数据流，请确认接口 Base URL 与协议。",
              checkedAt: new Date().toISOString(),
            };
          }
        }

        buffer += chunkText;
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || "";

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith("data:")) continue;
          const payloadStr = line.slice(5).trim();
          if (!payloadStr || payloadStr === "[DONE]") continue;
          let parsed = null;
          try {
            parsed = JSON.parse(payloadStr);
          } catch {
            continue;
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            continue;
          }
          const sseErr = extractSseErrorMessage(parsed);
          if (sseErr) {
            await reader.cancel().catch(() => {});
            controller.abort();
            return {
              ok: false,
              stage: "upstream",
              status,
              api,
              model,
              endpoint: reqSpec.endpoint,
              ttftMs: null,
              errorHint: scrubSecretFromText(`上游流式报错：${sseErr}`, apiKey),
              checkedAt: new Date().toISOString(),
            };
          }
          const ttftMs = Math.max(1, Math.round(performance.now() - startedAt));
          await reader.cancel().catch(() => {});
          controller.abort();
          return {
            ok: true,
            stage: "ready",
            status,
            api,
            model,
            endpoint: reqSpec.endpoint,
            ttftMs,
            errorHint: null,
            checkedAt: new Date().toISOString(),
          };
        }
      }

      if (buffer.trim().startsWith("{")) {
        try {
          const bodyObj = JSON.parse(buffer.trim());
          const bodyErr = extractSseErrorMessage(bodyObj);
          if (bodyErr) {
            return {
              ok: false,
              stage: "upstream",
              status,
              api,
              model,
              endpoint: reqSpec.endpoint,
              ttftMs: null,
              errorHint: scrubSecretFromText(`上游返回错误：${bodyErr}`, apiKey),
              checkedAt: new Date().toISOString(),
            };
          }
        } catch {}
      }

      return {
        ok: false,
        stage: "protocol",
        status,
        api,
        model,
        endpoint: reqSpec.endpoint,
        ttftMs: null,
        errorHint: "HTTP 200 但未收到有效 SSE 首包事件，请检查中转协议是否兼容 stream: true。",
        checkedAt: new Date().toISOString(),
      };
    } catch (err) {
      const msg = scrubSecretFromText(err?.message || String(err), apiKey);
      return {
        ok: false,
        stage: controller.signal.aborted ? "timeout" : "network",
        status: null,
        api,
        model,
        endpoint: reqSpec.endpoint,
        ttftMs: null,
        errorHint: `连接探测失败：${msg}`,
        checkedAt: new Date().toISOString(),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async probeDraft(body = {}) {
    await this._loadDshModules();
    const rawId = body.id ? normalizeProviderId(body.id) : null;
    const saved = rawId ? this._providers.get(rawId) || null : null;
    const preset = PRESET_MAP.get(String(body.preset || "").trim()) || null;

    const api = String(body.api || saved?.api || preset?.api || "").trim();
    const baseURL = String(body.baseURL ?? saved?.baseURL ?? preset?.defaultBaseURL ?? "").trim();
    const model = String(
      body.model ||
        body.models?.[0]?.id ||
        (typeof body.models?.[0] === "string" ? body.models[0] : "") ||
        saved?.models?.[0]?.id ||
        preset?.defaultModels?.[0]?.id ||
        "",
    ).trim();

    if (!SWITCHBOARD_PROTOCOLS.includes(api)) {
      return {
        ok: false,
        stage: "config",
        status: null,
        ttftMs: null,
        errorHint:
          api === "openai-codex-responses"
            ? 'API Key 中转必须使用 "openai-responses"，不能使用 "openai-codex-responses"。'
            : `协议 "${api}" 无效，请选择 ${SWITCHBOARD_PROTOCOLS.join(" / ")}。`,
        checkedAt: new Date().toISOString(),
      };
    }
    if (!baseURL) {
      return {
        ok: false,
        stage: "config",
        status: null,
        ttftMs: null,
        errorHint: "请先填写 Base URL 再执行真实验活测速。",
        checkedAt: new Date().toISOString(),
      };
    }
    if (!model) {
      return {
        ok: false,
        stage: "config",
        status: null,
        ttftMs: null,
        errorHint: "请至少填写 1 个模型 ID 再执行探活。",
        checkedAt: new Date().toISOString(),
      };
    }

    let headers = saved?.headers || {};
    if (body.headers !== undefined) {
      try {
        headers = validateHeadersObject(body.headers, rawId || "draft") || {};
      } catch (err) {
        return {
          ok: false,
          stage: "config",
          status: null,
          ttftMs: null,
          errorHint: err.message,
          checkedAt: new Date().toISOString(),
        };
      }
    }

    let resolvedKey = null;
    if (body.apiKey !== undefined && body.apiKey !== null && body.apiKey !== "") {
      const check = validateApiKeyFormat(body.apiKey);
      if (!check.ok) {
        return {
          ok: false,
          stage: "auth",
          code: "InvalidApiKey",
          status: null,
          ttftMs: null,
          errorHint: check.message,
          checkedAt: new Date().toISOString(),
        };
      }
      resolvedKey = check.value;
    } else {
      const apiKeyEnv = String(
        body.apiKeyEnv || saved?.apiKeyEnv || preset?.defaultApiKeyEnv || (rawId ? deriveProviderApiKeyEnv(rawId) : ""),
      ).trim();
      const creds = await this._readCredentialsSnapshot();
      const found = this._resolveRawCredential(apiKeyEnv, rawId, creds);
      resolvedKey = found?.key || null;
    }

    if (!resolvedKey) {
      return {
        ok: false,
        stage: "auth",
        status: null,
        ttftMs: null,
        errorHint: "未检测到可用 API Key：请在表单中填入 API Key 或先保存密钥后再测速。",
        checkedAt: new Date().toISOString(),
      };
    }

    return this._executeProtocolProbe({
      api,
      baseURL,
      model,
      apiKey: resolvedKey,
      headers,
      timeoutMs: body.timeoutMs,
    });
  }

  async probeSavedProvider(rawId, body = {}) {
    await this._loadDshModules();
    const id = normalizeProviderId(rawId);
    const saved = id ? this._providers.get(id) : null;
    if (!saved) {
      throw createHttpError(404, `Provider "${rawId}" not found.`, { code: "ProviderNotFound" });
    }

    const result = await this.probeDraft({
      id,
      api: body.api || saved.api,
      baseURL: body.baseURL ?? saved.baseURL,
      apiKey: body.apiKey,
      apiKeyEnv: saved.apiKeyEnv,
      model: body.model || saved.models?.[0]?.id,
      headers: body.headers ?? saved.headers,
      timeoutMs: body.timeoutMs,
    });

    await this._enqueue(async () => {
      const prevMeta = this._providerMeta.get(id) || {};
      this._providerMeta.set(id, {
        ...prevMeta,
        lastProbe: {
          ok: Boolean(result.ok),
          stage: result.stage,
          status: result.status ?? null,
          model: result.model || saved.models?.[0]?.id || null,
          ttftMs: result.ttftMs ?? null,
          suggestedApi: result.suggestedApi || null,
          errorHint: result.errorHint || null,
          checkedAt: result.checkedAt || new Date().toISOString(),
        },
      });
      if (existsSync(this.patchPath) || existsSync(this.metaPath)) {
        await this._persistPatchAndMeta();
      }
    });

    return {
      ...result,
      providerId: id,
    };
  }
}
