export const MAX_CONTROL_LANE_BYTES = 16 * 1024;
export const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
export const MAX_HOP_COUNT = 8;
export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_ATTEMPTS = 3;
export const DELIVERY_MODES = Object.freeze(["at_least_once", "ephemeral"]);
export const TRACE_STATUSES = Object.freeze([
  "queued",
  "delivered",
  "acked",
  "forwarded",
  "replayed",
  "dead_lettered",
  "failed",
]);

export function scrubTracePreview(value, maxLen = 120) {
  let text = String(value ?? "");
  text = text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED]")
    .replace(/\b(?:an|moyu)_(?:adm|agt|pub)_[A-Za-z0-9._-]+\b/gi, "[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._-]+\b/gi, "Bearer [REDACTED]")
    .trim();
  if (text.length > maxLen) {
    return `${text.slice(0, Math.max(0, maxLen - 1))}…`;
  }
  return text;
}
