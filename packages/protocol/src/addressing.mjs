export const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const SUPER_AGENT_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$|^[a-z0-9]$/;
export const TENANT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const PEER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const EXCHANGE_MODES = Object.freeze(["direct", "capability", "topic", "upstream"]);

export function isValidAgentId(agentId) {
  return (
    typeof agentId === "string" &&
    AGENT_ID_RE.test(agentId) &&
    !agentId.includes("..") &&
    agentId !== "owner" &&
    agentId !== "all"
  );
}

export function isValidSuperAgentId(saId) {
  return (
    typeof saId === "string" &&
    SUPER_AGENT_ID_RE.test(saId) &&
    !saId.includes("..") &&
    saId !== "owner" &&
    saId !== "all"
  );
}

export function slugifySuperAgentId(input) {
  const slug = String(input ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return isValidSuperAgentId(slug) ? slug : "";
}

export function isValidPrincipalName(name) {
  return name === "owner" || isValidAgentId(name);
}

export function isValidPeerId(peerId) {
  return typeof peerId === "string" && PEER_ID_RE.test(peerId) && !peerId.includes("..");
}

export function isValidTenantId(tenantId) {
  return (
    typeof tenantId === "string" &&
    TENANT_ID_RE.test(tenantId) &&
    !tenantId.includes("..") &&
    tenantId !== "usage" &&
    tenantId !== "all" &&
    tenantId !== "owner"
  );
}

export function isValidPublishedSlug(slug) {
  return typeof slug === "string" && SLUG_RE.test(slug) && !slug.includes("..");
}

export function parseAgentAddress(rawAddress) {
  const raw = String(rawAddress || "").trim();
  if (!raw) return null;
  const atIdx = raw.indexOf("@");
  if (atIdx === -1) {
    if (!isValidPrincipalName(raw)) return null;
    return { raw, agentId: raw, peerId: null, isRemote: false };
  }
  if (raw.indexOf("@", atIdx + 1) !== -1) {
    return null;
  }
  const agentId = raw.slice(0, atIdx).trim();
  const peerId = raw.slice(atIdx + 1).trim();
  if (!isValidPrincipalName(agentId) || !isValidPeerId(peerId)) {
    return null;
  }
  return { raw: `${agentId}@${peerId}`, agentId, peerId, isRemote: true };
}

export function normalizeTopics(raw) {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(",")
      : [];
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const clean = String(item || "").trim();
    if (!clean || clean.length > 96 || /\s/.test(clean) || clean.includes("..")) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

export function matchesTopicPattern(pattern, topicName) {
  const p = String(pattern || "").trim().toLowerCase();
  const t = String(topicName || "").trim().toLowerCase();
  if (!p || !t) return false;
  if (p === "*" || p === t) return true;
  if (p.endsWith(".*")) {
    const prefix = p.slice(0, -1);
    return t.startsWith(prefix) && t.length > prefix.length;
  }
  if (p.endsWith("*")) {
    const prefix = p.slice(0, -1);
    return t.startsWith(prefix);
  }
  return false;
}

export function parseExchangeTarget(rawAddress) {
  const raw = String(rawAddress || "").trim();
  if (!raw) return null;
  if (raw.startsWith("cap:")) {
    const capability = raw.slice(4).trim();
    if (
      !capability ||
      capability.length > 96 ||
      /\s/.test(capability) ||
      capability.includes("..") ||
      capability.includes("@")
    ) {
      return null;
    }
    return {
      raw: `cap:${capability}`,
      mode: "capability",
      capability,
      topic: null,
      agentId: null,
      peerId: null,
      isRemote: false,
    };
  }
  if (raw.startsWith("topic:")) {
    const topic = raw.slice(6).trim();
    if (!topic || topic.length > 96 || /\s/.test(topic) || topic.includes("..") || topic.includes("@")) {
      return null;
    }
    return {
      raw: `topic:${topic}`,
      mode: "topic",
      topic,
      capability: null,
      agentId: null,
      peerId: null,
      isRemote: false,
    };
  }
  const parsed = parseAgentAddress(raw);
  if (!parsed) return null;
  return {
    ...parsed,
    mode: "direct",
    capability: null,
    topic: null,
  };
}

export function isValidRecipientAddress(addr) {
  return Boolean(parseExchangeTarget(addr));
}

export function parseSubdomainAgent(hostHeader, baseDomain = "agents.example.com") {
  const first = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;
  const raw = String(first || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  if (!raw) return null;

  let hostname = raw;
  if (hostname.startsWith("[")) {
    const end = hostname.indexOf("]");
    hostname = end >= 0 ? hostname.slice(0, end + 1) : hostname;
  } else {
    hostname = hostname.split(":")[0];
  }
  if (
    !hostname ||
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]" ||
    hostname === "::1" ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname) ||
    hostname.startsWith("[") ||
    hostname.endsWith(".ts.net")
  ) {
    return null;
  }

  if (hostname.endsWith(".localhost")) {
    const left = hostname.slice(0, -".localhost".length);
    if (!left || left.includes(".") || !isValidAgentId(left)) return null;
    return {
      agentId: left,
      domain: "localhost",
      host: hostname,
      isSubdomain: true,
    };
  }

  const domain = String(baseDomain || "agents.example.com")
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, "");
  if (domain && hostname !== domain) {
    const suffix = `.${domain}`;
    if (hostname.endsWith(suffix)) {
      const left = hostname.slice(0, -suffix.length);
      if (!left || left.includes(".") || !isValidAgentId(left)) return null;
      return {
        agentId: left,
        domain,
        host: hostname,
        isSubdomain: true,
      };
    }
  }

  const parts = hostname.split(".");
  if (parts.length >= 3) {
    const left = parts[0];
    const rest = parts.slice(1).join(".");
    if (left && left !== "www" && rest && isValidAgentId(left)) {
      return {
        agentId: left,
        domain: rest,
        host: hostname,
        isSubdomain: true,
      };
    }
  }

  return null;
}
