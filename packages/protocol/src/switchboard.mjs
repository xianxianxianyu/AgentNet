import {
  DEFAULT_SUPER_AGENT_LEAD_MODEL,
  DEFAULT_SUPER_AGENT_PARTNER_MODEL,
} from "./constants.mjs";

export const SWITCHBOARD_PROTOCOLS = Object.freeze([
  "openai-responses",
  "openai-completions",
  "anthropic-messages",
  "google-generative-ai",
]);

export const SWITCHBOARD_ROLES = Object.freeze(["lead", "partner", "watchdog"]);

export const REASONING_EFFORTS = Object.freeze([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const POSIX_ENV_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const LEGAL_API_KEY_RE = /^[\x21-\x7E]+$/;

const RESERVED_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const DEFAULT_ROLE_SLOTS = Object.freeze({
  lead: Object.freeze({
    provider: DEFAULT_SUPER_AGENT_LEAD_MODEL.provider,
    model: DEFAULT_SUPER_AGENT_LEAD_MODEL.model,
    reasoningEffort: DEFAULT_SUPER_AGENT_LEAD_MODEL.reasoningEffort,
  }),
  partner: Object.freeze({
    provider: DEFAULT_SUPER_AGENT_PARTNER_MODEL.provider,
    model: DEFAULT_SUPER_AGENT_PARTNER_MODEL.model,
    reasoningEffort: DEFAULT_SUPER_AGENT_PARTNER_MODEL.reasoningEffort,
  }),
  watchdog: Object.freeze({
    provider: DEFAULT_SUPER_AGENT_PARTNER_MODEL.provider,
    model: DEFAULT_SUPER_AGENT_PARTNER_MODEL.model,
    reasoningEffort: "low",
  }),
});

export const SWITCHBOARD_PRESETS = Object.freeze([
  Object.freeze({
    id: "codex-relay",
    label: "Codex 中转站 · Responses /v1",
    shortLabel: "Codex 中转站 (Responses /v1)",
    api: "openai-responses",
    apiLocked: true,
    defaultBaseURL: "",
    defaultApiKeyEnv: null,
    hint: "强制使用 openai-responses，避免 openai-codex-responses 对 sk- 密钥解码 JWT 失败及 zstd 压缩兼容问题。",
    defaultModels: Object.freeze([
      Object.freeze({
        id: "gpt-6.3-astra",
        name: "GPT-6.3 Astra",
        contextWindow: 272000,
        maxTokens: 128000,
        input: Object.freeze(["text", "image"]),
        reasoningEfforts: Object.freeze({
          off: null,
          low: "low",
          medium: "medium",
          high: "high",
          xhigh: "xhigh",
          max: "max",
        }),
      }),
    ]),
  }),
  Object.freeze({
    id: "openai-chat-relay",
    label: "OpenAI 兼容中转 · Chat /v1",
    shortLabel: "OpenAI 兼容 (Chat /v1)",
    api: "openai-completions",
    apiLocked: false,
    defaultBaseURL: "",
    defaultApiKeyEnv: null,
    hint: "标准 /v1/chat/completions 中转协议。",
    defaultModels: Object.freeze([
      Object.freeze({
        id: "gpt-4o",
        name: "GPT-4o",
        contextWindow: 128000,
        maxTokens: 16384,
        input: Object.freeze(["text", "image"]),
      }),
    ]),
  }),
  Object.freeze({
    id: "anthropic-relay",
    label: "Anthropic 兼容中转 · Messages",
    shortLabel: "Anthropic 兼容",
    api: "anthropic-messages",
    apiLocked: false,
    defaultBaseURL: "",
    defaultApiKeyEnv: null,
    hint: "兼容 apiconnect 与标准 Claude /v1/messages 网关。",
    defaultModels: Object.freeze([
      Object.freeze({
        id: "claude-sonnet-4-6",
        name: "Claude Sonnet 4.6",
        contextWindow: 200000,
        maxTokens: 64000,
        input: Object.freeze(["text", "image"]),
      }),
    ]),
  }),
  Object.freeze({
    id: "deepseek-official",
    label: "DeepSeek 官方 API",
    shortLabel: "DeepSeek 官方",
    api: "openai-completions",
    apiLocked: false,
    defaultBaseURL: "https://api.deepseek.com",
    defaultApiKeyEnv: "DEEPSEEK_API_KEY",
    hint: "官方 DeepSeek 端点，默认复用 DEEPSEEK_API_KEY。",
    defaultModels: Object.freeze([
      Object.freeze({
        id: "deepseek-flash",
        name: "DeepSeek Flash",
        contextWindow: 1000000,
        maxTokens: 384000,
        input: Object.freeze(["text"]),
      }),
      Object.freeze({
        id: "deepseek-v4-pro",
        name: "DeepSeek V4 Pro",
        contextWindow: 1000000,
        maxTokens: 384000,
        input: Object.freeze(["text"]),
      }),
    ]),
  }),
  Object.freeze({
    id: "custom-gateway",
    label: "自定义网关",
    shortLabel: "自定义网关",
    api: "openai-responses",
    apiLocked: false,
    defaultBaseURL: "",
    defaultApiKeyEnv: null,
    hint: "自定义协议与模型目录。",
    protocols: SWITCHBOARD_PROTOCOLS,
    defaultModels: Object.freeze([]),
  }),
]);

export function normalizeProviderId(raw) {
  const clean = String(raw ?? "").trim().toLowerCase();
  if (!clean || RESERVED_OBJECT_KEYS.has(clean) || !PROVIDER_ID_RE.test(clean)) {
    return null;
  }
  return clean;
}

export function deriveProviderApiKeyEnv(providerId) {
  const clean = String(providerId ?? "")
    .trim()
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
  return `AGENTNET_PROVIDER_${clean || "CUSTOM"}_API_KEY`;
}

export function validateApiKeyFormat(raw) {
  if (typeof raw !== "string") {
    return {
      ok: false,
      reason: "empty",
      message: "API Key must be a non-empty string.",
    };
  }
  const value = raw.trim();
  if (value.length === 0) {
    return {
      ok: false,
      reason: "empty",
      message: "API Key cannot be empty or whitespace.",
    };
  }
  if (/^(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=\s*.+/.test(value)) {
    return {
      ok: false,
      reason: "envAssignment",
      message: "Paste only the API key value, not an ENV_NAME=value assignment line.",
    };
  }
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
  ) {
    return {
      ok: false,
      reason: "quotedValue",
      message: "Remove surrounding quotes from the API key.",
    };
  }
  if (!LEGAL_API_KEY_RE.test(value)) {
    return {
      ok: false,
      reason: "illegalCharacters",
      message: "API Key must contain only printable ASCII characters without spaces or control characters.",
    };
  }
  return { ok: true, value };
}

export function maskCredentialSecret(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const chars = Array.from(raw);
  const sepIdx = chars.findIndex((ch) => ch === "-" || ch === "_");
  const providerEnd = sepIdx >= 0 && sepIdx < 8 ? sepIdx + 1 : 0;
  const hidden = chars.length - providerEnd - 5 - 4;
  if (hidden < 8) {
    return "•".repeat(chars.length);
  }
  return `${chars.slice(0, providerEnd + 5).join("")}${"•".repeat(hidden)}${chars.slice(-4).join("")}`;
}
