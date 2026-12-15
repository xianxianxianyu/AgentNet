import os from "node:os";
import path from "node:path";

export const DEFAULT_PORT = 4847;
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_URL = `http://${DEFAULT_HOST}:${DEFAULT_PORT}`;
export const DEFAULT_HOME = path.join(os.homedir(), ".agentnet");

export const DEFAULT_SERVICE_LABEL = "com.agentnet.daemon";
export const DEFAULT_SYSTEMD_UNIT = "agentnetd.service";

export const TOKEN_PREFIXES = Object.freeze({
  ADMIN: "an_adm_",
  AGENT: "an_agt_",
  TENANT: "an_pub_",
});

export const CLI_DRIVERS = Object.freeze(["dsh", "mock"]);

export const LEGACY_CLI_AGENT_IDS = Object.freeze(["agy", "codex", "dsh", "claude", "omp"]);

export const LEGACY_CLI_DRIVERS = Object.freeze(["agy", "codex", "claude", "omp"]);

export const DSH_ROLE_PRESETS = Object.freeze([
  "router",
  "watchdog",
  "architect",
  "coder",
  "researcher",
]);

export const DSH_KERNEL_PRESETS = Object.freeze(["lead", "partner"]);

export const DEFAULT_SUPER_AGENT_LEAD_MODEL = Object.freeze({
  provider: "deepseek-account",
  fallbackProvider: "deepseek-official",
  model: "deepseek-v4-pro",
  reasoningEffort: "high",
});

export const DEFAULT_SUPER_AGENT_PARTNER_MODEL = Object.freeze({
  provider: "deepseek-account",
  fallbackProvider: "deepseek-official",
  model: "deepseek-flash",
  reasoningEffort: "high",
});

export const NODE_ROUTE_MODES = Object.freeze([
  "subdomain_direct",
  "thread_fast_path",
  "inbox_rule",
  "inbox_flash_triage",
  "needs_human",
]);

export const DEFAULT_MODEL_ROUTES = Object.freeze({
  router: "deepseek-official/deepseek-flash",
  watchdog: "deepseek-official/deepseek-flash",
  architect: "anthropic/claude-sonnet-4-6",
  coder: "openai-codex/gpt-5.3-codex",
  researcher: "google-ai-ultra/gemini-2.5-pro",
});

export const DEFAULT_PUBLIC_DOMAIN = "agents.example.com";

export const ENV_VARS = Object.freeze({
  HOME: "AGENTNET_HOME",
  PORT: "AGENTNET_PORT",
  HOST: "AGENTNET_HOST",
  URL: "AGENTNET_URL",
  SOCKET: "AGENTNET_SOCKET",
  TOKEN: "AGENTNET_TOKEN",
  ADMIN_TOKEN: "AGENTNET_ADMIN_TOKEN",
  DAEMON_TOKEN: "AGENTNET_DAEMON_TOKEN",
  AGENT_ID: "AGENTNET_AGENT_ID",
  ROLE: "AGENTNET_ROLE",
  DISABLED_TOOLS: "AGENTNET_DISABLED_TOOLS",
  THREAD_ID: "AGENTNET_THREAD_ID",
  AGENT_WORKSPACE: "AGENTNET_AGENT_WORKSPACE",
  BROWSER_STORAGE_DIR: "AGENTNET_BROWSER_STORAGE_DIR",
  WAKE_MSG_ID: "AGENTNET_WAKE_MSG_ID",
  WAKE_FROM: "AGENTNET_WAKE_FROM",
  WAKE_HOP_COUNT: "AGENTNET_WAKE_HOP_COUNT",
  TRACE_ID: "AGENTNET_TRACE_ID",
  PARENT_MSG_ID: "AGENTNET_PARENT_MSG_ID",
  EPHEMERAL_SESSION: "AGENTNET_EPHEMERAL_SESSION",
  EXTERNAL_TENANT: "AGENTNET_EXTERNAL_TENANT",
  NODE_ID: "AGENTNET_NODE_ID",
  TRUSTED_TAILNET_USERS: "AGENTNET_TRUSTED_TAILNET_USERS",
  ORIGIN_PULL_SECRET: "AGENTNET_ORIGIN_PULL_SECRET",
  ORIGIN_PULL_REQUIRED: "AGENTNET_ORIGIN_PULL_REQUIRED",
  DSH_BIN: "AGENTNET_DSH_BIN",
  DSH_HOME: "DSH_HOME",
  DSH_INSTALL_DIR: "AGENTNET_DSH_INSTALL_DIR",
  PUBLIC_DOMAIN: "AGENTNET_PUBLIC_DOMAIN",
  GOOGLE_AI_ULTRA_CLIENT_ID: "GOOGLE_AI_ULTRA_CLIENT_ID",
  GOOGLE_AI_ULTRA_CLIENT_SECRET: "GOOGLE_AI_ULTRA_CLIENT_SECRET",
  LAYERFS_BIN: "AGENTNET_LAYERFS_BIN",
  OBSCURA_BIN: "AGENTNET_OBSCURA_BIN",
  TAILSCALE_BIN: "AGENTNET_TAILSCALE_BIN",
});

export const SECRET_ENV_KEY_RE =
  /(?:TOKEN|SECRET|API_KEY|AUTH|PASSWORD|CREDENTIAL|COOKIE|PRIVATE_KEY)/i;

export const SENSITIVE_ENV_KEYS = new Set([
  ENV_VARS.ADMIN_TOKEN,
  ENV_VARS.DAEMON_TOKEN,
  "AGENTNET_HUB_TOKEN",
  "MOYU_HUB_TOKEN",
  "MOYU_ADMIN_TOKEN",
  "MOYU_TOKEN",
  "DEEPSEEK_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "GOOGLE_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_AI_ULTRA_CLIENT_SECRET",
  "KIMI_API_KEY",
  "XAI_API_KEY",
  "OPENROUTER_API_KEY",
  "APICONNECT_API_KEY",
  "GITHUB_TOKEN",
  "GH_TOKEN",
]);

export function expandHome(inputPath, homeDir = os.homedir()) {
  const raw = String(inputPath || "").trim();
  if (!raw) return "";
  if (raw === "~") return homeDir;
  if (raw.startsWith("~/") || raw.startsWith(`~${path.sep}`)) {
    return path.join(homeDir, raw.slice(2));
  }
  return path.resolve(raw);
}

export function resolveAgentNetHome(optionsOrPath = {}, envOrHomeDir = process.env) {
  const env =
    envOrHomeDir && typeof envOrHomeDir === "object" ? envOrHomeDir : process.env;
  const homeDir = typeof envOrHomeDir === "string" ? envOrHomeDir : os.homedir();
  const candidate =
    typeof optionsOrPath === "string"
      ? optionsOrPath
      : optionsOrPath?.agentnetHome ??
        optionsOrPath?.home ??
        optionsOrPath?.moyuHome ??
        env[ENV_VARS.HOME];
  if (candidate && String(candidate).trim()) {
    return expandHome(candidate, homeDir);
  }
  return path.join(homeDir, ".agentnet");
}
