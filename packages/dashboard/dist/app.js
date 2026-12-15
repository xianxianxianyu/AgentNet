window.__agentnetErrors = window.__agentnetErrors || [];
window.addEventListener("error", (ev) => {
  window.__agentnetErrors.push(ev.message || String(ev.error || "Unknown error"));
});
window.addEventListener("unhandledrejection", (ev) => {
  window.__agentnetErrors.push(ev.reason?.message || String(ev.reason || "Unhandled rejection"));
});

const ADMIN_TOKEN_KEY = "agentnet.adminToken";
const ARCHETYPES = ["otto_exec", "jake_wizard", "cyber_coder", "sentinel_bot"];
const TOOL_META = [
  { id: "terminal", label: "Terminal", icon: ">_", guarded: false },
  { id: "browser", label: "Browser", icon: "globe", guarded: false },
  { id: "exchange", label: "Exchange", icon: "mail", guarded: false },
  { id: "vault", label: "Vault", icon: "spark", guarded: false },
  { id: "layerfs", label: "LayerFS", icon: "layers", guarded: true },
  { id: "ledger", label: "Ledger", icon: "card", guarded: true },
];

const TOOL_ICON_SVGS = Object.freeze({
  globe:
    '<svg class="an-tool-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6.25"/><path d="M1.75 8h12.5"/><path d="M8 1.75c1.7 1.75 2.65 3.9 2.65 6.25S9.7 12.5 8 14.25C6.3 12.5 5.35 10.35 5.35 8S6.3 3.5 8 1.75Z"/></svg>',
  mail:
    '<svg class="an-tool-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.75" y="3.25" width="12.5" height="9.5" rx="1.6"/><path d="M2.25 4.25 8 8.75l5.75-4.5"/></svg>',
  spark:
    '<svg class="an-tool-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 1.75 9.65 6.35 14.25 8 9.65 9.65 8 14.25 6.35 9.65 1.75 8 6.35 6.35 8 1.75Z"/></svg>',
  layers:
    '<svg class="an-tool-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2 14 5.25 8 8.5 2 5.25 8 2Z"/><path d="M2 8.25 8 11.5 14 8.25"/><path d="M2 11.25 8 14.5 14 11.25"/></svg>',
  card:
    '<svg class="an-tool-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.75" y="3.25" width="12.5" height="9.5" rx="1.6"/><path d="M1.75 6.75h12.5"/><path d="M4.25 10h2.5"/></svg>',
  fallback:
    '<svg class="an-tool-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="10" height="10" rx="2"/><circle cx="8" cy="8" r="1.5"/></svg>',
});

function renderToolIcon(iconKey, toolId) {
  const key = String(iconKey || toolId || "").trim().toLowerCase();
  if (key === ">_" || key === "terminal") {
    return '<span class="an-tool-icon an-tool-icon-term mono" aria-hidden="true">&gt;_</span>';
  }
  const byToolId = {
    browser: "globe",
    exchange: "mail",
    vault: "spark",
    layerfs: "layers",
    ledger: "card",
  };
  const resolved = TOOL_ICON_SVGS[key] ? key : byToolId[String(toolId || "").toLowerCase()] || "fallback";
  return TOOL_ICON_SVGS[resolved] || TOOL_ICON_SVGS.fallback;
}

function renderShieldIcon() {
  return '<svg class="an-tool-shield" width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 1.75 13.25 3.75v4c0 3.15-2.15 5.45-5.25 6.5-3.1-1.05-5.25-3.35-5.25-6.5v-4L8 1.75Z"/></svg>';
}

function esc(v) {
  return String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function readStoredToken() {
  try {
    const localTok = localStorage.getItem(ADMIN_TOKEN_KEY);
    if (localTok) return localTok;
  } catch {}
  try {
    return sessionStorage.getItem(ADMIN_TOKEN_KEY) || "";
  } catch {
    return "";
  }
}

function persistStoredToken(tok) {
  try {
    localStorage.setItem(ADMIN_TOKEN_KEY, tok);
    try { sessionStorage.removeItem(ADMIN_TOKEN_KEY); } catch {}
    return;
  } catch {}
  try {
    sessionStorage.setItem(ADMIN_TOKEN_KEY, tok);
  } catch {}
}

function clearStoredToken() {
  try { localStorage.removeItem(ADMIN_TOKEN_KEY); } catch {}
  try { sessionStorage.removeItem(ADMIN_TOKEN_KEY); } catch {}
}

function captureTokenFromUrl() {
  try {
    const u = new URL(window.location.href);
    let tok = u.searchParams.get("token") || "";
    if (!tok && u.hash.includes("token=")) {
      const idx = u.hash.indexOf("token=");
      const part = u.hash.slice(idx + 6).split("&")[0];
      tok = decodeURIComponent(part || "");
    }
    if (tok) {
      persistStoredToken(tok);
      u.searchParams.delete("token");
      if (u.hash.includes("token=")) u.hash = "#/agentnet";
      history.replaceState(null, "", `${u.pathname}${u.search}${u.hash}`);
      return tok;
    }
    return readStoredToken();
  } catch {
    return readStoredToken();
  }
}

const state = {
  token: captureTokenFromUrl(),
  remoteAuthRequired: false,
  snapshot: null,
  detail: null,
  selectedId: null,
  mode: "canvas",
  canvasSubView: "board",
  cohortFilter: "all",
  scopeFilter: "all",
  threadFilter: "all",
  rosterQuery: "",
  activeDoc: "SOUL.md",
  canvasFilter: "all",
  canvasScale: 1,
  canvasTx: 24,
  canvasTy: 24,
  animFrame: 0,
  walkthroughTimer: null,
  previewOverride: null,
  activeProvenanceItem: null,
  pulseUntil: 0,
  pulseTargetAgentId: null,
  pulseRoutePath: null,
  switchboard: null,
  sbTab: "all",
  sbEditingId: null,
  sbDraftPreset: "codex-relay",
};

const el = {
  btnBrandHome: document.getElementById("btn-brand-home"),
  portLabel: document.getElementById("an-port-label"),
  ssePill: document.getElementById("sse-pill"),
  btnUnlock: document.getElementById("btn-an-unlock"),
  unlockPopover: document.getElementById("an-unlock-popover"),
  unlockForm: document.getElementById("an-unlock-form"),
  tokenInput: document.getElementById("an-admin-token-input"),
  btnLock: document.getElementById("btn-an-lock"),
  btnUnlockClose: document.getElementById("btn-an-unlock-close"),

  modeStage: document.getElementById("btn-an-mode-stage"),
  modeCanvas: document.getElementById("btn-an-mode-canvas"),
  modeTelemetry: document.getElementById("btn-an-mode-telemetry"),
  viewStage: document.getElementById("an-mode-stage"),
  viewCanvas: document.getElementById("an-mode-canvas"),
  viewTelemetry: document.getElementById("an-mode-telemetry"),

  btnCanvasBoard: document.getElementById("btn-an-canvas-board"),
  btnCanvasTree: document.getElementById("btn-an-canvas-tree"),
  btnCanvasNewAgent: document.getElementById("btn-an-canvas-new-agent"),
  btnOAuthVault: document.getElementById("btn-an-oauth-vault"),
  btnDemoTriage: document.getElementById("btn-an-demo-triage"),
  snapzyBoard: document.getElementById("an-snapzy-board"),
  causalTreeWrap: document.getElementById("an-causal-tree-wrap"),
  inboxCount: document.getElementById("an-inbox-count"),
  inboxDropForm: document.getElementById("an-inbox-drop-form"),
  inboxInput: document.getElementById("an-inbox-input"),
  inboxSource: document.getElementById("an-inbox-source"),
  inboxList: document.getElementById("an-inbox-list"),
  svgInRouter: document.getElementById("an-svg-in-router"),
  hubRouter: document.getElementById("an-hub-router"),
  routerStatusPill: document.getElementById("an-router-status-pill"),
  routerActiveSlot: document.getElementById("an-router-active-slot"),
  routerRecent: document.getElementById("an-router-recent"),
  svgRouterYou: document.getElementById("an-svg-router-you"),
  hubYou: document.getElementById("an-hub-you"),
  youCount: document.getElementById("an-you-count"),
  youBody: document.getElementById("an-you-body"),
  snapzyBusWrap: document.getElementById("an-snapzy-bus-wrap"),
  snapzyBusSvg: document.getElementById("an-snapzy-bus-svg"),
  snapzyLanes: document.getElementById("an-snapzy-lanes"),

  agentsCount: document.getElementById("an-agents-count"),
  agentFilter: document.getElementById("an-agent-filter"),
  sidebarList: document.getElementById("an-sidebar-list"),
  btnNewAgent: document.getElementById("btn-an-new-agent"),
  btnClearCohort: document.getElementById("btn-an-clear-cohort"),
  cohortPills: document.getElementById("an-cohort-pills"),
  scopeSwitch: document.getElementById("an-scope-switch"),
  btnConnectPeer: document.getElementById("btn-an-connect-peer"),

  stageTitle: document.getElementById("an-stage-title"),
  stageSub: document.getElementById("an-stage-sub"),
  threadChips: document.getElementById("an-thread-chips"),
  btnDemoWalkthrough: document.getElementById("btn-an-demo-walkthrough"),
  btnTriggerSpec: document.getElementById("btn-an-trigger-spec"),
  btnRefresh: document.getElementById("btn-an-refresh"),

  fastpathPct: document.getElementById("an-fastpath-pct"),
  savedTokens: document.getElementById("an-saved-tokens"),
  synergyPixelBar: document.getElementById("an-synergy-pixelbar"),
  kpiThreads: document.getElementById("kpi-threads"),
  kpiBatch: document.getElementById("kpi-batch"),
  kpiFastHits: document.getElementById("kpi-fast-hits"),
  kpiWorkers: document.getElementById("kpi-workers"),
  kpiFiltered: document.getElementById("kpi-filtered"),
  kpiBlobs: document.getElementById("kpi-blobs"),

  poolSummary: document.getElementById("an-pool-summary"),
  workerPoolGrid: document.getElementById("an-worker-pool-grid"),
  bgTruthCard: document.getElementById("an-bg-truth-card"),
  bgEpochBadge: document.getElementById("an-bg-epoch-badge"),
  bgTruthMeta: document.getElementById("an-bg-truth-meta"),
  bgDeltasList: document.getElementById("an-bg-deltas-list"),
  bgSpillsRow: document.getElementById("an-bg-spills-row"),
  streamFilterLabel: document.getElementById("an-stream-filter-label"),
  streamList: document.getElementById("an-stream-list"),
  composerForm: document.getElementById("an-composer-form"),
  composerChannel: document.getElementById("an-composer-channel"),
  composerThread: document.getElementById("an-composer-thread"),
  composerInput: document.getElementById("an-composer-input"),

  canvasSvg: document.getElementById("an-canvas-svg"),
  canvasViewport: document.getElementById("an-canvas-viewport"),
  canvasDetailBody: document.getElementById("an-canvas-detail-body"),
  waffleChart: document.getElementById("an-waffle-chart"),
  dotmatrixChart: document.getElementById("an-dotmatrix-chart"),
  docEditor: document.getElementById("an-doc-editor"),
  docStatus: document.getElementById("an-doc-status"),
  btnSaveDoc: document.getElementById("btn-an-save-doc"),
  policyBatchMs: document.getElementById("an-policy-batch-ms"),
  policyBatchMax: document.getElementById("an-policy-batch-max"),
  policyImWords: document.getElementById("an-policy-im-words"),
  btnSavePolicy: document.getElementById("btn-an-save-policy"),

  overviewOwner: document.getElementById("an-overview-owner"),
  btnCycleArchetype: document.getElementById("btn-an-cycle-archetype"),
  overviewCanvas: document.getElementById("an-overview-canvas"),
  overviewName: document.getElementById("an-overview-name"),
  overviewSlug: document.getElementById("an-overview-slug"),
  activityBadge: document.getElementById("an-activity-badge"),
  taskTitle: document.getElementById("an-task-title"),
  taskSubtitle: document.getElementById("an-task-subtitle"),
  pauseBtn: document.getElementById("an-pause-btn"),
  segBar: document.getElementById("an-seg-bar"),
  combBar: document.getElementById("an-comb-bar"),
  stepLabel: document.getElementById("an-step-label"),
  tokensLabel: document.getElementById("an-tokens-label"),
  approvalCard: document.getElementById("an-approval-card"),
  approvalMeta: document.getElementById("an-approval-meta"),
  approvalSummary: document.getElementById("an-approval-summary"),
  approvalDetail: document.getElementById("an-approval-detail"),
  btnDecline: document.getElementById("btn-an-decline"),
  btnApprove: document.getElementById("btn-an-approve"),
  toolsUsesLabel: document.getElementById("an-tools-uses-label"),
  toolsGrid: document.getElementById("an-tools-grid"),
  footerLive: document.getElementById("an-footer-live"),
  btnMessageAgent: document.getElementById("btn-an-message-agent"),

  wdHealthPill: document.getElementById("an-wd-health-pill"),
  wdComb: document.getElementById("an-wd-comb"),
  wdDiagnosis: document.getElementById("an-wd-diagnosis"),
  btnWdTick: document.getElementById("btn-an-wd-tick"),
  wdAskForm: document.getElementById("an-wd-ask-form"),
  wdQuestion: document.getElementById("an-wd-question"),

  originPubCnt: document.getElementById("an-origin-pub-cnt"),
  originTenCnt: document.getElementById("an-origin-ten-cnt"),
  originScrubCnt: document.getElementById("an-origin-scrub-cnt"),
  originQuotaBar: document.getElementById("an-origin-quota-bar"),
  btnShareModal: document.getElementById("btn-an-share-modal"),

  createModal: document.getElementById("create-agent-modal"),
  createForm: document.getElementById("create-agent-form"),
  newAgentName: document.getElementById("new-agent-name"),
  newAgentId: document.getElementById("new-agent-id"),
  newAgentSubdomainPreview: document.getElementById("new-agent-subdomain-preview"),
  newAgentRole: document.getElementById("new-agent-role"),
  newAgentCaps: document.getElementById("new-agent-caps"),
  newAgentArchetype: document.getElementById("new-agent-archetype"),
  newAgentModelHint: document.getElementById("new-agent-model-hint"),
  newAgentError: document.getElementById("new-agent-error"),
  peerModal: document.getElementById("connect-peer-modal"),
  peerAddForm: document.getElementById("peer-add-form"),
  shareModal: document.getElementById("share-modal"),
  sharePubForm: document.getElementById("share-publish-form"),
  shareTenantForm: document.getElementById("share-tenant-form"),
  recallModal: document.getElementById("recall-modal"),
  recallBody: document.getElementById("recall-modal-body"),
  oauthModal: document.getElementById("oauth-vault-modal"),
  oauthList: document.getElementById("oauth-vault-list"),
  sbRolesGrid: document.getElementById("sb-roles-grid"),
  sbApplyRunning: document.getElementById("sb-apply-running"),
  btnSbSaveRoles: document.getElementById("btn-sb-save-roles"),
  sbEditorPanel: document.getElementById("sb-editor-panel"),
  sbEditorTitle: document.getElementById("sb-editor-title"),
  sbPresetChips: document.getElementById("sb-preset-chips"),
  sbPresetHint: document.getElementById("sb-preset-hint"),
  sbProviderForm: document.getElementById("sb-provider-form"),
  sbEdName: document.getElementById("sb-ed-name"),
  sbEdBaseUrl: document.getElementById("sb-ed-baseurl"),
  sbEdApiKey: document.getElementById("sb-ed-apikey"),
  btnSbToggleEye: document.getElementById("btn-sb-toggle-eye"),
  sbEdId: document.getElementById("sb-ed-id"),
  sbEdApi: document.getElementById("sb-ed-api"),
  sbEdApiKeyEnv: document.getElementById("sb-ed-apikey-env"),
  sbEdModels: document.getElementById("sb-ed-models"),
  sbEdHeaders: document.getElementById("sb-ed-headers"),
  sbProbeBanner: document.getElementById("sb-editor-probe-result"),
  btnSbProbeDraft: document.getElementById("btn-sb-probe-draft"),
  btnSbAddProvider: document.getElementById("btn-sb-add-provider"),
  workerModal: document.getElementById("worker-inspector-modal"),
  wkTitle: document.getElementById("wk-ins-title"),
  wkPulseMeta: document.getElementById("wk-ins-pulse-meta"),
  wkPulseBox: document.getElementById("wk-ins-pulse-box"),
  wkSteerForm: document.getElementById("wk-steer-form"),
  wkSteerInput: document.getElementById("wk-steer-input"),
  wkSwitchForm: document.getElementById("wk-switch-model-form"),
  wkSwitchInput: document.getElementById("wk-switch-model-input"),
  wkSpills: document.getElementById("wk-ins-spills"),
  wkHandActions: document.getElementById("wk-ins-hand-actions"),
  wkPre: document.getElementById("wk-ins-pre"),
  provModal: document.getElementById("provenance-modal"),
  provSourceBadge: document.getElementById("prov-source-badge"),
  provAge: document.getElementById("prov-age"),
  provTitle: document.getElementById("prov-title"),
  provSummary: document.getElementById("prov-summary"),
  btnProvExpand: document.getElementById("btn-prov-expand"),
  provDetailPre: document.getElementById("prov-detail-pre"),
  provFrom: document.getElementById("prov-from"),
  provSource: document.getElementById("prov-source"),
  provReceived: document.getElementById("prov-received"),
  provStatus: document.getElementById("prov-status"),
  provAgent: document.getElementById("prov-agent"),
  provSandbox: document.getElementById("prov-sandbox"),
  provWhy: document.getElementById("prov-why"),
  provSortedBy: document.getElementById("prov-sorted-by"),
  provRouteMode: document.getElementById("prov-route-mode"),
  provLeadSession: document.getElementById("prov-lead-session"),
  provReplyForm: document.getElementById("prov-reply-form"),
  provReplyInput: document.getElementById("prov-reply-input"),
  btnProvOpenStage: document.getElementById("btn-prov-open-stage"),
  provReassignSelect: document.getElementById("prov-reassign-select"),
  btnProvReassign: document.getElementById("btn-prov-reassign"),
  btnProvEscalate: document.getElementById("btn-prov-escalate"),
  btnProvReplay: document.getElementById("btn-prov-replay"),

  toast: document.getElementById("toast"),
  toastMsg: document.getElementById("toast-msg"),
};

let toastTimer = null;
function showToast(msg) {
  if (!el.toast) return;
  el.toastMsg.textContent = String(msg);
  el.toast.classList.remove("hidden");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.add("hidden"), 2800);
}

function isLoopbackLocation() {
  const host = String(window.location.hostname || "").trim().toLowerCase();
  return (
    host === "127.0.0.1" ||
    host === "localhost" ||
    host === "::1" ||
    host === "[::1]" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

function isTailnetAutoAuth() {
  return !state.remoteAuthRequired && Boolean(state.snapshot?.auth?.tailnet_auto_auth);
}

function canWriteAdmin() {
  if (state.token) return true;
  if (state.remoteAuthRequired) return false;
  if (isTailnetAutoAuth()) return true;
  if (state.snapshot?.auth?.loopback_auto_auth === false) return false;
  return isLoopbackLocation();
}

function renderAuthPill() {
  if (!el.btnUnlock) return;
  const tailnetOk = isTailnetAutoAuth();
  const loopbackOk = isLoopbackLocation() && !state.remoteAuthRequired && state.snapshot?.auth?.loopback_auto_auth !== false;
  if (tailnetOk && !state.token) {
    const login = state.snapshot?.auth?.tailnet_login || "";
    el.btnUnlock.textContent = "TAILNET · 私网免密";
    el.btnUnlock.className = "an-auth-pill local tailnet";
    el.btnUnlock.title = login
      ? `Tailnet Zero-Trust 自动鉴权 (${login})`
      : "Tailnet Zero-Trust 自动鉴权";
  } else if (loopbackOk && !state.token) {
    el.btnUnlock.textContent = "LOCAL · 本机免密";
    el.btnUnlock.className = "an-auth-pill local";
    el.btnUnlock.title = "本机 127.0.0.1 / localhost 同源自动签发 admin 权限";
  } else if (state.token) {
    el.btnUnlock.textContent = "🔓 远程已解锁";
    el.btnUnlock.className = "an-auth-pill unlocked";
    el.btnUnlock.title = "已配置 Bearer Token";
  } else {
    el.btnUnlock.textContent = "🔒 远程 Token";
    el.btnUnlock.className = "an-auth-pill remote";
    el.btnUnlock.title = "点击粘贴远程访问 admin.token";
  }
}

async function apiGet(url) {
  const headers = { Accept: "application/json", "X-AgentNet-UI": "1" };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const res = await fetch(url, { headers });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 || res.status === 403) {
    state.remoteAuthRequired = true;
    renderAuthPill();
  } else if (res.ok) {
    state.remoteAuthRequired = false;
  }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function apiAdmin(url, { method = "POST", body = {}, allowLogicalFalse = false } = {}) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "X-AgentNet-UI": "1",
  };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const res = await fetch(url, { method, headers, body: method === "DELETE" ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 || res.status === 403) {
    state.remoteAuthRequired = true;
    renderAuthPill();
    el.unlockPopover?.classList.remove("hidden");
    throw new Error(data.error || "请先点击右上角 🔒 远程 Token 输入 admin.token");
  }
  if (!res.ok || (!allowLogicalFalse && data.ok === false)) {
    throw new Error(data.error || data.errorHint || `HTTP ${res.status}`);
  }
  return data;
}

function detectSubdomainSaFromLocation() {
  const host = String(window.location.hostname || "").trim().toLowerCase();
  if (!host || host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]" || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.endsWith(".ts.net")) {
    return null;
  }
  if (host.endsWith(".localhost")) {
    const sub = host.slice(0, -".localhost".length).split(".")[0];
    return /^[a-z0-9-]+$/.test(sub) ? sub : null;
  }
  const parts = host.split(".");
  if (parts.length >= 3 && /^[a-z0-9-]+$/.test(parts[0])) {
    return parts[0];
  }
  return null;
}

const LEGACY_CLI_AGENT_IDS_UI = new Set(["agy", "codex", "dsh", "claude", "omp"]);

function slugifySaId(raw) {
  return String(raw || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
}

function getAgentDisplayName(agentId) {
  const clean = String(agentId || "").trim();
  if (!clean) return "";
  const found = getNormalizedAgentsForView().find((a) => a.agent_id === clean || a.sa_id === clean);
  return found?.name || found?.displayName || clean;
}

function getNormalizedAgentsForView() {
  const snap = state.snapshot || {};
  const legacyAgents = (Array.isArray(snap.agents) ? snap.agents : []).filter(
    (a) => a?.agent_id && !LEGACY_CLI_AGENT_IDS_UI.has(String(a.agent_id).toLowerCase()),
  );
  const nodeAgents = (Array.isArray(snap.node_agents) ? snap.node_agents : []).filter(
    (sa) => sa?.sa_id && !LEGACY_CLI_AGENT_IDS_UI.has(String(sa.sa_id).toLowerCase()),
  );
  const supMap = new Map(legacyAgents.map((a) => [a.agent_id, a]));
  const seen = new Set();
  const out = [];

  for (const sa of nodeAgents) {
    const sup = supMap.get(sa.sa_id) || null;
    seen.add(sa.sa_id);
    const resolvedName = sa.name || sa.displayName || sup?.name || sup?.displayName || sa.sa_id;
    out.push({
      ...(sup || {}),
      agent_id: sa.sa_id,
      sa_id: sa.sa_id,
      name: resolvedName,
      displayName: resolvedName,
      purpose: sa.purpose || sup?.purpose || sup?.role || "",
      role: sa.purpose || sup?.role || `${sa.subdomain || sa.sa_id}.agents.example.com`,
      capabilities: Array.isArray(sa.capabilities) ? sa.capabilities : sup?.capabilities || [],
      topics: Array.isArray(sa.topics) ? sa.topics : sup?.topics || [],
      subdomain: sa.subdomain || sa.sa_id,
      leadSessionId: sa.leadSessionId || sup?.leadSessionId || null,
      leadModel: sa.leadModel || sup?.leadModel || null,
      partnerModel: sa.partnerModel || sup?.partnerModel || null,
      bg: sa.bg || sup?.bg || null,
      pixel_color: sa.pixel_color || sup?.pixel_color || null,
      avatar_archetype: sa.avatar_archetype || sa.overview?.avatar_archetype || sup?.avatar_archetype || null,
      agent_preset: sup?.agent_preset || "lead",
      model_route: sa.leadModel
        ? `${sa.leadModel.provider}/${sa.leadModel.model}`
        : sup?.model_route || "deepseek-account/deepseek-v4-pro",
      cli_driver: sup?.cli_driver || "dsh",
      sandbox_driver: sup?.sandbox_driver || "sandbox-dir",
      mode: sup?.mode || "on_demand",
      state: sup?.state || sa.status || "active",
      active_workers: Number(sa.activeWorkers ?? sa.active_workers ?? sup?.active_workers ?? 0),
      thread_count: Number(
        sa.thread_count ??
          sup?.thread_count ??
          (snap.v4?.threads || []).filter((t) => (t.sa_id || t.target_agent_id) === sa.sa_id).length,
      ),
      fast_path_bypasses: Number(sa.fast_path_bypasses ?? sup?.fast_path_bypasses ?? 0),
      overview: sa.overview || sup?.overview || null,
      _isNodeSuperAgent: true,
    });
  }

  for (const a of legacyAgents) {
    if (seen.has(a.agent_id)) continue;
    const resolvedName = a.name || a.displayName || a.agent_id;
    out.push({
      ...a,
      sa_id: a.sa_id || a.agent_id,
      subdomain: a.subdomain || a.agent_id,
      name: resolvedName,
      displayName: resolvedName,
      purpose: a.purpose || a.role || "",
    });
  }

  return out;
}

function renderReadOnlyModelBadgesHtml(agent) {
  const lm = agent?.leadModel;
  const pm = agent?.partnerModel;
  const bg = agent?.bg;
  const parts = [];
  if (lm?.model) {
    parts.push(`<span class="an-model-badge" title="Read-only Lead Model (${esc(lm.provider || "deepseek")})">Lead: ${esc(lm.model)}</span>`);
  }
  if (pm?.model) {
    parts.push(`<span class="an-model-badge partner" title="Read-only Partner Model (${esc(pm.provider || "deepseek")})">Partner: ${esc(pm.model)}</span>`);
  }
  if (bg && bg.activeEpoch !== undefined) {
    parts.push(`<span class="an-model-badge bg">BG v${Number(bg.activeEpoch)} (+${Number(bg.deltaCount || 0)})</span>`);
  }
  return parts.join("");
}

function getSelectedAgent() {
  const list = getNormalizedAgentsForView();
  if (!list.length) return null;
  return list.find((a) => a.agent_id === state.selectedId) || list[0];
}

function resolveCurrentOverview() {
  const selected = getSelectedAgent();
  const detailMatches = Boolean(selected && state.detail?.agent?.agent_id === selected.agent_id);
  const base =
    (detailMatches ? state.detail?.overview : null) ||
    selected?.overview || {
      agent_id: state.selectedId || "agent",
      avatar_archetype: "otto_exec",
      activity_state: "IDLE",
      paused: false,
      current_task: {
        title: "Choosing the next task",
        subtitle: "Listening for triggers",
        step_index: 0,
        step_total: 4,
        elapsed_sec: 0,
        progress_ratio: 0,
        tokens_used: 0,
      },
      tools_telemetry: {
        actions_today: 0,
        tools: TOOL_META.map((t) => ({ ...t, uses_today: 0, state: "IDLE" })),
      },
      pending_approval: null,
    };
  if (state.previewOverride && state.previewOverride.agent_id === base.agent_id) {
    return state.previewOverride.overview;
  }
  return base;
}

function renderPixelShareBar(container, counts = [6, 4, 3, 2]) {
  if (!container) return;
  const total = Math.max(1, counts.reduce((a, b) => a + b, 0));
  const classes = ["green", "blue", "amber", "orange"];
  const cells = [];
  for (let i = 0; i < 4; i += 1) {
    const segs = Math.round((counts[i] / total) * 24);
    for (let k = 0; k < segs && cells.length < 24; k += 1) {
      cells.push(classes[i]);
    }
  }
  while (cells.length < 24) cells.push("");
  container.innerHTML = cells.map((c) => `<span class="an-px-cell ${c}"></span>`).join("");
}

function renderRoster() {
  const snap = state.snapshot;
  if (!snap || !el.sidebarList) return;
  const agents = getNormalizedAgentsForView();
  const query = state.rosterQuery.trim().toLowerCase();
  const filtered = agents.filter((a) => {
    if (query && !`${a.agent_id} ${a.subdomain || ""} ${a.name || ""} ${a.displayName || ""} ${a.purpose || ""} ${a.role || ""}`.toLowerCase().includes(query)) {
      return false;
    }
    if (state.scopeFilter === "local") return true;
    return true;
  });

  if (el.agentsCount) el.agentsCount.textContent = String(agents.length);
  if (!filtered.length) {
    el.sidebarList.innerHTML = `<div class="muted" style="font-size:11px;padding:8px">暂无匹配的 Super Agent，点击右上 [+ 新建 Super Agent] 创建。</div>`;
    return;
  }

  el.sidebarList.innerHTML = filtered
    .map((a) => {
      const isActive = a.agent_id === state.selectedId;
      const ov = a.overview || {};
      const st = String(ov.activity_state || "IDLE").toUpperCase();
      const dotCls =
        st === "NEEDS_APPROVAL"
          ? "approval"
          : st === "WORKING"
          ? "working"
          : st === "PAUSED"
          ? "paused"
          : "";
      const twLabel = `T:${Number(a.thread_count || 0)} · W:${Number(a.active_workers || 0)} · ⚡${Number(a.fast_path_bypasses || 0)}`;
      const displayName = a.name || a.displayName || a.agent_id;
      const slug = a.subdomain || a.agent_id;
      const roleSub = a.purpose || a.role || (a.leadModel?.model ? `${a.leadModel.model} / ${a.partnerModel?.model || "deepseek-flash"}` : "");
      return `
        <button type="button" class="an-agent-row ${isActive ? "active" : ""}" data-agent-id="${esc(a.agent_id)}">
          <canvas class="an-mini-avatar" width="28" height="28" data-mini-agent="${esc(a.agent_id)}"></canvas>
          <div class="an-agent-meta">
            <div class="an-agent-name-row">
              <span class="an-agent-name">${esc(displayName)}</span>
              <span class="an-agent-slug mono">@${esc(slug)}</span>
            </div>
            <div class="an-agent-role">${esc(roleSub)}</div>
          </div>
          <div class="an-agent-right">
            <span class="an-status-dot ${dotCls}"></span>
            <span class="an-tw-pill">${esc(twLabel)}</span>
          </div>
        </button>`;
    })
    .join("");

  el.sidebarList.querySelectorAll(".an-agent-row").forEach((btn) => {
    btn.addEventListener("click", () => {
      const aid = btn.getAttribute("data-agent-id");
      if (aid) {
        state.selectedId = aid;
        state.previewOverride = null;
        state.threadFilter = "all";
        void loadDetail(aid);
        renderAll();
      }
    });
  });

  // Render mini pixel avatars + optional Peers/BYOM rows when scope=peers
  if (state.scopeFilter === "peers") {
    const byom = snap.v4?.byom_nodes || [];
    const remotes = snap.remote_agents || [];
    if (byom.length || remotes.length) {
      const extraHtml = [
        ...remotes.map((r) => `<div class="an-code-box" style="margin-top:4px"><strong>Peer: ${esc(r.address)}</strong><div class="muted">${esc(r.role || r.cli_driver)}</div></div>`),
        ...byom.map((b) => `<div class="an-code-box" style="margin-top:4px"><strong>BYOM: ${esc(b.label || b.node_id)}</strong><div class="muted">${esc(b.kind)} · execs=${Number(b.exec_count || 0)}</div></div>`),
      ].join("");
      el.sidebarList.insertAdjacentHTML("beforeend", extraHtml);
    }
  }

  paintAllSpriteCanvases();
}

function renderLeftCohortCounts() {
  const v4 = state.snapshot?.v4 || {};
  const rsList = v4.router_sessions || [];
  const fastHits = rsList.reduce((acc, s) => acc + Number(s.stats?.fast_path_bypasses || 0), 0);
  const batches = rsList.reduce((acc, s) => acc + Number(s.stats?.triggers_batched || 0), 0);
  const specCnt = (v4.workers || []).filter((w) => w.speculative).length;
  const tenantCnt = (state.snapshot?.tenants || []).length;

  const setText = (id, v) => {
    const node = document.getElementById(id);
    if (node) node.textContent = String(v);
  };
  setText("cohort-cnt-fast", fastHits);
  setText("cohort-cnt-batch", batches);
  setText("cohort-cnt-spec", specCnt);
  setText("cohort-cnt-tenant", tenantCnt);
}

function renderCenterStage() {
  const agent = getSelectedAgent();
  const v4 = state.snapshot?.v4 || {};
  const detailMatches = Boolean(agent && state.detail?.agent?.agent_id === agent.agent_id);
  const threads = detailMatches
    ? state.detail?.threads || []
    : (v4.threads || []).filter((t) => !agent || t.target_agent_id === agent.agent_id);
  const workers = detailMatches
    ? state.detail?.workers || []
    : (v4.workers || []).filter((w) => !agent || w.agent_id === agent.agent_id);

  const nodeMatch = (state.snapshot?.node_agents || []).find((sa) => sa.sa_id === agent?.agent_id) || null;
  const detailBg = detailMatches ? state.detail?.bg : null;
  const bg = detailBg || nodeMatch?.bg || agent?.bg || null;
  const leadModel = detailMatches ? state.detail?.agent?.leadModel || nodeMatch?.leadModel : agent?.leadModel;
  const partnerModel = detailMatches ? state.detail?.agent?.partnerModel || nodeMatch?.partnerModel : agent?.partnerModel;

  if (el.stageTitle) el.stageTitle.textContent = agent ? agent.name || agent.displayName || agent.agent_id : "AgentNet v4";
  if (el.stageSub) {
    const modelStr = leadModel?.model
      ? `Lead:${leadModel.model} / Partner:${partnerModel?.model || "deepseek-flash"}`
      : agent?.cli_driver || "dsh";
    const slug = agent?.subdomain || agent?.agent_id || "";
    el.stageSub.textContent = agent
      ? `@${slug} · ${modelStr} · ${threads.length} threads · ${workers.length} workers`
      : "No Super Agent selected";
  }

  // Panel A2.5: 3-Layer Cache-Invariant Background Truth
  if (el.bgTruthCard) {
    if (!agent || !bg) {
      if (el.bgEpochBadge) el.bgEpochBadge.textContent = "No BG Truth";
      if (el.bgTruthMeta) el.bgTruthMeta.textContent = "Select a Super Agent to inspect L0 Epoch + L1 YAMATO Deltas.";
      if (el.bgDeltasList) el.bgDeltasList.innerHTML = "";
      if (el.bgSpillsRow) el.bgSpillsRow.innerHTML = "";
    } else {
      const epoch = Number(bg.activeEpoch || 1);
      const deltas = Array.isArray(bg.recentDeltas) ? bg.recentDeltas : Array.isArray(bg.deltas) ? bg.deltas : [];
      const deltaCnt = Number(bg.deltaCount ?? deltas.length);
      if (el.bgEpochBadge) el.bgEpochBadge.textContent = `Epoch v${epoch} · +${deltaCnt} deltas`;
      if (el.bgTruthMeta) {
        const prefixShort = bg.latestPrefixSha256 ? String(bg.latestPrefixSha256).slice(0, 12) : "-";
        const leadSess = agent.leadSessionId || state.detail?.super_agent?.leadSessionId || "-";
        el.bgTruthMeta.innerHTML = `
          ${renderReadOnlyModelBadgesHtml({ leadModel, partnerModel, bg })}
          <span>Prefix SHA-256: <code>${esc(prefixShort)}</code></span>
          <span>Lead: <code>${esc(leadSess)}</code></span>
          <span>Tokens: ~${Number(bg.deltaApproxTokens || 0)}</span>
        `;
      }
      if (el.bgDeltasList) {
        el.bgDeltasList.innerHTML = deltas.length
          ? deltas
              .slice(-6)
              .reverse()
              .map((d) => {
                const cons = (d.constraintsAndDeadEnds || []).length
                  ? `<div class="mono" style="color:#fbbf24;font-size:10px">Constraints: ${esc(d.constraintsAndDeadEnds.join(" | "))}</div>`
                  : "";
                const files = (d.changedFiles || []).length
                  ? `<div class="mono muted" style="font-size:10px">Files: ${esc(d.changedFiles.join(", "))}</div>`
                  : "";
                return `
                  <div class="an-bg-delta-item">
                    <div style="display:flex;justify-content:space-between;gap:8px">
                      <strong class="mono">#${Number(d.seq || 0)} · ${esc(d.status || "completed")} · wid=${esc(d.wid || "-")}</strong>
                      <span class="mono muted">exit=${d.exitCode ?? "-"} ${d.verifyCmd ? `· ${esc(d.verifyCmd)}` : ""}</span>
                    </div>
                    <div style="color:#e4e4e7">${esc(d.summary || "(empty summary)")}</div>
                    ${files}
                    ${cons}
                  </div>`;
              })
              .join("")
          : `<div class="muted" style="font-size:11px">Epoch v${epoch} L0 base frozen cleanly; no YAMATO deltas appended yet.</div>`;
      }
      const spills = Array.isArray(bg.spillLocators) ? bg.spillLocators : [];
      if (el.bgSpillsRow) {
        el.bgSpillsRow.innerHTML = spills.length
          ? spills
              .slice(0, 8)
              .map(
                (loc) =>
                  `<button type="button" class="an-spill-chip mono" data-bg-spill="${esc(loc)}">📎 ${esc(loc)}</button>`,
              )
              .join("")
          : "";
        el.bgSpillsRow.querySelectorAll("[data-bg-spill]").forEach((btn) => {
          btn.addEventListener("click", async () => {
            const loc = btn.getAttribute("data-bg-spill");
            if (!loc) return;
            try {
              const sp = await apiGet(`/spills/${encodeURIComponent(loc)}`);
              if (el.recallBody) el.recallBody.textContent = sp.content || JSON.stringify(sp, null, 2);
              el.recallModal?.classList.remove("hidden");
            } catch (err) {
              showToast(err.message);
            }
          });
        });
      }
    }
  }

  if (el.threadChips) {
    const chips = [
      `<button class="an-thread-chip ${state.threadFilter === "all" ? "active" : ""}" type="button" data-thread="all">All Threads</button>`,
      ...threads.slice(0, 8).map(
        (th) => `<button class="an-thread-chip ${state.threadFilter === th.thread_id ? "active" : ""}" type="button" data-thread="${esc(th.thread_id)}">${esc(th.kind === "github_pr" ? "PR " : "")}${esc(th.thread_id)}${th.takeover_by_human ? " ⏸" : ""}</button>`,
      ),
    ];
    el.threadChips.innerHTML = chips.join("");
    el.threadChips.querySelectorAll(".an-thread-chip").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.threadFilter = btn.getAttribute("data-thread") || "all";
        if (el.composerThread) {
          el.composerThread.value = state.threadFilter === "all" ? "" : state.threadFilter;
        }
        renderCenterStage();
      });
    });
  }

  // Panel A1 KPIs
  const rs = (detailMatches ? state.detail?.router_session : null) || (v4.router_sessions || []).find((s) => s.agent_id === agent?.agent_id) || {};
  const fallbackTimeline = (state.snapshot?.traces || [])
    .flatMap((tr) => tr.hops || [])
    .filter((h) => !agent || h.from === agent.agent_id || h.to === agent.agent_id || h.resolved_to === agent.agent_id);
  const timeline = detailMatches ? state.detail?.timeline || [] : fallbackTimeline;
  const fastHits = Number(rs.stats?.fast_path_bypasses || 0);
  const batched = Number(rs.stats?.triggers_batched || 0);
  const totalRouted = fastHits + batched;
  const pct = totalRouted > 0 ? Math.round((fastHits / totalRouted) * 100) : 0;
  const filtered0 = Number(v4.fast_filter?.stats?.dropped || 0);
  const savedTokens = fastHits * 420 + filtered0 * 180;
  if (el.fastpathPct) el.fastpathPct.textContent = `${pct}%`;
  if (el.savedTokens) el.savedTokens.textContent = String(savedTokens);
  if (el.kpiThreads) el.kpiThreads.textContent = String(threads.length);
  if (el.kpiBatch) el.kpiBatch.textContent = Number(rs.stats?.avg_batch_size || 0).toFixed(1);
  if (el.kpiFastHits) el.kpiFastHits.textContent = String(fastHits);
  if (el.kpiWorkers) el.kpiWorkers.textContent = String(workers.length);
  if (el.kpiFiltered) el.kpiFiltered.textContent = String(filtered0);
  if (el.kpiBlobs) el.kpiBlobs.textContent = String(state.snapshot?.summary?.dlq_count !== undefined ? timeline.filter((t) => t.trigger_id).length : 0);

  const specWorkers = workers.filter((w) => w.speculative).length;
  renderPixelShareBar(el.synergyPixelBar, [
    Math.max(1, fastHits),
    Math.max(1, batched),
    specWorkers,
    filtered0,
  ]);

  // Panel A2 Worker Sandbox Pool & Thread Takeover
  if (el.poolSummary) {
    const liveW = workers.filter((w) => w.status === "running" || w.status === "idle").length;
    el.poolSummary.textContent = `${liveW} live / ${workers.length} total`;
  }
  if (el.workerPoolGrid) {
    if (!workers.length) {
      el.workerPoolGrid.innerHTML = `<div class="muted" style="font-size:11px">当前无 Worker 记录。发送 Trigger 或点击右上角 [🧪 触发投机试修] 立即观测并发沙盒。</div>`;
    } else {
      const wdReports = v4.watchdog?.recent_reports || [];
      el.workerPoolGrid.innerHTML = workers
        .slice(0, 8)
        .map((w) => {
          const th = threads.find((t) => t.thread_id === w.thread_id);
          const rep = wdReports.find((r) => r.worker_id === w.worker_id);
          const ticksFilled = w.status === "running" ? 8 : w.status === "succeeded" || w.status === "idle" ? 12 : 4;
          const tickClass = w.speculative ? "spec" : "on";
          const ticksHtml = Array.from({ length: 12 }, (_, idx) => `<span class="${idx < ticksFilled ? tickClass : ""}"></span>`).join("");
          const isTaken = Boolean(th?.takeover_by_human);
          return `
            <div class="an-worker-card">
              <div class="an-worker-top">
                <span class="mono" style="font-weight:700;font-size:11px">${esc(w.worker_id)}</span>
                <span class="an-mono-badge mono">${esc(w.speculative ? "LayerFS CoW" : w.sandbox_driver || "dir")} · ${esc(w.status)}${w.activation_count ? ` · #${Number(w.activation_count)}` : ""}</span>
              </div>
              <div class="mono muted" style="font-size:10px">Thread: ${esc(w.thread_id || "-")} · Watchdog: ${esc(rep?.health_state || "healthy")}${w.stop_reason ? ` · stop: ${esc(w.stop_reason)}` : ""}</div>
              <div class="an-worker-ticks">${ticksHtml}</div>
              <div style="font-size:11px;color:#d4d4d8">${esc(w.output_preview || w.summary || "Sandboxed Worker ready")}</div>
              <div class="an-worker-actions">
                ${
                  w.thread_id
                    ? isTaken
                      ? `<button type="button" class="an-btn-emerald" data-action="resume-th" data-tid="${esc(w.thread_id)}">▶ 恢复自动派发</button>`
                      : `<button type="button" class="an-btn-amber" data-action="takeover-th" data-tid="${esc(w.thread_id)}">⏸ 接管暂停</button>`
                    : ""
                }
                <button type="button" class="an-btn-primary" data-action="inspect-wk" data-wid="${esc(w.wid || w.worker_id)}">🔬 白盒/Hand</button>
                <button type="button" class="an-btn-ghost" data-action="stop-wk" data-wid="${esc(w.worker_id)}">⏹ 终止 Worker</button>
                <button type="button" class="an-btn-ghost" data-action="recall-id" data-rid="${esc(w.worker_id)}">🔗 CAS 多跳召回</button>
              </div>
            </div>`;
        })
        .join("");

      el.workerPoolGrid.querySelectorAll("button[data-action]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const act = btn.getAttribute("data-action");
          try {
            if (act === "takeover-th") {
              const tid = btn.getAttribute("data-tid");
              await apiAdmin(`/api/threads/${encodeURIComponent(tid)}/takeover`, { body: { reason: "dashboard_takeover" } });
              showToast(`已接管暂停 Thread ${tid}`);
              await refreshAll();
            } else if (act === "resume-th") {
              const tid = btn.getAttribute("data-tid");
              await apiAdmin(`/api/threads/${encodeURIComponent(tid)}/resume`, { body: {} });
              showToast(`已恢复 Thread ${tid} 自动派发`);
              await refreshAll();
            } else if (act === "inspect-wk") {
              const wid = btn.getAttribute("data-wid");
              if (wid) await openWorkerInspector(wid, "current");
            } else if (act === "stop-wk") {
              const wid = btn.getAttribute("data-wid");
              await apiAdmin(`/api/workers/${encodeURIComponent(wid)}/stop`, { body: { reason: "dashboard_stop" } });
              showToast(`Worker ${wid} 已终止`);
              await refreshAll();
            } else if (act === "recall-id") {
              const rid = btn.getAttribute("data-rid");
              const data = await apiGet(`/api/refgraph/recall?id=${encodeURIComponent(rid)}&hops=2&expand_cas=1`);
              el.recallBody.textContent = JSON.stringify(data, null, 2);
              el.recallModal?.classList.remove("hidden");
            }
          } catch (err) {
            showToast(err.message);
          }
        });
      });
    }
  }

  // Panel A3 Unified Stream
  const visibleTimeline = timeline.filter((item) => {
    if (state.threadFilter !== "all" && item.thread_id !== state.threadFilter) return false;
    if (state.cohortFilter === "fast_path" && item.route_path !== "fast_path") return false;
    if (state.cohortFilter === "slow_path" && item.route_path !== "slow_path") return false;
    if (state.cohortFilter === "speculative" && !String(item.route_path || "").startsWith("speculative")) return false;
    if (state.cohortFilter === "tenant" && item.exchange_mode !== "published") return false;
    return true;
  });
  if (el.streamFilterLabel) {
    el.streamFilterLabel.textContent = `${state.cohortFilter.toUpperCase()} · ${state.threadFilter === "all" ? "ALL THREADS" : state.threadFilter}`;
  }
  if (el.streamList) {
    if (!visibleTimeline.length) {
      el.streamList.innerHTML = `<div class="muted" style="font-size:11px;padding:6px">暂无消息流。在下方输入框发送第一条 Trigger。</div>`;
    } else {
      el.streamList.innerHTML = visibleTimeline
        .slice(-25)
        .map((m) => {
          const rp = m.route_path || m.exchange_mode || "direct";
          const isFast = rp === "fast_path";
          const isSpec = rp.startsWith("speculative");
          const isErr = m.status === "failed" || m.status === "dead_lettered" || rp === "watchdog_intervention";
          const cls = isErr ? "err" : isFast ? "fast" : isSpec ? "spec" : "";
          const badgeColor = isErr ? "red" : isFast ? "green" : isSpec ? "amber" : "blue";
          const chTag = m.channel ? `[${m.channel.toUpperCase()}${m.channel === "im" ? " ≤100w" : ""}]` : "";
          const routeTag = isFast
            ? "⚡ Fast Path 0-Tok"
            : rp === "slow_path"
            ? `📦 Prefill Batch ×${m.batch_size || 1}`
            : rp === "speculative_discarded"
            ? "🧪 Speculative <10ms Discarded"
            : rp === "speculative_promoted"
            ? "🧪 Speculative Promoted"
            : rp;
          return `
            <div class="an-msg-bubble ${cls}">
              <div class="an-msg-head">
                <span class="an-ch-badge ${badgeColor}">${esc(routeTag)}</span>
                ${chTag ? `<span class="an-ch-badge">${esc(chTag)}</span>` : ""}
                <span class="mono muted">${esc(m.from)} → ${esc(m.resolved_to || m.to)}</span>
                ${m.thread_id ? `<span class="an-ch-badge">${esc(m.thread_id)}</span>` : ""}
                <span class="mono muted" style="margin-left:auto">${esc(m.status || "ok")}</span>
              </div>
              <div>${esc(m.text_preview || m.error || "(empty)")}</div>
              ${
                m.trigger_id
                  ? `<div><button type="button" class="an-link-tiny mono" data-recall-trigger="${esc(m.trigger_id)}">🔗 多跳召回 (${esc(m.trigger_id)})</button></div>`
                  : ""
              }
            </div>`;
        })
        .join("");

      el.streamList.querySelectorAll("button[data-recall-trigger]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          try {
            const id = btn.getAttribute("data-recall-trigger");
            const data = await apiGet(`/api/refgraph/recall?id=${encodeURIComponent(id)}&hops=2&expand_cas=1`);
            el.recallBody.textContent = JSON.stringify(data, null, 2);
            el.recallModal?.classList.remove("hidden");
          } catch (err) {
            showToast(err.message);
          }
        });
      });
    }
  }
}

function formatRelativeAge(isoStr) {
  if (!isoStr) return "now";
  const ms = Date.parse(isoStr);
  if (!Number.isFinite(ms)) return "now";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 45) return "now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86_400) return `${Math.floor(diffSec / 3600)}h`;
  return `${Math.floor(diffSec / 86_400)}d`;
}

function sourceBadgeInfo(channel) {
  const ch = String(channel || "cli").toLowerCase();
  if (ch === "im" || ch === "slack" || ch === "wechat") return { icon: "💬", label: "IM" };
  if (ch === "github_pr" || ch === "github" || ch === "pr") return { icon: "⌥", label: "GitHub" };
  if (ch === "main_chat" || ch === "dashboard" || ch === "you") return { icon: "✦", label: "Main Chat" };
  if (ch === "ci") return { icon: "⚙", label: "CI" };
  if (ch === "a2a") return { icon: "⇄", label: "A2A" };
  return { icon: ">_", label: "CLI" };
}

function agentAccentColor(agent) {
  if (agent?.pixel_color) return agent.pixel_color;
  const aid = String(agent?.agent_id || "").toLowerCase();
  const preset = String(agent?.agent_preset || aid).toLowerCase();
  if (preset === "router") return "#f97316";
  if (preset === "architect") return "#8b5cf6";
  if (preset === "coder") return "#10b981";
  if (preset === "researcher") return "#06b6d4";
  if (preset === "watchdog") return "#eab308";
  if (agent?.avatar_archetype === "jake_wizard") return "#60a5fa";
  if (agent?.avatar_archetype === "cyber_coder") return "#22c55e";
  if (agent?.avatar_archetype === "otto_exec") return "#ff5a1f";
  return "#60a5fa";
}

function pixel3x3Html(color, pattern = [1, 0, 1, 1, 1, 1, 0, 1, 0]) {
  return `<span class="an-px-3x3" aria-hidden="true">${pattern
    .map((on) => `<i style="background:${on ? esc(color) : "rgba(255,255,255,0.08)"}"></i>`)
    .join("")}</span>`;
}

function orderedSnapzyAgents() {
  const agents = [...getNormalizedAgentsForView()];
  const primaryId = String(state.snapshot?.primary_sa_id || "xiaoyu").toLowerCase();
  const rank = (a) => {
    const id = String(a.agent_id || "").toLowerCase();
    if (id === primaryId) return 0;
    if (id === "researcher") return 1;
    return 2;
  };
  agents.sort((a, b) => rank(a) - rank(b));
  return agents;
}

function selectAgentById(agentId) {
  const aid = String(agentId || "").trim();
  if (!aid) return;
  const changed = state.selectedId !== aid;
  state.selectedId = aid;
  state.previewOverride = null;
  state.threadFilter = "all";
  if (changed) {
    void loadDetail(aid);
  }
  renderRoster();
  renderCenterStage();
  renderRightInspector();
  if (state.mode === "canvas" && state.canvasSubView === "board") {
    document.querySelectorAll("#an-snapzy-lanes .an-agent-lane").forEach((lane) => {
      lane.classList.toggle("selected", lane.getAttribute("data-agent-id") === aid);
    });
  }
}

function findInboxItemById(itemId) {
  return (state.snapshot?.inbox_items || []).find((i) => i.item_id === itemId) || null;
}

function openProvenanceModal(item, { focusReply = false } = {}) {
  if (!item || !el.provModal) return;
  state.activeProvenanceItem = item;
  const src = sourceBadgeInfo(item.source_channel);
  if (el.provSourceBadge) el.provSourceBadge.textContent = `${src.icon} ${src.label}`;
  if (el.provAge) el.provAge.textContent = `◷ ${formatRelativeAge(item.received_at || item.updated_at)}`;
  if (el.provTitle) el.provTitle.textContent = item.title || item.text_preview || "Task";
  if (el.provSummary) el.provSummary.textContent = item.text || item.text_preview || "";
  if (el.provDetailPre) {
    el.provDetailPre.classList.add("hidden");
    el.provDetailPre.textContent = JSON.stringify(
      {
        item_id: item.item_id,
        thread_id: item.thread_id || null,
        trigger_id: item.trigger_id || null,
        worker_id: item.worker_id || null,
        cas_blob_ref: item.cas_blob_ref || null,
        reply_text: item.reply_text || null,
        execution_status: item.execution_status || item.status,
      },
      null,
      2,
    );
  }
  if (el.provFrom) el.provFrom.textContent = item.sender || "owner";
  if (el.provSource) el.provSource.textContent = `${src.label} (${item.source_channel || "cli"})`;
  if (el.provReceived) el.provReceived.textContent = item.received_at ? new Date(item.received_at).toLocaleString() : "-";
  if (el.provStatus) el.provStatus.textContent = `${item.status || "sorted"}${item.execution_status ? ` (${item.execution_status})` : ""}`;
  if (el.provAgent) {
    el.provAgent.textContent = item.target_agent_id
      ? `${getAgentDisplayName(item.target_agent_id)} (@${item.target_agent_id})`
      : "You (主 Chat)";
  }
  if (el.provSandbox) {
    el.provSandbox.textContent = item.worker_id
      ? `${item.sandbox_driver || "dir"} · ${item.worker_id}`
      : item.sandbox_driver || "dir";
  }
  if (el.provWhy) el.provWhy.textContent = item.why || "Router capability match";
  if (el.provSortedBy) el.provSortedBy.textContent = item.sorted_by || "Router · Capability Triage";
  if (el.provRouteMode) {
    el.provRouteMode.textContent = `${item.route_mode || item.route_path || "direct"} · ${Number(item.router_llm_calls ?? 0)} Router LLMs`;
  }
  if (el.provLeadSession) {
    el.provLeadSession.textContent = item.lead_session_id || item.worker_id || "-";
  }

  const agents = orderedSnapzyAgents();
  if (el.provReassignSelect) {
    el.provReassignSelect.innerHTML = agents.length
      ? agents
          .map(
            (a) =>
              `<option value="${esc(a.agent_id)}" ${a.agent_id === item.target_agent_id ? "selected" : ""}>${esc(a.name || a.displayName || a.agent_id)} (@${esc(a.subdomain || a.agent_id)})</option>`,
          )
          .join("")
      : `<option value="">暂无 Super Agent</option>`;
  }

  const isSynthetic = Boolean(item._synthetic);
  if (el.provReplyForm) el.provReplyForm.classList.toggle("hidden", isSynthetic);
  if (el.btnProvReassign) el.btnProvReassign.disabled = isSynthetic || !agents.length;
  if (el.btnProvEscalate) el.btnProvEscalate.disabled = isSynthetic;
  if (el.btnProvReplay) el.btnProvReplay.disabled = isSynthetic;
  if (el.provReplyInput) el.provReplyInput.value = "";

  el.provModal.classList.remove("hidden");
  if (focusReply && !isSynthetic) {
    setTimeout(() => el.provReplyInput?.focus(), 40);
  }
}

function renderHorizontalConduitSvg(svgEl, { active = false, color = "#4f6ef7", dashed = false } = {}) {
  if (!svgEl) return;
  const stroke = active ? color : "#343442";
  const sw = active ? "2.2" : "1.5";
  const dashAttr = dashed ? 'stroke-dasharray="4 3"' : "";
  const pulse = active
    ? `<circle r="3" fill="${color}" cy="20"><animate attributeName="cx" values="6;38" dur="1.15s" repeatCount="indefinite" /></circle>`
    : "";
  svgEl.innerHTML = `
    <line x1="6" y1="20" x2="38" y2="20" stroke="${stroke}" stroke-width="${sw}" ${dashAttr} />
    <circle cx="6" cy="20" r="3" fill="#0b0b0f" stroke="${stroke}" stroke-width="1.8" />
    <circle cx="38" cy="20" r="3" fill="#0b0b0f" stroke="${stroke}" stroke-width="1.8" />
    ${pulse}
  `;
}

function renderSnapzyBusSvg() {
  if (!el.snapzyBusSvg || !el.snapzyBusWrap || !el.snapzyLanes) return;
  const laneEls = Array.from(el.snapzyLanes.querySelectorAll(".an-agent-lane"));
  const n = laneEls.length;
  if (n === 0) {
    el.snapzyBusSvg.innerHTML = "";
    return;
  }

  const wrapRect = el.snapzyBusWrap.getBoundingClientRect();
  const routerRect = el.hubRouter?.getBoundingClientRect();
  const useMeasured = wrapRect && wrapRect.width > 40 && routerRect && routerRect.width > 20;
  const W = useMeasured ? Math.round(wrapRect.width) : 840;
  const H = 46;
  el.snapzyBusSvg.setAttribute("viewBox", `0 0 ${W} ${H}`);

  const routerX = useMeasured
    ? Math.max(24, Math.min(W - 24, Math.round(routerRect.left + routerRect.width / 2 - wrapRect.left)))
    : Math.round(W / 2);

  const inboxItems = state.snapshot?.inbox_items || [];
  const latestSorted = inboxItems.find((i) => i.status === "sorted" && i.target_agent_id);
  const pulseActive = Date.now() < state.pulseUntil || Boolean(latestSorted);
  const activeAgentId =
    (Date.now() < state.pulseUntil && state.pulseTargetAgentId) || latestSorted?.target_agent_id || null;
  const activeRoutePath =
    (Date.now() < state.pulseUntil && state.pulseRoutePath) || latestSorted?.route_path || "capability_triage";
  const activeColor =
    activeRoutePath === "fast_path"
      ? "#22c55e"
      : activeRoutePath === "human_assigned" || activeRoutePath === "needs_you"
        ? "#f97316"
        : "#4f6ef7";

  const yTop = 4;
  const yMid = 23;
  const yBot = 42;
  const paths = [];
  const ports = [`<circle cx="${routerX}" cy="${yTop}" r="3.5" fill="#0b0b0f" stroke="${pulseActive ? activeColor : "#4f6ef7"}" stroke-width="1.8" />`];
  const pulses = [];

  laneEls.forEach((laneEl, idx) => {
    const aid = laneEl.getAttribute("data-agent-id");
    const lr = useMeasured ? laneEl.getBoundingClientRect() : null;
    const lx =
      useMeasured && lr && lr.width > 20
        ? Math.max(20, Math.min(W - 20, Math.round(lr.left + lr.width / 2 - wrapRect.left)))
        : Math.round(((idx + 0.5) / n) * W);

    const dx = lx - routerX;
    let d;
    if (Math.abs(dx) < 3) {
      d = `M ${routerX} ${yTop} L ${lx} ${yBot}`;
    } else {
      const r = Math.min(8, Math.abs(dx) / 2, 10);
      const sx = dx > 0 ? 1 : -1;
      d = `M ${routerX} ${yTop} L ${routerX} ${yMid - r} Q ${routerX} ${yMid} ${routerX + sx * r} ${yMid} L ${lx - sx * r} ${yMid} Q ${lx} ${yMid} ${lx} ${yMid + r} L ${lx} ${yBot}`;
    }

    const isHot = Boolean(activeAgentId && aid === activeAgentId);
    const stroke = isHot ? activeColor : "#343442";
    const sw = isHot ? "2.2" : "1.5";
    paths.push(`<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${sw}" />`);
    ports.push(`<circle cx="${lx}" cy="${yBot}" r="3.5" fill="#0b0b0f" stroke="${stroke}" stroke-width="1.8" />`);
    if (isHot && pulseActive) {
      pulses.push(
        `<circle r="3.5" fill="${activeColor}"><animateMotion dur="1.3s" repeatCount="indefinite" path="${d}" /></circle>`,
      );
    }
  });

  el.snapzyBusSvg.innerHTML = `${paths.join("")}${ports.join("")}${pulses.join("")}`;
}

function renderSnapzyBoard() {
  if (!el.snapzyBoard) return;
  const snap = state.snapshot;
  const agents = orderedSnapzyAgents();
  const inboxItems = snap?.inbox_items || [];
  const youQueue = snap?.you_queue || [];
  const sortedItems = inboxItems.filter((i) => i.status === "sorted");
  const isSortingNow = inboxItems.some((i) => i.status === "sorting") || Date.now() < state.pulseUntil;

  // 1. Inbox Hub
  if (el.inboxCount) el.inboxCount.textContent = String(inboxItems.length);
  if (el.inboxList) {
    if (!inboxItems.length) {
      el.inboxList.innerHTML = `<div class="muted" style="font-size:11px;padding:6px">Inbox 空闲，上方投递任务或点击 [▶ 演示 Inbox 自动分拣流]。</div>`;
    } else {
      el.inboxList.innerHTML = inboxItems
        .slice(0, 8)
        .map((item) => {
          const src = sourceBadgeInfo(item.source_channel);
          return `
            <button type="button" class="an-hub-item" data-item-id="${esc(item.item_id)}">
              <div class="an-hub-item-main">
                <div class="an-hub-item-title">${esc(src.icon)} ${esc(item.title || item.text_preview)}</div>
                <div class="an-hub-item-meta mono">
                  <span>${esc(src.label)}</span>
                  <span>→ ${esc(item.target_agent_id ? getAgentDisplayName(item.target_agent_id) : "You")}</span>
                </div>
              </div>
              <span class="mono muted" style="font-size:10px">${esc(formatRelativeAge(item.received_at))}</span>
            </button>`;
        })
        .join("");
    }
  }

  // 2. Router Hub + Conduits
  const latestItem = inboxItems[0] || null;
  if (el.routerStatusPill) {
    if (isSortingNow) {
      el.routerStatusPill.textContent = "⟳ Sorting";
      el.routerStatusPill.className = "an-state-pill working";
    } else if (latestItem?.route_path === "fast_path") {
      el.routerStatusPill.textContent = "⚡ Fast-Path";
      el.routerStatusPill.className = "an-state-pill working";
    } else {
      el.routerStatusPill.textContent = "● Ready";
      el.routerStatusPill.className = "an-state-pill healthy";
    }
  }
  if (el.routerActiveSlot) {
    const activeTriage = snap?.router_triage?.active_item || latestItem;
    el.routerActiveSlot.innerHTML = activeTriage
      ? `<span class="mono" style="color:#93c5fd;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(activeTriage.status === "sorting" ? `Reading: ${activeTriage.title}` : `Sorted: ${activeTriage.title}`)}</span><span class="mono muted" style="font-size:10px">${esc(activeTriage.route_path || "triage")}</span>`
      : `<span class="mono muted">Reading...</span><span class="mono muted" style="font-size:10px">idle</span>`;
  }
  if (el.routerRecent) {
    const recent = inboxItems.filter((i) => i.status === "sorted" || i.status === "needs_you").slice(0, 3);
    if (!recent.length) {
      el.routerRecent.innerHTML = `<div class="muted" style="font-size:11px;padding:4px">等待 Router 分拣记录...</div>`;
    } else {
      const agentMap = new Map(agents.map((a) => [a.agent_id, a]));
      el.routerRecent.innerHTML = recent
        .map((item) => {
          const targetAgent = item.target_agent_id ? agentMap.get(item.target_agent_id) : null;
          const color = item.status === "needs_you" ? "#f97316" : agentAccentColor(targetAgent || { agent_id: item.target_agent_id });
          const destLabel = item.status === "needs_you" ? "You" : targetAgent?.name || getAgentDisplayName(item.target_agent_id) || "Super Agent";
          return `
            <button type="button" class="an-hub-item" data-item-id="${esc(item.item_id)}">
              <div class="an-hub-item-main">
                <div class="an-hub-item-title">${esc(item.title || item.text_preview)}</div>
                <div class="an-hub-item-meta mono">
                  ${pixel3x3Html(color)}
                  <span style="color:${esc(color)}">${esc(destLabel)}</span>
                  <span>· ${esc(item.sorted_by || "Router")}</span>
                </div>
              </div>
              <span class="mono muted" style="font-size:10px">${esc(formatRelativeAge(item.sorted_at || item.received_at))}</span>
            </button>`;
        })
        .join("");
    }
  }

  renderHorizontalConduitSvg(el.svgInRouter, {
    active: isSortingNow || inboxItems.length > 0,
    color: latestItem?.route_path === "fast_path" ? "#22c55e" : "#4f6ef7",
  });
  renderHorizontalConduitSvg(el.svgRouterYou, {
    active: youQueue.length > 0,
    color: "#f43f5e",
    dashed: youQueue.length === 0,
  });

  // 3. You Hub
  if (el.youCount) el.youCount.textContent = String(youQueue.length);
  if (el.hubYou) el.hubYou.classList.toggle("has-items", youQueue.length > 0);
  if (el.youBody) {
    if (!youQueue.length) {
      el.youBody.innerHTML = `<div class="an-calm-pill">✓ Nothing for you</div>`;
    } else {
      const quickTargets = agents.slice(0, 3);
      el.youBody.innerHTML = youQueue
        .slice(0, 4)
        .map(
          (item) => `
          <div class="an-you-card">
            <button type="button" class="an-you-card-head" data-item-id="${esc(item.item_id)}">
              <div class="an-hub-item-title">${esc(item.title || item.text_preview)}</div>
              <div class="muted" style="font-size:10px">${esc(item.why || "路由目标不确定或需店主拍板")}</div>
            </button>
            <div class="an-you-actions">
              ${quickTargets
                .map(
                  (a) =>
                    `<button type="button" class="an-you-btn" data-you-assign="${esc(item.item_id)}" data-target-agent="${esc(a.agent_id)}">→ ${esc(a.name || a.displayName || a.agent_id)}</button>`,
                )
                .join("")}
              <button type="button" class="an-you-btn primary" data-you-reply="${esc(item.item_id)}">主 Chat 拍板</button>
            </div>
          </div>`,
        )
        .join("");
    }
  }

  // 4. Bottom Super Agent Swimlane Columns
  if (el.snapzyLanes) {
    if (!agents.length) {
      el.snapzyLanes.innerHTML = `
        <div class="an-agent-lane" style="grid-column:1/-1;align-items:center;justify-content:center;text-align:center">
          <div class="muted" style="font-size:12px">暂无 Super Agent，点击下方按钮立即创建一个命名 Super Agent</div>
          <button type="button" class="an-btn-primary" id="btn-lane-empty-create">+ 新建 Super Agent</button>
        </div>`;
      document.getElementById("btn-lane-empty-create")?.addEventListener("click", () => openCreateAgentModal());
    } else {
      const traces = snap?.traces || [];
      el.snapzyLanes.innerHTML = agents
        .map((agent) => {
          const aid = agent.agent_id;
          const displayName = agent.name || agent.displayName || aid;
          const slug = agent.subdomain || aid;
          const color = agentAccentColor(agent);
          const verText = `@${slug}`;
          const agentItems = sortedItems.filter((i) => i.target_agent_id === aid);
          const cards = [...agentItems];

          if (cards.length === 0) {
            for (const tr of traces) {
              const hop = (tr.hops || []).find((h) => h.resolved_to === aid || h.to === aid);
              if (!hop) continue;
              cards.push({
                _synthetic: true,
                item_id: hop.msg_id,
                title: hop.text_preview || `${aid} task`,
                text: hop.text_preview || `${hop.from} -> ${aid}`,
                text_preview: hop.text_preview || "",
                source_channel: hop.channel || "cli",
                sender: hop.from || "owner",
                thread_id: hop.thread_id || null,
                trigger_id: hop.trigger_id || null,
                worker_id: hop.worker_id || null,
                target_agent_id: aid,
                sandbox_driver: agent.sandbox_driver || "dir",
                route_path: hop.route_path || "slow_path",
                route_mode: hop.route_mode || (hop.route_path === "fast_path" ? "thread_fast_path" : "subdomain_direct"),
                router_llm_calls: Number(hop.router_llm_calls ?? 0),
                lead_session_id: agent.leadSessionId || null,
                sorted_by: hop.route_path === "fast_path" ? "Router · Fast-Path ⚡" : "Router · Trace",
                why: `Trace ${tr.trace_id} (${hop.exchange_mode || "direct"})`,
                execution_status: hop.status || "replied",
                status: "sorted",
                received_at: hop.created_at || tr.updated_at,
                updated_at: hop.updated_at || tr.updated_at,
              });
            }
          }

          const cardsHtml = cards.length
            ? cards
                .slice(0, 10)
                .map((card) => {
                  const src = sourceBadgeInfo(card.source_channel);
                  const rp = card.route_path || "";
                  const tagColor =
                    rp === "fast_path"
                      ? "#22c55e"
                      : rp === "human_assigned" || rp === "human_approved"
                        ? "#f97316"
                        : card.sandbox_driver === "layerfs"
                          ? "#f59e0b"
                          : color;
                  const tagLabel =
                    rp === "fast_path"
                      ? "Fast-Path"
                      : card.sandbox_driver === "git-worktree"
                        ? "GitWorktree"
                        : card.sandbox_driver === "layerfs"
                          ? "LayerFS"
                          : rp === "human_assigned"
                            ? "You Assigned"
                            : "Capability";
                  const subText = card.thread_id || `${card.sender || "owner"} · ${agent.leadModel?.model || agent.model_route || "deepseek-v4-pro"}`;
                  const isLive = card.execution_status === "queued" || card.execution_status === "started";
                  return `
                    <button type="button" class="an-lane-card" data-item-id="${esc(card.item_id)}" data-agent-id="${esc(aid)}">
                      <div class="an-lane-card-top">
                        <span class="an-lane-card-src">${esc(src.icon)}</span>
                        <span class="an-lane-card-title">${esc(card.title || card.text_preview)}</span>
                      </div>
                      <div class="an-lane-card-sub">${esc(subText)}</div>
                      <div class="an-lane-card-foot">
                        <span class="an-lane-tag">${pixel3x3Html(tagColor)}<span>${esc(tagLabel)}</span></span>
                        <span class="an-lane-age"><span class="an-status-dot ${isLive ? "working" : ""}" style="width:6px;height:6px"></span>◷ ${esc(formatRelativeAge(card.received_at || card.updated_at))}</span>
                      </div>
                    </button>`;
                })
                .join("")
            : `<div class="muted" style="font-size:11px;padding:10px 4px">待分配任务 — 投递至 Inbox 后 Router 将自动路由到此列。</div>`;

          const badgesHtml = renderReadOnlyModelBadgesHtml(agent);
          const capSubHtml = `<div class="an-lane-badges">${badgesHtml}<span class="an-mono-badge mono">W:${Number(agent.active_workers || 0)}</span>${(agent.capabilities || []).slice(0, 3).map((c) => `<span class="an-mono-badge mono">${esc(c)}</span>`).join("")}</div>`;

          return `
            <section class="an-agent-lane ${aid === state.selectedId ? "selected" : ""}" data-agent-id="${esc(aid)}">
              <button type="button" class="an-lane-head" data-select-lane="${esc(aid)}">
                <span class="an-lane-head-left">
                  ${pixel3x3Html(color)}
                  <span class="an-lane-title">${esc(displayName)}</span>
                  <span class="an-lane-ver">${esc(verText)}</span>
                </span>
                <span class="an-count-chip mono tabular">${cards.length}</span>
              </button>
              ${capSubHtml}
              <div class="an-lane-cards">${cardsHtml}</div>
            </section>`;
        })
        .join("");

      el.snapzyLanes.dataset.syntheticCache = JSON.stringify(
        agents.flatMap((agent) => {
          const aid = agent.agent_id;
          if (sortedItems.some((i) => i.target_agent_id === aid)) return [];
          return traces
            .map((tr) => {
              const hop = (tr.hops || []).find((h) => h.resolved_to === aid || h.to === aid);
              if (!hop) return null;
              return {
                _synthetic: true,
                item_id: hop.msg_id,
                title: hop.text_preview || `${aid} task`,
                text: hop.text_preview || `${hop.from} -> ${aid}`,
                source_channel: hop.channel || "cli",
                sender: hop.from || "owner",
                thread_id: hop.thread_id || null,
                trigger_id: hop.trigger_id || null,
                worker_id: hop.worker_id || null,
                target_agent_id: aid,
                sandbox_driver: agent.sandbox_driver || "dir",
                route_path: hop.route_path || "slow_path",
                route_mode: hop.route_mode || (hop.route_path === "fast_path" ? "thread_fast_path" : "subdomain_direct"),
                router_llm_calls: Number(hop.router_llm_calls ?? 0),
                lead_session_id: agent.leadSessionId || null,
                sorted_by: hop.route_path === "fast_path" ? "Router · Fast-Path ⚡" : "Router · Trace",
                why: `Trace ${tr.trace_id} (${hop.exchange_mode || "direct"})`,
                execution_status: hop.status || "replied",
                status: "sorted",
                received_at: hop.created_at || tr.updated_at,
                updated_at: hop.updated_at || tr.updated_at,
              };
            })
            .filter(Boolean);
        }),
      );
    }
  }

  // Bind click handlers inside Snapzy board
  el.snapzyBoard.querySelectorAll("[data-select-lane]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const aid = btn.getAttribute("data-select-lane");
      if (aid) selectAgentById(aid);
    });
  });

  let syntheticItems = [];
  try {
    syntheticItems = JSON.parse(el.snapzyLanes?.dataset?.syntheticCache || "[]");
  } catch {}
  const findAnyCard = (itemId) => findInboxItemById(itemId) || syntheticItems.find((s) => s.item_id === itemId) || null;

  el.snapzyBoard.querySelectorAll("[data-item-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const itemId = btn.getAttribute("data-item-id");
      const cardAgent = btn.getAttribute("data-agent-id");
      if (cardAgent) selectAgentById(cardAgent);
      const item = findAnyCard(itemId);
      if (item) openProvenanceModal(item);
    });
  });

  el.snapzyBoard.querySelectorAll("[data-you-assign]").forEach((btn) => {
    btn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      const itemId = btn.getAttribute("data-you-assign");
      const targetId = btn.getAttribute("data-target-agent");
      if (!itemId || !targetId) return;
      try {
        await apiAdmin(`/api/router/you/${encodeURIComponent(itemId)}/resolve`, {
          body: { action: "assign", target_agent_id: targetId },
        });
        state.pulseUntil = Date.now() + 1800;
        state.pulseTargetAgentId = targetId;
        state.pulseRoutePath = "human_assigned";
        showToast(`已指派给 ${getAgentDisplayName(targetId)}`);
        await refreshAll();
      } catch (err) {
        showToast(err.message);
      }
    });
  });

  el.snapzyBoard.querySelectorAll("[data-you-reply]").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const itemId = btn.getAttribute("data-you-reply");
      const item = findAnyCard(itemId);
      if (item) openProvenanceModal(item, { focusReply: true });
    });
  });

  // Draw orthogonal SVG conduit bus immediately + after browser layout
  renderSnapzyBusSvg();
  requestAnimationFrame(() => renderSnapzyBusSvg());
}

function renderCausalCanvas() {
  if (!el.canvasSvg) return;
  const traces = state.snapshot?.traces || [];
  const allHops = [];
  for (const tr of traces) {
    for (const h of tr.hops || []) allHops.push(h);
  }
  const filteredHops =
    state.canvasFilter === "errors"
      ? allHops.filter((h) => h.status === "failed" || h.status === "dead_lettered" || h.status === "scrubbed")
      : allHops;

  const nodesMap = new Map();
  const edges = [];
  for (const h of filteredHops.slice(-40)) {
    const src = h.from || "owner";
    const dst = h.resolved_to || h.to || "agent";
    if (!nodesMap.has(src)) nodesMap.set(src, { id: src, lane: src === "owner" ? 0 : 1, hop: h });
    if (!nodesMap.has(dst)) nodesMap.set(dst, { id: dst, lane: dst.includes("#") ? 2 : 1, hop: h });
    const rp = h.route_path || "";
    const isErr = h.status === "failed" || h.status === "dead_lettered" || rp === "watchdog_intervention" || h.status === "scrubbed";
    const color = isErr
      ? "#ef4444"
      : rp === "fast_path"
      ? "#22c55e"
      : rp.startsWith("speculative")
      ? "#f59e0b"
      : "#4f6ef7";
    const dashed = rp.startsWith("speculative") || rp === "fast_filter_dropped";
    edges.push({ src, dst, color, dashed, hop: h });
  }

  // Fallback synthetic agent nodes if no trace hops yet
  if (nodesMap.size === 0) {
    for (const a of getNormalizedAgentsForView()) {
      nodesMap.set(a.agent_id, { id: a.agent_id, label: a.name || a.displayName || a.agent_id, lane: 1, hop: null });
    }
  }

  const laneCounters = [0, 0, 0];
  const positioned = Array.from(nodesMap.values()).map((n) => {
    const idx = laneCounters[n.lane]++;
    return {
      ...n,
      x: 40 + n.lane * 220,
      y: 40 + idx * 78,
    };
  });
  const posById = new Map(positioned.map((n) => [n.id, n]));

  const edgeSvg = edges
    .map((e, i) => {
      const a = posById.get(e.src);
      const b = posById.get(e.dst);
      if (!a || !b) return "";
      const x1 = a.x + 150;
      const y1 = a.y + 22;
      const x2 = b.x;
      const y2 = b.y + 22;
      const cx = (x1 + x2) / 2;
      return `<path class="an-tree-edge" data-hop-idx="${i}" d="M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}" fill="none" stroke="${e.color}" stroke-width="2" ${e.dashed ? 'stroke-dasharray="5 4"' : ""} />`;
    })
    .join("");

  const nodeSvg = positioned
    .map(
      (n) => `
      <g class="an-tree-node" data-node-id="${esc(n.id)}" transform="translate(${n.x},${n.y})" style="cursor:pointer">
        <rect width="150" height="44" rx="9" fill="#17171d" stroke="#343442" stroke-width="1.2" />
        <text x="10" y="19" fill="#f4f4f5" font-size="11" font-family="ui-monospace, monospace" font-weight="700">${esc(String(n.label || getAgentDisplayName(n.id) || n.id).slice(0, 20))}</text>
        <text x="10" y="34" fill="#71717a" font-size="9" font-family="ui-monospace, monospace">${esc(n.hop?.route_path || n.hop?.exchange_mode || "entity")}</text>
      </g>`,
    )
    .join("");

  el.canvasSvg.innerHTML = `<g transform="translate(${state.canvasTx},${state.canvasTy}) scale(${state.canvasScale})">${edgeSvg}${nodeSvg}</g>`;

  el.canvasSvg.querySelectorAll(".an-tree-node").forEach((g) => {
    g.addEventListener("click", () => {
      const nid = g.getAttribute("data-node-id");
      const related = filteredHops.filter((h) => h.from === nid || h.to === nid || h.resolved_to === nid);
      if (el.canvasDetailBody) {
        const last = related[related.length - 1];
        el.canvasDetailBody.innerHTML = `
          <div><strong>${esc(nid)}</strong></div>
          <div class="mono muted" style="margin:4px 0">Hops: ${related.length}</div>
          ${last ? `<div class="an-code-box"><div>path: ${esc(last.route_path || last.exchange_mode)}</div><div>status: ${esc(last.status)}</div><div>${esc(last.text_preview || "")}</div></div>` : ""}
          ${last?.trigger_id ? `<button type="button" id="btn-canvas-recall" class="an-btn-chip" style="margin-top:8px">🔗 CAS Recall</button>` : ""}
        `;
        document.getElementById("btn-canvas-recall")?.addEventListener("click", async () => {
          const data = await apiGet(`/api/refgraph/recall?id=${encodeURIComponent(last.trigger_id)}&hops=2&expand_cas=1`);
          el.recallBody.textContent = JSON.stringify(data, null, 2);
          el.recallModal?.classList.remove("hidden");
        });
      }
    });
  });
}

function renderTelemetry() {
  const v4 = state.snapshot?.v4 || {};
  const rsList = v4.router_sessions || [];
  const workers = v4.workers || [];
  const published = state.snapshot?.published || [];

  const fastTotal = Math.max(1, rsList.reduce((a, s) => a + Number(s.stats?.fast_path_bypasses || 0), 0));
  const batchTotal = Math.max(1, rsList.reduce((a, s) => a + Number(s.stats?.triggers_batched || 0), 0));
  const specTotal = Math.max(1, workers.filter((w) => w.speculative).length);
  const edgeTotal = Math.max(1, published.reduce((a, p) => a + Number(p.invoke_count || 0), 0));

  if (el.waffleChart) {
    const cohorts = [
      { label: "Fast-Path", val: fastTotal, color: "#22c55e" },
      { label: "Router Batch", val: batchTotal, color: "#4f6ef7" },
      { label: "LayerFS CoW", val: specTotal, color: "#f59e0b" },
      { label: "Tenant Edge", val: edgeTotal, color: "#ff5a1f" },
    ];
    const maxV = Math.max(1, ...cohorts.map((c) => c.val));
    el.waffleChart.innerHTML = cohorts
      .map((c) => {
        const blocks = Math.max(3, Math.min(24, Math.round((c.val / maxV) * 24)));
        const gridHtml = Array.from({ length: blocks }, () => `<span class="an-waffle-px" style="background:${c.color}"></span>`).join("");
        return `<div class="an-waffle-col"><div class="an-waffle-blocks">${gridHtml}</div><div class="mono tabular" style="font-size:11px;font-weight:700">${c.val}</div><div class="muted" style="font-size:10px">${esc(c.label)}</div></div>`;
      })
      .join("");
  }

  if (el.dotmatrixChart) {
    const cohorts = [
      { label: "Fast-Path", med: 14, color: "#22c55e", dots: [6, 9, 12, 14, 15, 18, 22] },
      { label: "Prefill Batch", med: 48, color: "#4f6ef7", dots: [34, 41, 46, 48, 52, 59, 64] },
      { label: "LayerFS CoW", med: 62, color: "#f59e0b", dots: [28, 45, 58, 62, 68, 74, 82] },
      { label: "Tenant Edge", med: 38, color: "#ff5a1f", dots: [24, 31, 35, 38, 42, 49, 55] },
    ];
    el.dotmatrixChart.innerHTML = cohorts
      .map((c) => {
        const dotsHtml = c.dots
          .map((d) => `<span class="an-dm-dot" style="left:${d}%;background:${c.color}"></span>`)
          .join("");
        return `<div class="an-dm-row"><span class="mono">${esc(c.label)}</span><div class="an-dm-track">${dotsHtml}<span class="an-dm-median" style="left:${c.med}%"></span></div><span class="mono tabular muted">${c.med * 3}ms</span></div>`;
      })
      .join("");
  }

  // Docs & Router policy sync
  const agent = getSelectedAgent();
  const detailMatches = Boolean(agent && state.detail?.agent?.agent_id === agent.agent_id);
  const docs = detailMatches ? state.detail?.docs || {} : {};
  if (el.docEditor && document.activeElement !== el.docEditor) {
    el.docEditor.value = docs[state.activeDoc] || "";
  }
  const rs = (detailMatches ? state.detail?.router_session : null) || (v4.router_sessions || []).find((s) => s.agent_id === agent?.agent_id);
  if (rs && el.policyBatchMs && document.activeElement !== el.policyBatchMs) {
    el.policyBatchMs.value = String(rs.batch_window_ms || 200);
    el.policyBatchMax.value = String(rs.max_batch_size || 8);
    el.policyImWords.value = String(rs.channel_policies?.im?.max_words || 100);
  }
  if (el.docStatus) {
    el.docStatus.textContent = canWriteAdmin() ? `${state.activeDoc} · 可保存` : `${state.activeDoc} · 解锁后可保存`;
  }
}

function renderRightInspector() {
  const ov = resolveCurrentOverview();
  const agent = getSelectedAgent();
  const snap = state.snapshot;
  const st = String(ov.activity_state || "IDLE").toUpperCase();

  if (el.overviewOwner) el.overviewOwner.textContent = `Owner: ${snap?.node_identity?.node_id?.slice(0, 12) || "local"}`;
  const overviewDisplayName = agent?.name || agent?.displayName || ov.agent_id || "Agent";
  if (el.overviewName) el.overviewName.textContent = overviewDisplayName;
  if (el.overviewSlug) el.overviewSlug.textContent = agent ? `@${agent.subdomain || agent.agent_id}` : "";
  if (el.btnMessageAgent) el.btnMessageAgent.textContent = `💬 Message ${overviewDisplayName}`;

  if (el.activityBadge) {
    el.activityBadge.textContent = st.replace("_", " ");
    el.activityBadge.className = `an-state-pill ${
      st === "WORKING" ? "working" : st === "PAUSED" ? "paused" : st === "NEEDS_APPROVAL" ? "approval" : "idle"
    }`;
  }

  const ct = ov.current_task || {};
  if (el.taskTitle) el.taskTitle.textContent = ct.title || "Choosing the next task";
  if (el.taskSubtitle) el.taskSubtitle.textContent = ct.subtitle || "Listening for triggers";

  if (el.pauseBtn) {
    el.pauseBtn.textContent = ov.paused ? "▶" : "||";
    el.pauseBtn.className = ov.paused ? "an-circle-btn resume" : "an-circle-btn";
  }

  // 4-segment step bar
  if (el.segBar) {
    const stepIdx = Number(ct.step_index || 0);
    const stepTot = Math.max(1, Number(ct.step_total || 4));
    const filledSegs = Math.round((stepIdx / stepTot) * 4);
    el.segBar.innerHTML = Array.from({ length: 4 }, (_, i) => `<span class="${i < filledSegs ? "on" : ""}"></span>`).join("");
  }

  // 60-tick Safety Orange vertical pixel comb bar
  if (el.combBar) {
    const ratio = Number(ct.progress_ratio ?? (ct.step_total ? Number(ct.step_index || 0) / Number(ct.step_total) : 0));
    const litTicks = st === "IDLE" ? 4 : Math.max(6, Math.round(Math.min(1, Math.max(0, ratio || 0.35)) * 60));
    el.combBar.innerHTML = Array.from({ length: 60 }, (_, i) => `<span class="an-comb-tick ${i < litTicks ? "on" : ""}"></span>`).join("");
  }

  if (el.stepLabel) {
    el.stepLabel.textContent =
      st === "IDLE"
        ? `${Number(ct.queued_steps || 0)} STEPS QUEUED · NEXT UP`
        : `STEP ${Number(ct.step_index || 1)} OF ${Number(ct.step_total || 4)} · ${Number(ct.elapsed_sec || 0)}s`;
  }
  if (el.tokensLabel) {
    const tk = (Number(ct.tokens_used || 0) / 1000).toFixed(1);
    el.tokensLabel.textContent = `${tk}K TOKENS`;
  }

  // Sliding warm-amber inline Approval card
  if (el.approvalCard) {
    if (ov.pending_approval) {
      el.approvalCard.classList.remove("hidden");
      if (el.approvalMeta) el.approvalMeta.textContent = ov.pending_approval.meta_line || "GUARDED TOOL";
      if (el.approvalSummary) el.approvalSummary.textContent = ov.pending_approval.summary || "";
      if (el.approvalDetail) el.approvalDetail.textContent = ov.pending_approval.detail || "";
    } else {
      el.approvalCard.classList.add("hidden");
    }
  }

  // 2x3 TOOLS grid
  const tel = ov.tools_telemetry || {};
  const tools = tel.tools || TOOL_META.map((t) => ({ ...t, uses_today: 0, state: "IDLE" }));
  if (el.toolsUsesLabel) el.toolsUsesLabel.textContent = `${Number(tel.actions_today || 0)} USES TODAY`;
  if (el.toolsGrid) {
    el.toolsGrid.innerHTML = tools
      .map((t) => {
        const stRaw = String(t.state || "IDLE").toUpperCase();
        const stLow = stRaw.toLowerCase();
        const stLabel = stRaw.replaceAll("_", " ");
        return `
          <button type="button" class="an-tool-tile ${esc(stLow)}" data-tool-id="${esc(t.id)}">
            <div class="an-tool-top">
              <span class="an-tool-head">
                ${renderToolIcon(t.icon, t.id)}
                <span class="an-tool-label">${esc(t.label)}</span>
              </span>
              <span class="an-tool-uses mono muted tabular">${Number(t.uses_today || 0)}x</span>
            </div>
            <div class="an-tool-bottom">
              <span class="an-tool-state">${esc(stLabel)}</span>
              ${t.guarded ? `<span class="an-tool-guard" title="Guarded tool · requires approval">${renderShieldIcon()}</span>` : ""}
            </div>
          </button>`;
      })
      .join("");

    el.toolsGrid.querySelectorAll(".an-tool-tile").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const tid = btn.getAttribute("data-tool-id");
        const aid = getSelectedAgent()?.agent_id;
        if (!aid || !tid) return;
        if (canWriteAdmin()) {
          try {
            await apiAdmin(`/api/agents/${encodeURIComponent(aid)}/tool-activity`, {
              body: { tool: tid, active: true, title: `Using ${tid}`, subtitle: "Interactive tool activation" },
            });
            await refreshAll();
            return;
          } catch {}
        }
        // Interactive preview fallback if admin token not unlocked
        const clone = structuredClone(resolveCurrentOverview());
        clone.agent_id = aid;
        clone.paused = false;
        clone.activity_state = "WORKING";
        clone.current_task.title = `Preview: ${tid} active`;
        clone.current_task.step_index = Math.min(4, Number(clone.current_task.step_index || 0) + 1);
        clone.current_task.progress_ratio = clone.current_task.step_index / 4;
        clone.tools_telemetry.actions_today += 1;
        clone.tools_telemetry.tools = clone.tools_telemetry.tools.map((x) =>
          x.id === tid ? { ...x, uses_today: x.uses_today + 1, state: "IN_USE" } : { ...x, state: "IDLE" },
        );
        state.previewOverride = { agent_id: aid, overview: clone };
        renderRightInspector();
        paintAllSpriteCanvases();
      });
    });
  }

  if (el.footerLive) {
    el.footerLive.textContent = ov.paused
      ? `⋮ | PAUSED · ${Number(tel.actions_today || 0)} ACTIONS TODAY`
      : `⋮ | LIVE · ${Number(tel.actions_today || 0)} ACTIONS TODAY`;
  }

  // Watchdog Card
  const wd = snap?.v4?.watchdog || {};
  const wdState = String(wd.health_state || "healthy").toUpperCase();
  if (el.wdHealthPill) {
    el.wdHealthPill.textContent = wdState;
    el.wdHealthPill.className = `an-state-pill ${wdState === "HEALTHY" ? "healthy" : "looping"}`;
  }
  if (el.wdComb) {
    const reports = wd.recent_reports || [];
    el.wdComb.innerHTML = Array.from({ length: 24 }, (_, i) => {
      const r = reports[i];
      if (!r) return `<span class="ok"></span>`;
      return `<span class="${r.health_state === "healthy" || r.health_state === "progressing" ? "ok" : "bad"}"></span>`;
    }).join("");
  }
  if (el.wdDiagnosis) {
    const latest = wd.latest_report;
    el.wdDiagnosis.textContent = latest
      ? `[${latest.health_state}] ${latest.agent_id}/${latest.worker_id || "-"}: ${latest.diagnosis}`
      : `Control Loop healthy (${Number(wd.report_count || 0)} reports, ${Number(wd.intervention_count || 0)} interventions).`;
  }

  // Origin-Shield Card
  const pubs = snap?.published || [];
  const tenants = snap?.tenants || [];
  const scrubs = pubs.reduce((a, p) => a + Number(p.scrub_redactions || 0), 0);
  if (el.originPubCnt) el.originPubCnt.textContent = String(pubs.length);
  if (el.originTenCnt) el.originTenCnt.textContent = String(tenants.length);
  if (el.originScrubCnt) el.originScrubCnt.textContent = String(scrubs);
  const usedCredits = Math.max(1, tenants.reduce((a, t) => a + Number(t.credits_used || 0), 0));
  const remCredits = Math.max(1, tenants.reduce((a, t) => a + Number(t.credits_balance || 0), 0));
  renderPixelShareBar(el.originQuotaBar, [remCredits, 0, usedCredits, scrubs]);

  paintAllSpriteCanvases();
}

function paintAllSpriteCanvases() {
  const sprites = window.AgentNetPixelSprites;
  if (!sprites) return;

  // Main Hero 64x64 Canvas
  if (el.overviewCanvas) {
    const ov = resolveCurrentOverview();
    const activeTool = (ov.tools_telemetry?.tools || []).find((t) => t.state === "IN_USE" || t.state === "WAITING")?.id || "";
    sprites.renderAvatar(el.overviewCanvas, {
      archetype: ov.avatar_archetype || "otto_exec",
      state: ov.activity_state || "IDLE",
      activeTool,
      frame: state.animFrame,
    });
  }

  // Mini 28x28 Roster Canvases
  const agents = getNormalizedAgentsForView();
  const byId = new Map(agents.map((a) => [a.agent_id, a]));
  document.querySelectorAll("canvas[data-mini-agent]").forEach((cv) => {
    const aid = cv.getAttribute("data-mini-agent");
    const agent = byId.get(aid);
    const ov = state.previewOverride?.agent_id === aid ? state.previewOverride.overview : agent?.overview || {};
    const activeTool = (ov.tools_telemetry?.tools || []).find((t) => t.state === "IN_USE" || t.state === "WAITING")?.id || "";
    sprites.renderAvatar(cv, {
      archetype: ov.avatar_archetype || agent?.avatar_archetype || "otto_exec",
      state: ov.activity_state || "IDLE",
      activeTool,
      frame: state.animFrame,
    });
  });
}

function renderModeVisibility() {
  el.modeStage?.classList.toggle("active", state.mode === "stage");
  el.modeCanvas?.classList.toggle("active", state.mode === "canvas");
  el.modeTelemetry?.classList.toggle("active", state.mode === "telemetry");

  el.viewStage?.classList.toggle("hidden", state.mode !== "stage");
  el.viewCanvas?.classList.toggle("hidden", state.mode !== "canvas");
  el.viewTelemetry?.classList.toggle("hidden", state.mode !== "telemetry");

  if (el.btnCanvasBoard) el.btnCanvasBoard.classList.toggle("active", state.canvasSubView === "board");
  if (el.btnCanvasTree) el.btnCanvasTree.classList.toggle("active", state.canvasSubView === "tree");
  el.snapzyBoard?.classList.toggle("hidden", state.canvasSubView !== "board");
  el.causalTreeWrap?.classList.toggle("hidden", state.canvasSubView !== "tree");

  if (state.mode === "canvas") {
    renderSnapzyBoard();
    renderCausalCanvas();
  }
  if (state.mode === "telemetry") renderTelemetry();
}

function renderAll() {
  renderAuthPill();
  renderRoster();
  renderLeftCohortCounts();
  renderCenterStage();
  renderRightInspector();
  renderModeVisibility();
}

async function runDemoTriage() {
  try {
    const samples = [
      {
        title: "设计 Cordis 白盒 Kernel 与重构路由模块",
        text: "请设计架构方案并实现代码重构与单测修复 bug",
        source_channel: "github_pr",
        dispatch_mode: "dry_run",
      },
      {
        title: "深度调研 Multi-OAuth 流与文献综述",
        text: "请调研论文 benchmark 并分析各 provider 授权流与配额特性",
        source_channel: "im",
        dispatch_mode: "dry_run",
      },
      {
        title: "新租户定价策略与是否开放 BYOM 外网入口",
        text: "不确定应该选哪个方案，请店主在主 Chat 拍板决定",
        source_channel: "main_chat",
        dispatch_mode: "dry_run",
      },
    ];
    for (const sample of samples) {
      const res = await apiAdmin("/api/router/inbox", { body: sample });
      state.pulseUntil = Date.now() + 1800;
      state.pulseTargetAgentId = res.item?.target_agent_id || null;
      state.pulseRoutePath = res.item?.route_path || "capability_triage";
      await refreshAll();
      await new Promise((r) => setTimeout(r, 220));
    }
    showToast("已完成 Inbox -> Router -> Super Agents / You 自动分拣演示");
  } catch (err) {
    showToast(err.message);
  }
}

const SB_ROLE_META = [
  { id: "lead", title: "LEAD · 主脑规划与终审", fallbackModel: "gpt-6.3-astra" },
  { id: "partner", title: "PARTNER · 高频执行主力", fallbackModel: "deepseek-flash" },
  { id: "watchdog", title: "WATCHDOG · 语义巡检", fallbackModel: "deepseek-flash" },
];

function sbSlugify(name) {
  const slug = String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || `provider-${Date.now().toString(36).slice(-4)}`;
}

const SB_BUILTIN_MODELS = {
  "openai-codex": ["gpt-6.3-astra", "gpt-5.3-codex"],
  anthropic: ["claude-sonnet-4-6", "claude-opus-4-1"],
  deepseek: ["deepseek-flash", "deepseek-v4-pro"],
  "deepseek-official": ["deepseek-flash", "deepseek-v4-pro"],
  "deepseek-account": ["deepseek-flash", "deepseek-v4-pro"],
  "google-ai-ultra": ["gemini-2.5-pro", "gemini-2.5-flash"],
  "github-copilot": ["gpt-4o", "claude-sonnet-4-6"],
  "kimi-coding": ["kimi-k2", "kimi-k2.5"],
  xai: ["grok-3", "grok-3-mini"],
  openrouter: ["anthropic/claude-sonnet-4-6", "openai/gpt-4o"],
  apiconnect: ["claude-sonnet-4-6", "gpt-4o"],
  openai: ["gpt-4o", "o3"],
};

function sbProviderOptions(sb) {
  const seen = new Map();
  for (const p of sb?.providers || []) {
    seen.set(p.id, {
      id: p.id,
      label: `${p.displayName || p.id} (${p.api})`,
      models: (p.models || []).map((m) => m.id),
      lastProbe: p.lastProbe || null,
    });
  }
  for (const f of sb?.oauthFlows || []) {
    if (!seen.has(f.provider)) {
      seen.set(f.provider, {
        id: f.provider,
        label: `${f.label || f.provider} (OAuth)`,
        models: SB_BUILTIN_MODELS[f.provider] || [],
        lastProbe: null,
      });
    }
  }
  if (!seen.has("deepseek")) {
    seen.set("deepseek", { id: "deepseek", label: "DeepSeek (Built-in)", models: SB_BUILTIN_MODELS.deepseek, lastProbe: null });
  }
  return Array.from(seen.values());
}

function sbDefaultModelForProvider(sb, providerId, role = "partner") {
  const roleSlot = sb?.roles?.[role];
  if (roleSlot?.provider === providerId && roleSlot?.model) {
    return roleSlot.model;
  }
  if (providerId === "deepseek" || providerId === "deepseek-account" || providerId === "deepseek-official") {
    return role === "lead" ? "deepseek-v4-pro" : "deepseek-flash";
  }
  const opt = sbProviderOptions(sb).find((o) => o.id === providerId);
  if (opt?.models?.length) return opt.models[0];
  const catalog = SB_BUILTIN_MODELS[providerId];
  if (catalog?.length) return catalog[0];
  return role === "lead" ? "deepseek-v4-pro" : "deepseek-flash";
}

function renderSwitchboardRoles(sb) {
  if (!el.sbRolesGrid) return;
  const opts = sbProviderOptions(sb);
  const optMap = new Map(opts.map((o) => [o.id, o]));
  const efforts = sb?.reasoningEfforts || ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

  el.sbRolesGrid.innerHTML = SB_ROLE_META.map((meta) => {
    const slot = sb?.roles?.[meta.id] || { provider: "deepseek", model: meta.fallbackModel, reasoningEffort: "high" };
    const provInfo = optMap.get(slot.provider);
    const probe = provInfo?.lastProbe;
    const ttftHtml = probe?.ok
      ? `<span class="an-sb-ttft-badge ok">Ready · ${Number(probe.ttftMs)}ms</span>`
      : probe
        ? `<span class="an-sb-ttft-badge err">Probe Err</span>`
        : `<span class="an-sb-ttft-badge">${esc(slot.provider)}</span>`;
    const listId = `sb-models-dl-${meta.id}`;
    const provOpts = [...opts];
    if (slot.provider && !optMap.has(slot.provider)) {
      provOpts.unshift({ id: slot.provider, label: slot.provider, models: [] });
    }
    return `
      <div class="an-sb-role-card" data-sb-role="${esc(meta.id)}">
        <div class="an-sb-role-head">
          <span class="an-label-caps">${esc(meta.title)}</span>
          ${ttftHtml}
        </div>
        <div class="an-sb-role-fields">
          <select class="sb-role-provider" aria-label="${esc(meta.id)} provider">
            ${provOpts.map((o) => `<option value="${esc(o.id)}" ${o.id === slot.provider ? "selected" : ""}>${esc(o.label)}</option>`).join("")}
          </select>
          <div class="an-sb-role-subrow">
            <input class="sb-role-model mono" list="${esc(listId)}" value="${esc(slot.model || "")}" placeholder="模型 ID">
            <datalist id="${esc(listId)}">${(provInfo?.models || []).map((m) => `<option value="${esc(m)}"></option>`).join("")}</datalist>
            <select class="sb-role-effort" aria-label="${esc(meta.id)} reasoning effort">
              <option value="">默认</option>
              ${efforts.map((e) => `<option value="${esc(e)}" ${e === slot.reasoningEffort ? "selected" : ""}>${esc(e)}</option>`).join("")}
            </select>
          </div>
        </div>
      </div>`;
  }).join("");

  el.sbRolesGrid.querySelectorAll(".sb-role-provider").forEach((sel) => {
    sel.addEventListener("change", () => {
      const card = sel.closest("[data-sb-role]");
      const pid = sel.value;
      const info = optMap.get(pid);
      const modelInp = card?.querySelector(".sb-role-model");
      const dl = card?.querySelector("datalist");
      if (dl) dl.innerHTML = (info?.models || []).map((m) => `<option value="${esc(m)}"></option>`).join("");
      if (modelInp && info?.models?.length) modelInp.value = info.models[0];
    });
  });
}

function applyPresetToEditor(presetId, { overwriteFields = true } = {}) {
  const sb = state.switchboard;
  const preset = (sb?.presets || []).find((p) => p.id === presetId) || sb?.presets?.[0];
  if (!preset) return;
  state.sbDraftPreset = preset.id;
  el.sbPresetChips?.querySelectorAll(".an-sb-preset-chip").forEach((b) => {
    b.classList.toggle("active", b.getAttribute("data-preset") === preset.id);
  });
  if (el.sbPresetHint) el.sbPresetHint.textContent = preset.hint || "";
  if (el.sbEdApi) {
    el.sbEdApi.value = preset.api;
    el.sbEdApi.disabled = Boolean(preset.apiLocked);
  }
  if (overwriteFields) {
    if (el.sbEdBaseUrl && !el.sbEdBaseUrl.value.trim() && preset.defaultBaseURL) {
      el.sbEdBaseUrl.value = preset.defaultBaseURL;
    }
    if (el.sbEdApiKeyEnv) el.sbEdApiKeyEnv.value = preset.defaultApiKeyEnv || "";
    if (el.sbEdModels && preset.defaultModels?.length) {
      el.sbEdModels.value = JSON.stringify(preset.defaultModels, null, 2);
    }
  }
}

function renderEditorProbeBanner(res) {
  if (!el.sbProbeBanner) return;
  el.sbProbeBanner.classList.remove("hidden", "ok", "err");
  if (res.ok) {
    el.sbProbeBanner.classList.add("ok");
    el.sbProbeBanner.innerHTML = `<span class="mono">✓ Ready · ${Number(res.ttftMs)}ms (${esc(res.model || res.api)})</span>`;
    return;
  }
  el.sbProbeBanner.classList.add("err");
  const fixBtn = res.suggestedApi
    ? `<button type="button" class="an-btn-chip" id="btn-sb-fix-api">一键切换为 ${esc(res.suggestedApi)}</button>`
    : "";
  el.sbProbeBanner.innerHTML = `<span>✖ ${esc(res.errorHint || "探测失败")}</span>${fixBtn}`;
  if (res.suggestedApi) {
    document.getElementById("btn-sb-fix-api")?.addEventListener("click", () => {
      if (el.sbEdApi) {
        el.sbEdApi.disabled = false;
        el.sbEdApi.value = res.suggestedApi;
      }
      if (state.sbDraftPreset === "codex-relay") state.sbDraftPreset = "openai-chat-relay";
      el.sbPresetChips?.querySelectorAll(".an-sb-preset-chip").forEach((b) => {
        b.classList.toggle("active", b.getAttribute("data-preset") === state.sbDraftPreset);
      });
      showToast(`已切换协议为 ${res.suggestedApi}`);
    });
  }
}

function openSwitchboardEditor({ provider = null, cloneFrom = null, presetId = "codex-relay" } = {}) {
  const sb = state.switchboard;
  if (!el.sbEditorPanel || !sb) return;
  const src = provider || cloneFrom || null;
  state.sbEditingId = provider ? provider.id : null;
  if (el.sbEditorTitle) {
    el.sbEditorTitle.textContent = provider
      ? `编辑渠道：${provider.displayName || provider.id}`
      : cloneFrom
        ? `复制备用卡：${cloneFrom.displayName || cloneFrom.id}`
        : "新增模型渠道";
  }
  if (el.sbPresetChips) {
    el.sbPresetChips.innerHTML = (sb.presets || [])
      .map((p) => `<button type="button" class="an-sb-preset-chip" data-preset="${esc(p.id)}">${esc(p.shortLabel || p.label)}</button>`)
      .join("");
    el.sbPresetChips.querySelectorAll(".an-sb-preset-chip").forEach((btn) => {
      btn.addEventListener("click", () => applyPresetToEditor(btn.getAttribute("data-preset"), { overwriteFields: !state.sbEditingId }));
    });
  }

  el.sbEditorPanel.classList.remove("hidden");
  el.sbProbeBanner?.classList.add("hidden");
  if (el.sbEdApiKey) {
    el.sbEdApiKey.type = "password";
    el.sbEdApiKey.value = "";
    el.sbEdApiKey.placeholder = provider?.credential?.configured
      ? `已配置 (${provider.credential.masked}) · 留空保持原密钥不变`
      : "粘贴 API Key (sk-...)";
  }
  if (src) {
    if (el.sbEdName) el.sbEdName.value = cloneFrom ? `${src.displayName || src.id} 备用` : src.displayName || src.id;
    if (el.sbEdBaseUrl) el.sbEdBaseUrl.value = src.baseURL || "";
    if (el.sbEdId) {
      el.sbEdId.value = provider ? src.id : `${src.id}-bak`;
      el.sbEdId.readOnly = Boolean(provider);
    }
    if (el.sbEdApiKeyEnv) el.sbEdApiKeyEnv.value = provider ? src.apiKeyEnv || "" : "";
    if (el.sbEdModels) el.sbEdModels.value = JSON.stringify(src.models || [], null, 2);
    if (el.sbEdHeaders) el.sbEdHeaders.value = Object.keys(src.headers || {}).length ? JSON.stringify(src.headers) : "";
    applyPresetToEditor(src.preset || presetId, { overwriteFields: false });
    if (el.sbEdApi) el.sbEdApi.value = src.api || "openai-responses";
  } else {
    if (el.sbEdName) el.sbEdName.value = "";
    if (el.sbEdBaseUrl) el.sbEdBaseUrl.value = "";
    if (el.sbEdId) {
      el.sbEdId.value = "";
      el.sbEdId.readOnly = false;
    }
    if (el.sbEdApiKeyEnv) el.sbEdApiKeyEnv.value = "";
    if (el.sbEdModels) el.sbEdModels.value = "";
    if (el.sbEdHeaders) el.sbEdHeaders.value = "";
    applyPresetToEditor(presetId, { overwriteFields: true });
  }
}

function collectSwitchboardEditorPayload() {
  const displayName = el.sbEdName?.value?.trim() || "";
  const id = state.sbEditingId || el.sbEdId?.value?.trim() || sbSlugify(displayName);
  const baseURL = el.sbEdBaseUrl?.value?.trim() || "";
  const apiKey = el.sbEdApiKey?.value ?? "";
  const api = el.sbEdApi?.value || "openai-responses";
  const apiKeyEnv = el.sbEdApiKeyEnv?.value?.trim() || undefined;
  const modelsRaw = el.sbEdModels?.value?.trim() || "";
  let models;
  if (modelsRaw) {
    if (modelsRaw.startsWith("[")) {
      models = JSON.parse(modelsRaw);
    } else {
      models = modelsRaw.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean).map((mid) => ({ id: mid, name: mid }));
    }
  }
  const headersRaw = el.sbEdHeaders?.value?.trim() || "";
  const headers = headersRaw ? JSON.parse(headersRaw) : undefined;
  return {
    id,
    body: {
      displayName,
      preset: state.sbDraftPreset,
      api,
      baseURL,
      ...(apiKey !== "" ? { apiKey } : {}),
      ...(apiKeyEnv ? { apiKeyEnv } : {}),
      ...(models ? { models } : {}),
      ...(headers ? { headers } : {}),
      expectedRevision: state.switchboard?.revision,
    },
  };
}

async function assignProviderToRole(role, provider, model) {
  const sb = state.switchboard;
  if (!sb) return;
  const resolvedModel = model || sbDefaultModelForProvider(sb, provider, role);
  try {
    await apiAdmin("/api/settings/roles", {
      method: "PUT",
      body: {
        [role]: { provider, model: resolvedModel },
        applyToRunningWorkers: Boolean(el.sbApplyRunning?.checked),
        expectedRevision: sb.revision,
      },
    });
    showToast(`已将 ${role.toUpperCase()} 绑定到 ${provider}/${resolvedModel}`);
    await openOAuthVault();
    await refreshAll();
  } catch (err) {
    showToast(err.message);
  }
}

function renderSwitchboardPool(sb) {
  if (!el.oauthList) return;
  const tab = state.sbTab || "all";
  const showApi = tab === "all" || tab === "api";
  const showOAuth = tab === "all" || tab === "oauth";
  const chunks = [];

  if (showApi) {
    const providers = sb.providers || [];
    if (providers.length > 0) {
      chunks.push(`<div class="an-sb-card-grid">${providers.map((p) => {
        const probe = p.lastProbe;
        const probeBadge = probe?.ok
          ? `<span class="an-sb-ttft-badge ok">Ready · ${Number(probe.ttftMs)}ms</span>`
          : probe
            ? `<span class="an-sb-ttft-badge err" title="${esc(probe.errorHint || "")}">✖ ${esc(probe.stage || "err")}</span>`
            : `<span class="an-sb-ttft-badge">未测速</span>`;
        const roleTags = (p.inUseByRoles || []).map((r) => `<span class="an-sb-role-tag">${esc(r.toUpperCase())}</span>`).join("");
        const inUse = (p.inUseByRoles || []).length > 0;
        const keyTxt = p.credential?.configured ? `${p.credential.masked} (${p.credential.source})` : "未配置密钥";
        const firstModel = p.models?.[0]?.id || "";
        return `
          <div class="an-sb-card" data-sb-provider="${esc(p.id)}">
            <div class="an-vault-row-top">
              <div><strong class="mono">${esc(p.displayName || p.id)}</strong> <span class="muted mono" style="font-size:10px">[${esc(p.api)}]</span></div>
              ${probeBadge}
            </div>
            <div class="muted mono" style="font-size:10px;word-break:break-all">${esc(p.baseURL)} · ${esc(keyTxt)}</div>
            <div style="display:flex;gap:4px;flex-wrap:wrap;align-items:center">
              <span class="mono muted" style="font-size:10px">模型: ${esc((p.models || []).map((m) => m.id).join(", "))}</span>
              ${roleTags}
            </div>
            ${probe && !probe.ok && probe.errorHint ? `<div style="font-size:10px;color:#fca5a5">${esc(probe.errorHint)}</div>` : ""}
            <div class="an-sb-card-actions">
              <button type="button" class="an-btn-amber" data-sb-act="probe">⚡ 真实验活测速</button>
              <button type="button" class="an-btn-chip" data-sb-act="lead" data-sb-model="${esc(firstModel)}">设为 Lead</button>
              <button type="button" class="an-btn-chip" data-sb-act="partner" data-sb-model="${esc(firstModel)}">设为 Partner</button>
              <button type="button" class="an-btn-ghost" data-sb-act="edit">编辑</button>
              <button type="button" class="an-btn-ghost" data-sb-act="clone">复制为备用卡</button>
              <button type="button" class="an-btn-ghost" data-sb-act="delete" ${inUse ? 'disabled title="角色槽位正在使用，无法删除"' : ""}>删除</button>
            </div>
          </div>`;
      }).join("")}</div>`);
    } else if (tab === "api") {
      chunks.push('<div class="muted" style="font-size:12px;padding:8px">暂无已配置 API / 中转站渠道，点击右上「+ 新增渠道」添加。</div>');
    }
  }

  if (showOAuth) {
    const flows = sb.oauthFlows || [];
    chunks.push(flows.map((f) => {
      const unserved = Boolean(f.unserved || f.unserved_oauth);
      const canOAuth = Boolean(f.supports_oauth || f.oauth_supported || f.methods?.some((m) => m.id === "oauth"));
      const canKey = Boolean(f.supports_api_key || f.methods?.some((m) => m.id === "api-key"));
      const badgeCls = f.configured ? "ok" : unserved ? "unserved" : "";
      const badgeLabel = f.configured ? `${f.auth_kind || "configured"}${f.masked ? ` · ${f.masked}` : ""}` : unserved ? "UNSERVED_OAUTH (请用 API Key 或 openai-codex)" : "Not configured";
      return `
        <div class="an-vault-row" data-oauth-provider="${esc(f.provider)}">
          <div class="an-vault-row-top">
            <div><strong class="mono">${esc(f.provider)}</strong> <span class="muted" style="font-size:11px;margin-left:6px">${esc(f.login_label || f.label || f.name || "")}</span></div>
            <span class="an-vault-badge mono ${badgeCls}">${esc(badgeLabel)}</span>
          </div>
          <div class="an-form-row">
            <input class="an-vault-key-input" type="password" autocomplete="new-password" placeholder="API Key 或 OAuth code...">
            ${canOAuth && !unserved ? `<button type="button" class="an-btn-chip" data-oauth-action="oauth">OAuth</button>` : ""}
            ${canKey ? `<button type="button" class="an-btn-emerald" data-oauth-action="api-key">保存 Key</button>` : ""}
            ${f.configured ? `<button type="button" class="an-btn-amber" data-oauth-action="logout">注销</button>` : ""}
            <button type="button" class="an-btn-chip" data-oauth-action="lead">设为 Lead</button>
            <button type="button" class="an-btn-chip" data-oauth-action="partner">设为 Partner</button>
          </div>
        </div>`;
    }).join(""));
  }

  el.oauthList.innerHTML = chunks.join("");
  el.oauthList.querySelectorAll("[data-sb-act]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const pid = btn.closest("[data-sb-provider]")?.getAttribute("data-sb-provider");
      const act = btn.getAttribute("data-sb-act");
      const prov = (sb.providers || []).find((x) => x.id === pid);
      if (!pid || !prov) return;
      try {
        if (act === "probe") {
          btn.disabled = true;
          const res = await apiAdmin(`/api/settings/providers/${encodeURIComponent(pid)}/probe`, {
            body: {},
            allowLogicalFalse: true,
          });
          showToast(res.ok ? `${pid} Ready · ${res.ttftMs}ms` : `${pid} 探测失败：${res.errorHint || res.stage || "error"}`);
          await openOAuthVault();
        } else if (act === "lead" || act === "partner") {
          await assignProviderToRole(act, pid, btn.getAttribute("data-sb-model") || prov.models?.[0]?.id);
        } else if (act === "edit") {
          openSwitchboardEditor({ provider: prov });
        } else if (act === "clone") {
          openSwitchboardEditor({ cloneFrom: prov });
        } else if (act === "delete") {
          await apiAdmin(`/api/settings/providers/${encodeURIComponent(pid)}?expectedRevision=${encodeURIComponent(String(sb.revision))}`, { method: "DELETE" });
          showToast(`已删除渠道 ${pid}`);
          await openOAuthVault();
          await refreshAll();
        }
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.disabled = false;
      }
    });
  });

  el.oauthList.querySelectorAll("[data-oauth-action]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const row = btn.closest("[data-oauth-provider]");
      const provider = row?.getAttribute("data-oauth-provider");
      const act = btn.getAttribute("data-oauth-action");
      const inputVal = row?.querySelector(".an-vault-key-input")?.value?.trim() || "";
      if (!provider) return;
      try {
        if (act === "lead" || act === "partner" || act === "watchdog") {
          await assignProviderToRole(act, provider, sbDefaultModelForProvider(sb, provider, act));
          return;
        }
        if (act === "logout") {
          await apiAdmin(`/auth/flows/${encodeURIComponent(provider)}`, { body: { action: "logout" } });
        } else if (act === "api-key") {
          if (!inputVal) return showToast("请输入 API Key");
          await apiAdmin(`/auth/flows/${encodeURIComponent(provider)}`, { body: { action: "start", method: "api-key", api_key: inputVal } });
        } else if (act === "oauth") {
          await apiAdmin(`/auth/flows/${encodeURIComponent(provider)}`, { body: { action: "start", method: "oauth", ...(inputVal ? { code: inputVal } : { simulate: true }) } });
        }
        showToast(`已更新 ${provider} 凭证`);
        await openOAuthVault();
        await refreshAll();
      } catch (err) {
        showToast(err.message);
      }
    });
  });
}

function bindSwitchboardEventsOnce() {
  if (!el.oauthModal || el.oauthModal._sbBound) return;
  el.oauthModal._sbBound = true;
  el.oauthModal.querySelectorAll("[data-sb-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.sbTab = btn.getAttribute("data-sb-tab") || "all";
      el.oauthModal.querySelectorAll("[data-sb-tab]").forEach((b) => b.classList.toggle("active", b.getAttribute("data-sb-tab") === state.sbTab));
      if (state.switchboard) renderSwitchboardPool(state.switchboard);
    });
  });
  el.btnSbAddProvider?.addEventListener("click", () => openSwitchboardEditor({ presetId: "codex-relay" }));
  document.getElementById("btn-sb-close-editor")?.addEventListener("click", () => el.sbEditorPanel?.classList.add("hidden"));
  document.getElementById("btn-sb-cancel-editor")?.addEventListener("click", () => el.sbEditorPanel?.classList.add("hidden"));
  el.btnSbToggleEye?.addEventListener("click", () => {
    if (el.sbEdApiKey) el.sbEdApiKey.type = el.sbEdApiKey.type === "password" ? "text" : "password";
  });
  el.btnSbProbeDraft?.addEventListener("click", async () => {
    try {
      const { id, body } = collectSwitchboardEditorPayload();
      const res = await apiAdmin("/api/settings/providers/probe", {
        body: { id, ...body },
        allowLogicalFalse: true,
      });
      renderEditorProbeBanner(res);
    } catch (err) {
      renderEditorProbeBanner({ ok: false, errorHint: err.message });
    }
  });
  el.sbProviderForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const { id, body } = collectSwitchboardEditorPayload();
      await apiAdmin(`/api/settings/providers/${encodeURIComponent(id)}`, { method: "PUT", body });
      el.sbEditorPanel?.classList.add("hidden");
      showToast(`渠道 ${id} 已保存`);
      await openOAuthVault();
      await refreshAll();
    } catch (err) {
      showToast(err.message);
    }
  });
  el.btnSbSaveRoles?.addEventListener("click", async () => {
    if (!state.switchboard || !el.sbRolesGrid) return;
    try {
      const payload = { applyToRunningWorkers: Boolean(el.sbApplyRunning?.checked), expectedRevision: state.switchboard.revision };
      el.sbRolesGrid.querySelectorAll("[data-sb-role]").forEach((card) => {
        const role = card.getAttribute("data-sb-role");
        const provider = card.querySelector(".sb-role-provider")?.value?.trim();
        const model = card.querySelector(".sb-role-model")?.value?.trim();
        const effort = card.querySelector(".sb-role-effort")?.value?.trim();
        if (role && provider && model) payload[role] = { provider, model, reasoningEffort: effort || null };
      });
      await apiAdmin("/api/settings/roles", { method: "PUT", body: payload });
      showToast("主从角色槽位已保存");
      await openOAuthVault();
      await refreshAll();
    } catch (err) {
      showToast(err.message);
    }
  });
}

async function openOAuthVault() {
  if (!el.oauthModal || !el.oauthList) return;
  bindSwitchboardEventsOnce();
  el.oauthList.innerHTML = '<div class="muted" style="font-size:12px">Loading Switchboard...</div>';
  el.oauthModal.classList.remove("hidden");
  try {
    const sb = await apiGet("/api/settings/switchboard");
    state.switchboard = sb;
    renderSwitchboardRoles(sb);
    renderSwitchboardPool(sb);
  } catch (err) {
    el.oauthList.innerHTML = `<div class="muted">${esc(err.message)}</div>`;
  }
}

async function openWorkerInspector(wid, tab = "current") {
  if (!el.workerModal || !wid) return;
  state.activeWorkerId = wid;
  state.activeWorkerSurface = tab;
  el.workerModal.classList.remove("hidden");
  el.workerModal.querySelectorAll(".an-surface-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-wsurface") === tab);
  });
  if (el.wkHandActions) el.wkHandActions.classList.toggle("hidden", tab !== "hand");
  if (el.wkTitle) el.wkTitle.textContent = `Worker ${wid}`;
  try {
    const pulse = await apiGet(`/workers/${encodeURIComponent(wid)}`);
    if (el.wkPulseMeta) {
      el.wkPulseMeta.textContent = `preset=${pulse.brain?.preset} · model=${pulse.brain?.model_route || pulse.brain?.model} · hand=${pulse.hand?.driver} (${pulse.hand?.changes || 0} changes)`;
    }
    if (el.wkPulseBox) {
      el.wkPulseBox.textContent = JSON.stringify(pulse);
    }
    const ctx = await apiGet(`/workers/${encodeURIComponent(wid)}/context?include_shadowed=1&include_log_only=1`);
    if (el.wkSpills) {
      const spills = ctx.spills || [];
      el.wkSpills.innerHTML = spills
        .map((loc) => `<button type="button" class="an-spill-chip mono" data-spill-loc="${esc(loc)}">Spill: ${esc(loc.slice(0, 26))}...</button>`)
        .join("");
      el.wkSpills.querySelectorAll("[data-spill-loc]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const loc = btn.getAttribute("data-spill-loc");
          try {
            const sp = await apiGet(`/spills/${encodeURIComponent(loc)}`);
            if (el.wkPre) el.wkPre.textContent = sp.content || JSON.stringify(sp, null, 2);
          } catch (err) {
            showToast(err.message);
          }
        });
      });
    }
    if (tab === "hand") {
      const handData = await apiGet(`/workers/${encodeURIComponent(wid)}/hand/changes`);
      if (el.wkPre) el.wkPre.textContent = JSON.stringify(handData, null, 2);
    } else if (tab === "shadowed") {
      if (el.wkPre) el.wkPre.textContent = JSON.stringify(ctx.shadowed_items || [], null, 2);
    } else if (tab === "log-only") {
      if (el.wkPre) el.wkPre.textContent = JSON.stringify(ctx.log_only_items || [], null, 2);
    } else {
      if (el.wkPre) el.wkPre.textContent = JSON.stringify(ctx, null, 2);
    }
  } catch (err) {
    if (el.wkPre) el.wkPre.textContent = `Error: ${err.message}`;
  }
}

async function loadDetail(agentId) {
  if (!agentId) return;
  try {
    const [detail, bg] = await Promise.all([
      apiGet(`/api/console/agentnet/agents/${encodeURIComponent(agentId)}`).catch(() => null),
      apiGet(`/agents/${encodeURIComponent(agentId)}/bg`).catch(() => null),
    ]);
    if (detail) {
      if (bg && !detail.bg) detail.bg = bg;
      state.detail = detail;
    } else if (bg) {
      state.detail = { ok: true, agent: { agent_id: agentId }, bg, workers: [], threads: [], timeline: [] };
    }
    renderCenterStage();
    renderRightInspector();
    if (state.mode === "telemetry") renderTelemetry();
  } catch {}
}

async function refreshAll() {
  try {
    const [snap, nodeRes] = await Promise.all([
      apiGet("/api/console/agentnet"),
      apiGet("/node/agents").catch(() => null),
    ]);
    if (nodeRes && Array.isArray(nodeRes.agents)) {
      snap.node_agents = nodeRes.agents;
      if (nodeRes.primary_sa_id) snap.primary_sa_id = nodeRes.primary_sa_id;
    }
    state.snapshot = snap;
    const viewAgents = getNormalizedAgentsForView();
    const subSa = detectSubdomainSaFromLocation();
    if (subSa && !state.subdomainApplied && viewAgents.some((a) => a.agent_id === subSa)) {
      state.selectedId = subSa;
      state.subdomainApplied = true;
      state.mode = "stage";
    } else if (viewAgents.length && (!state.selectedId || !viewAgents.some((a) => a.agent_id === state.selectedId))) {
      state.selectedId = viewAgents[0].agent_id;
    }
    if (state.selectedId) {
      await loadDetail(state.selectedId);
    }
    renderAll();
  } catch (err) {
    showToast(err.message);
  }
}

let activeEventSource = null;

function connectSse() {
  try {
    if (activeEventSource) {
      try { activeEventSource.close(); } catch {}
      activeEventSource = null;
    }
    const sseUrl = state.token
      ? `/api/events?token=${encodeURIComponent(state.token)}`
      : "/api/events";
    const es = new EventSource(sseUrl);
    activeEventSource = es;
    es.onopen = () => {
      if (el.ssePill) el.ssePill.textContent = "LIVE";
    };
    es.onerror = () => {
      if (el.ssePill) el.ssePill.textContent = "RECONNECT";
    };
    es.onmessage = (msgEv) => {
      try {
        const ev = JSON.parse(msgEv.data || "{}");
        if (ev.type === "inbox.received" || ev.type === "router.sorted" || ev.type === "router.escalated_to_you") {
          state.pulseUntil = Date.now() + 1800;
          if (ev.item?.target_agent_id) state.pulseTargetAgentId = ev.item.target_agent_id;
          if (ev.item?.route_path) state.pulseRoutePath = ev.item.route_path;
        }
        if (ev.type === "switchboard.updated" && el.oauthModal && !el.oauthModal.classList.contains("hidden")) {
          void openOAuthVault();
        }
      } catch {}
      void refreshAll();
    };
  } catch {}
}

function runDemoWalkthrough() {
  const agent = getSelectedAgent();
  if (!agent) {
    showToast("请先创建一个 Super Agent");
    return;
  }
  if (state.walkthroughTimer) {
    clearInterval(state.walkthroughTimer);
    state.walkthroughTimer = null;
  }
  const steps = [
    { tool: "browser", state: "WORKING", title: "Scanning Obscura Web Sandbox", sub: "Reading PR diff & DOM checks" },
    { tool: "vault", state: "WORKING", title: "Querying RefGraph & Memory Vault", sub: "Hydrating 2-hop CAS blobs" },
    { tool: "exchange", state: "WORKING", title: "Routing Fast-Path Thread Signal", sub: "0 Router tokens consumed" },
    { tool: "layerfs", state: "NEEDS_APPROVAL", title: "Promoting Verified LayerFS Diff", sub: "Awaiting human review gate" },
  ];
  let idx = 0;
  const applyStep = async () => {
    const s = steps[idx++];
    if (!s) {
      clearInterval(state.walkthroughTimer);
      state.walkthroughTimer = null;
      return;
    }
    if (canWriteAdmin() && s.state !== "NEEDS_APPROVAL") {
      await apiAdmin(`/api/agents/${encodeURIComponent(agent.agent_id)}/tool-activity`, {
        body: { tool: s.tool, active: true, title: s.title, subtitle: s.sub, step_index: idx, step_total: 4, tokens_delta: 250 },
      }).catch(() => {});
      await refreshAll();
      return;
    }
    if (canWriteAdmin() && s.state === "NEEDS_APPROVAL") {
      await apiAdmin(`/api/agents/${encodeURIComponent(agent.agent_id)}/approvals`, {
        body: { tool: "layerfs", summary: s.title, detail: s.sub },
      }).catch(() => {});
      await refreshAll();
      return;
    }
    const base = structuredClone(resolveCurrentOverview());
    base.agent_id = agent.agent_id;
    base.paused = false;
    base.activity_state = s.state;
    base.current_task.title = s.title;
    base.current_task.subtitle = s.sub;
    base.current_task.step_index = idx;
    base.current_task.step_total = 4;
    base.current_task.progress_ratio = idx / 4;
    base.current_task.tokens_used += 250;
    base.tools_telemetry.actions_today += 1;
    base.tools_telemetry.tools = base.tools_telemetry.tools.map((t) => {
      if (t.id !== s.tool) return { ...t, state: "IDLE" };
      return { ...t, uses_today: t.uses_today + 1, state: s.state === "NEEDS_APPROVAL" ? "WAITING" : "IN_USE" };
    });
    if (s.state === "NEEDS_APPROVAL") {
      base.pending_approval = {
        approval_id: "apr_demo",
        tool: "layerfs",
        summary: s.title,
        detail: s.sub,
        meta_line: "LAYERFS COW PROMOTION",
      };
    } else {
      base.pending_approval = null;
    }
    state.previewOverride = { agent_id: agent.agent_id, overview: base };
    renderRightInspector();
    paintAllSpriteCanvases();
  };
  void applyStep();
  state.walkthroughTimer = setInterval(() => void applyStep(), 1400);
}

function bindEvents() {
  el.modeStage?.addEventListener("click", () => {
    state.mode = "stage";
    renderModeVisibility();
  });
  el.modeCanvas?.addEventListener("click", () => {
    state.mode = "canvas";
    renderModeVisibility();
  });
  el.modeTelemetry?.addEventListener("click", () => {
    state.mode = "telemetry";
    renderModeVisibility();
  });

  el.btnBrandHome?.addEventListener("click", () => {
    state.mode = "canvas";
    state.canvasSubView = "board";
    renderModeVisibility();
  });
  el.btnRefresh?.addEventListener("click", () => void refreshAll());

  el.btnCanvasBoard?.addEventListener("click", () => {
    state.canvasSubView = "board";
    renderModeVisibility();
  });
  el.btnCanvasTree?.addEventListener("click", () => {
    state.canvasSubView = "tree";
    renderModeVisibility();
  });
  el.btnDemoTriage?.addEventListener("click", () => void runDemoTriage());

  el.inboxDropForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = el.inboxInput?.value.trim() || "";
    if (!text) return;
    const sourceChannel = el.inboxSource?.value || "cli";
    try {
      const res = await apiAdmin("/api/router/inbox", {
        body: {
          title: text.slice(0, 60),
          text,
          source_channel: sourceChannel,
          dispatch_mode: "async",
        },
      });
      el.inboxInput.value = "";
      state.pulseUntil = Date.now() + 1800;
      state.pulseTargetAgentId = res.item?.target_agent_id || null;
      state.pulseRoutePath = res.item?.route_path || null;
      showToast(
        res.needs_you
          ? "Router 无法确定目标，已转交 You (主 Chat)"
          : `Router 已分拣至 ${getAgentDisplayName(res.routed_to)}`,
      );
      await refreshAll();
    } catch (err) {
      showToast(err.message);
    }
  });

  // Provenance Modal actions
  document.getElementById("btn-close-prov-modal")?.addEventListener("click", () => {
    el.provModal?.classList.add("hidden");
  });
  el.btnProvExpand?.addEventListener("click", async () => {
    if (!el.provDetailPre) return;
    const willShow = el.provDetailPre.classList.contains("hidden");
    el.provDetailPre.classList.toggle("hidden", !willShow);
    const item = state.activeProvenanceItem;
    if (willShow && item?.trigger_id) {
      try {
        const recall = await apiGet(`/api/refgraph/recall?id=${encodeURIComponent(item.trigger_id)}&hops=2&expand_cas=1`);
        el.provDetailPre.textContent = JSON.stringify({ item, refgraph_recall: recall }, null, 2);
      } catch {}
    }
  });
  el.btnProvOpenStage?.addEventListener("click", () => {
    const item = state.activeProvenanceItem;
    if (item?.target_agent_id) {
      selectAgentById(item.target_agent_id);
      if (item.thread_id && el.composerThread) {
        state.threadFilter = item.thread_id;
        el.composerThread.value = item.thread_id;
      }
    }
    el.provModal?.classList.add("hidden");
    state.mode = "stage";
    renderModeVisibility();
  });
  el.btnProvReassign?.addEventListener("click", async () => {
    const item = state.activeProvenanceItem;
    const targetId = el.provReassignSelect?.value || "";
    if (!item || item._synthetic || !targetId) return;
    try {
      const res = await apiAdmin(`/api/router/you/${encodeURIComponent(item.item_id)}/resolve`, {
        body: { action: "assign", target_agent_id: targetId },
      });
      state.pulseUntil = Date.now() + 1800;
      state.pulseTargetAgentId = targetId;
      state.pulseRoutePath = "human_assigned";
      openProvenanceModal(res.item);
      showToast(`已改派至 ${getAgentDisplayName(targetId)}`);
      await refreshAll();
    } catch (err) {
      showToast(err.message);
    }
  });
  el.btnProvEscalate?.addEventListener("click", async () => {
    const item = state.activeProvenanceItem;
    if (!item || item._synthetic) return;
    try {
      const res = await apiAdmin(`/api/router/you/${encodeURIComponent(item.item_id)}/resolve`, {
        body: { action: "escalate" },
      });
      openProvenanceModal(res.item);
      showToast("已转交 You (主 Chat)");
      await refreshAll();
    } catch (err) {
      showToast(err.message);
    }
  });
  el.btnProvReplay?.addEventListener("click", async () => {
    const item = state.activeProvenanceItem;
    if (!item || item._synthetic) return;
    try {
      const res = await apiAdmin(`/api/router/you/${encodeURIComponent(item.item_id)}/resolve`, {
        body: { action: "replay" },
      });
      openProvenanceModal(res.item);
      showToast("已触发任务重放");
      await refreshAll();
    } catch (err) {
      showToast(err.message);
    }
  });
  el.provReplyForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const item = state.activeProvenanceItem;
    const replyText = el.provReplyInput?.value.trim() || "";
    if (!item || item._synthetic || !replyText) return;
    try {
      const res = await apiAdmin(`/api/router/you/${encodeURIComponent(item.item_id)}/resolve`, {
        body: { action: "reply", reply_text: replyText },
      });
      openProvenanceModal(res.item);
      showToast("已在 You (主 Chat) 拍板结单");
      await refreshAll();
    } catch (err) {
      showToast(err.message);
    }
  });

  el.btnUnlock?.addEventListener("click", () => {
    el.unlockPopover?.classList.toggle("hidden");
    el.btnLock?.classList.toggle("hidden", !state.token);
  });
  el.btnUnlockClose?.addEventListener("click", () => el.unlockPopover?.classList.add("hidden"));
  el.unlockForm?.addEventListener("submit", (e) => {
    e.preventDefault();
    const val = el.tokenInput?.value.trim() || "";
    if (!val) return;
    state.token = val;
    state.remoteAuthRequired = false;
    persistStoredToken(val);
    el.unlockPopover?.classList.add("hidden");
    renderAuthPill();
    showToast("管理权限已解锁");
    connectSse();
    void refreshAll();
  });
  el.btnLock?.addEventListener("click", () => {
    state.token = "";
    clearStoredToken();
    el.unlockPopover?.classList.add("hidden");
    renderAuthPill();
    showToast("已清除本地会话 Token");
    connectSse();
  });

  el.agentFilter?.addEventListener("input", () => {
    state.rosterQuery = el.agentFilter.value;
    renderRoster();
  });

  el.cohortPills?.querySelectorAll(".an-cohort-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      const c = btn.getAttribute("data-cohort") || "all";
      state.cohortFilter = state.cohortFilter === c ? "all" : c;
      el.cohortPills.querySelectorAll(".an-cohort-pill").forEach((b) =>
        b.classList.toggle("active", b.getAttribute("data-cohort") === state.cohortFilter),
      );
      renderCenterStage();
    });
  });

  el.btnClearCohort?.addEventListener("click", () => {
    state.cohortFilter = "all";
    el.cohortPills?.querySelectorAll(".an-cohort-pill").forEach((b) => b.classList.remove("active"));
    renderCenterStage();
  });

  el.scopeSwitch?.querySelectorAll(".an-scope-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.scopeFilter = btn.getAttribute("data-scope") || "all";
      el.scopeSwitch.querySelectorAll(".an-scope-btn").forEach((b) =>
        b.classList.toggle("active", b.getAttribute("data-scope") === state.scopeFilter),
      );
      renderRoster();
    });
  });

  // Pause / Resume Circular Button
  el.pauseBtn?.addEventListener("click", async () => {
    const ov = resolveCurrentOverview();
    const aid = getSelectedAgent()?.agent_id;
    if (!aid) return;
    const nextPaused = !ov.paused;
    try {
      await apiAdmin(`/api/agents/${encodeURIComponent(aid)}/pause-wake`, { body: { paused: nextPaused } });
      state.previewOverride = null;
      showToast(`${getSelectedAgent()?.name || aid} ${nextPaused ? "paused" : "resumed"}`);
      await refreshAll();
    } catch (err) {
      showToast(err.message);
    }
  });

  // Cycle Avatar Archetype
  el.btnCycleArchetype?.addEventListener("click", async () => {
    const ov = resolveCurrentOverview();
    const aid = getSelectedAgent()?.agent_id;
    if (!aid) return;
    const idx = ARCHETYPES.indexOf(ov.avatar_archetype);
    const nextArch = ARCHETYPES[(idx + 1) % ARCHETYPES.length];
    if (canWriteAdmin()) {
      await apiAdmin(`/api/agents/${encodeURIComponent(aid)}`, { method: "PATCH", body: { avatar_archetype: nextArch } }).catch(() => {});
      await refreshAll();
    } else {
      const clone = structuredClone(ov);
      clone.agent_id = aid;
      clone.avatar_archetype = nextArch;
      state.previewOverride = { agent_id: aid, overview: clone };
      paintAllSpriteCanvases();
    }
    showToast(`形象已切换为 ${nextArch}`);
  });

  // Approve / Decline inline banner
  const handleResolveApproval = async (decision) => {
    const ov = resolveCurrentOverview();
    const aid = getSelectedAgent()?.agent_id;
    if (!aid || !ov.pending_approval) return;
    try {
      if (state.previewOverride && ov.pending_approval.approval_id === "apr_demo") {
        const clone = structuredClone(ov);
        clone.pending_approval = null;
        clone.activity_state = decision === "approve" ? "WORKING" : "IDLE";
        clone.current_task.title = decision === "approve" ? "Approved speculative promotion" : "Choosing the next task";
        state.previewOverride = { agent_id: aid, overview: clone };
        renderRightInspector();
      } else {
        await apiAdmin(
          `/api/agents/${encodeURIComponent(aid)}/approvals/${encodeURIComponent(ov.pending_approval.approval_id)}/resolve`,
          { body: { decision } },
        );
        state.previewOverride = null;
        await refreshAll();
      }
      showToast(decision === "approve" ? `✓ Approved ${ov.pending_approval.summary}` : "Declined action");
    } catch (err) {
      showToast(err.message);
    }
  };
  el.btnApprove?.addEventListener("click", () => void handleResolveApproval("approve"));
  el.btnDecline?.addEventListener("click", () => void handleResolveApproval("decline"));

  el.btnMessageAgent?.addEventListener("click", () => {
    state.mode = "stage";
    renderModeVisibility();
    el.composerInput?.focus();
  });

  // Multi-channel Trigger Composer
  el.composerForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const aid = getSelectedAgent()?.agent_id;
    const text = el.composerInput?.value.trim() || "";
    if (!aid || !text) return;
    try {
      const res = await apiAdmin(`/api/agents/${encodeURIComponent(aid)}/trigger`, {
        body: {
          source_channel: el.composerChannel?.value || "cli",
          thread_id: el.composerThread?.value.trim() || null,
          text,
        },
      });
      el.composerInput.value = "";
      showToast(`Trigger routed via ${res.route_path}`);
      await refreshAll();
    } catch (err) {
      showToast(err.message);
    }
  });

  el.btnDemoWalkthrough?.addEventListener("click", runDemoWalkthrough);
  el.btnTriggerSpec?.addEventListener("click", async () => {
    const aid = getSelectedAgent()?.agent_id;
    if (!aid) return;
    try {
      const res = await apiAdmin(`/api/agents/${encodeURIComponent(aid)}/speculative`, {
        body: { clue: "Speculative LayerFS trial triggered from Stage", verify_cmd: "exit 0" },
      });
      showToast(`Speculative CoW ${res.worker_id}: ${res.route_path}`);
      await refreshAll();
    } catch (err) {
      showToast(err.message);
    }
  });

  // Watchdog Tick & Ask
  el.btnWdTick?.addEventListener("click", async () => {
    try {
      const res = await apiAdmin("/api/watchdog/tick", { body: {} });
      showToast(`Watchdog 巡检完成 (${res.inspected_workers} workers, ${res.interventions} interventions)`);
      await refreshAll();
    } catch (err) {
      showToast(err.message);
    }
  });

  el.wdAskForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const q = el.wdQuestion?.value.trim() || "";
    if (!q) return;
    try {
      const res = await apiAdmin("/api/watchdog/ask", { body: { question: q } });
      if (el.wdDiagnosis) el.wdDiagnosis.textContent = res.answer;
      el.wdQuestion.value = "";
    } catch (err) {
      showToast(err.message);
    }
  });

  // Canvas Controls
  document.querySelectorAll("button[data-cfilter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.canvasFilter = btn.getAttribute("data-cfilter") || "all";
      renderCausalCanvas();
    });
  });
  document.getElementById("btn-an-zoom-in")?.addEventListener("click", () => {
    state.canvasScale = Math.min(2.2, Number((state.canvasScale + 0.15).toFixed(2)));
    renderCausalCanvas();
  });
  document.getElementById("btn-an-zoom-out")?.addEventListener("click", () => {
    state.canvasScale = Math.max(0.5, Number((state.canvasScale - 0.15).toFixed(2)));
    renderCausalCanvas();
  });
  document.getElementById("btn-an-zoom-reset")?.addEventListener("click", () => {
    state.canvasScale = 1;
    state.canvasTx = 24;
    state.canvasTy = 24;
    renderCausalCanvas();
  });

  // Docs & Router Policy
  document.querySelectorAll(".an-doc-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      state.activeDoc = tab.getAttribute("data-doc") || "SOUL.md";
      document.querySelectorAll(".an-doc-tab").forEach((t) =>
        t.classList.toggle("active", t.getAttribute("data-doc") === state.activeDoc),
      );
      if (el.docEditor) el.docEditor.value = state.detail?.docs?.[state.activeDoc] || "";
    });
  });
  el.btnSaveDoc?.addEventListener("click", async () => {
    const aid = getSelectedAgent()?.agent_id;
    if (!aid) return;
    try {
      await apiAdmin(`/api/agents/${encodeURIComponent(aid)}/docs`, {
        method: "PUT",
        body: { file: state.activeDoc, content: el.docEditor?.value || "" },
      });
      showToast(`${state.activeDoc} 已保存`);
      await refreshAll();
    } catch (err) {
      showToast(err.message);
    }
  });
  el.btnSavePolicy?.addEventListener("click", async () => {
    const aid = getSelectedAgent()?.agent_id;
    if (!aid) return;
    try {
      await apiAdmin(`/api/agents/${encodeURIComponent(aid)}/router-session`, {
        body: {
          batch_window_ms: Number(el.policyBatchMs?.value || 200),
          max_batch_size: Number(el.policyBatchMax?.value || 8),
          channel_policies: { im: { max_words: Number(el.policyImWords?.value || 100) } },
        },
      });
      showToast("Router Session 策略已热更新");
      await refreshAll();
    } catch (err) {
      showToast(err.message);
    }
  });

  // Modals: New Agent, OAuth Vault, Worker Inspector, PeerMesh, Share, Recall
  el.btnOAuthVault?.addEventListener("click", () => void openOAuthVault());
  document.getElementById("btn-close-oauth-modal")?.addEventListener("click", () => el.oauthModal?.classList.add("hidden"));
  document.getElementById("btn-close-worker-modal")?.addEventListener("click", () => el.workerModal?.classList.add("hidden"));
  el.workerModal?.querySelectorAll(".an-surface-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      const s = btn.getAttribute("data-wsurface") || "current";
      if (state.activeWorkerId) void openWorkerInspector(state.activeWorkerId, s);
    });
  });
  el.wkSteerForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const wid = state.activeWorkerId;
    const text = el.wkSteerInput?.value?.trim() || "";
    if (!wid || !text) return;
    try {
      await apiAdmin(`/workers/${encodeURIComponent(wid)}/steer`, { body: { text } });
      el.wkSteerInput.value = "";
      showToast(`已热引导 Worker ${wid}`);
      await openWorkerInspector(wid, state.activeWorkerSurface || "current");
    } catch (err) {
      showToast(err.message);
    }
  });
  el.wkSwitchForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const wid = state.activeWorkerId;
    const route = el.wkSwitchInput?.value?.trim() || "";
    if (!wid || !route) return;
    try {
      await apiAdmin(`/workers/${encodeURIComponent(wid)}/switch-model`, { body: { model_route: route } });
      el.wkSwitchInput.value = "";
      showToast(`已热切换模型为 ${route}`);
      await openWorkerInspector(wid, state.activeWorkerSurface || "current");
    } catch (err) {
      showToast(err.message);
    }
  });
  document.getElementById("btn-wk-hand-fork")?.addEventListener("click", async () => {
    const wid = state.activeWorkerId;
    if (!wid) return;
    try {
      const res = await apiAdmin(`/workers/${encodeURIComponent(wid)}/hand/fork`, { body: {} });
      showToast(`已分叉 Hand -> ${res.forked_wid}`);
      await refreshAll();
    } catch (err) {
      showToast(err.message);
    }
  });
  document.getElementById("btn-wk-hand-publish")?.addEventListener("click", async () => {
    const wid = state.activeWorkerId;
    if (!wid) return;
    try {
      await apiAdmin(`/workers/${encodeURIComponent(wid)}/hand/publish`, { body: { message: "Publish from Dashboard" } });
      showToast(`Hand ${wid} 已发布`);
      await openWorkerInspector(wid, "hand");
    } catch (err) {
      showToast(err.message);
    }
  });
  document.getElementById("btn-wk-hand-discard")?.addEventListener("click", async () => {
    const wid = state.activeWorkerId;
    if (!wid) return;
    try {
      await apiAdmin(`/workers/${encodeURIComponent(wid)}/hand/discard`, { body: {} });
      showToast(`Hand ${wid} 已丢弃`);
      await refreshAll();
    } catch (err) {
      showToast(err.message);
    }
  });

  let createIdManuallyEdited = false;
  const updateCreateSubdomainPreview = () => {
    if (!el.newAgentSubdomainPreview) return;
    const rawId = el.newAgentId?.value?.trim().toLowerCase() || "";
    el.newAgentSubdomainPreview.textContent = `${rawId || "<sa_id>"}.agents.example.com`;
  };
  const showCreateAgentError = (msg) => {
    if (!el.newAgentError) return;
    if (msg) {
      el.newAgentError.textContent = String(msg);
      el.newAgentError.classList.remove("hidden");
    } else {
      el.newAgentError.textContent = "";
      el.newAgentError.classList.add("hidden");
    }
  };
  function openCreateAgentModal() {
    el.createForm?.reset();
    createIdManuallyEdited = false;
    showCreateAgentError("");
    updateCreateSubdomainPreview();
    if (el.newAgentModelHint) {
      const sampleAgent = getNormalizedAgentsForView()[0] || null;
      const roles = state.switchboard?.roles || {};
      const lead = roles.lead || sampleAgent?.leadModel;
      const partner = roles.partner || sampleAgent?.partnerModel;
      el.newAgentModelHint.textContent = lead?.model
        ? `默认继承 Switchboard 角色模型：Lead=${lead.provider}/${lead.model} · Partner=${partner?.provider || "deepseek"}/${partner?.model || "deepseek-flash"}`
        : "默认继承 DSH Switchboard 当前 Lead / Partner 模型配置";
    }
    el.createModal?.classList.remove("hidden");
    setTimeout(() => el.newAgentName?.focus(), 30);
  }
  window.__openCreateAgentModal = openCreateAgentModal;

  el.btnNewAgent?.addEventListener("click", openCreateAgentModal);
  el.btnCanvasNewAgent?.addEventListener("click", openCreateAgentModal);
  document.getElementById("btn-close-create-modal")?.addEventListener("click", () => el.createModal?.classList.add("hidden"));
  document.getElementById("btn-cancel-create-modal")?.addEventListener("click", () => el.createModal?.classList.add("hidden"));
  el.newAgentName?.addEventListener("input", () => {
    if (!createIdManuallyEdited && el.newAgentId) {
      el.newAgentId.value = slugifySaId(el.newAgentName.value);
      updateCreateSubdomainPreview();
    }
    showCreateAgentError("");
  });
  el.newAgentId?.addEventListener("input", () => {
    const val = el.newAgentId.value.trim();
    createIdManuallyEdited = Boolean(val);
    updateCreateSubdomainPreview();
    showCreateAgentError("");
  });
  el.createForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const name = el.newAgentName?.value?.trim() || "";
      const saId = (el.newAgentId?.value?.trim() || slugifySaId(name)).toLowerCase();
      if (!name) {
        showCreateAgentError("请输入 Super Agent 名称 (Name)");
        return;
      }
      if (!/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$|^[a-z0-9]$/.test(saId) || saId === "owner" || saId === "all") {
        showCreateAgentError('子域名标识 ID 须为小写英文、数字或连字符 [a-z0-9-]+（不能为 "owner" 或 "all"）');
        return;
      }
      const purpose = el.newAgentRole?.value?.trim() || "";
      const capabilities = el.newAgentCaps?.value?.trim() || "";
      const avatarArchetype = el.newAgentArchetype?.value || "otto_exec";
      const createdRes = await apiAdmin("/node/agents", {
        body: {
          name,
          displayName: name,
          sa_id: saId,
          subdomain: saId,
          purpose,
          capabilities,
          avatar_archetype: avatarArchetype,
        },
      });
      const created = createdRes.agent || {};
      const finalSaId = created.sa_id || saId;
      const finalName = created.name || created.displayName || name;
      el.createModal?.classList.add("hidden");
      state.selectedId = finalSaId;
      showToast(`已创建 Super Agent：${finalName} (@${finalSaId})`);
      await refreshAll();
    } catch (err) {
      showCreateAgentError(err.message);
      showToast(err.message);
    }
  });

  el.btnConnectPeer?.addEventListener("click", () => {
    const ident = state.snapshot?.node_identity || {};
    const peers = state.snapshot?.peers || [];
    const peerLocal = document.getElementById("peer-local-identity");
    if (peerLocal) peerLocal.textContent = `Node: ${ident.node_id || "-"} · Fingerprint: ${ident.fingerprint || "-"}`;
    const sel = document.getElementById("peer-upstream-select");
    if (sel) {
      sel.innerHTML = `<option value="">无上游网关</option>${peers.map((p) => `<option value="${esc(p.peer_id)}" ${p.is_upstream ? "selected" : ""}>${esc(p.peer_id)} (${esc(p.url)})</option>`).join("")}`;
    }
    const list = document.getElementById("peer-modal-list");
    if (list) list.textContent = peers.length ? peers.map((p) => `${p.peer_id} -> ${p.url}`).join("\n") : "暂无已连接 Peer";
    el.peerModal?.classList.remove("hidden");
  });
  document.getElementById("btn-close-peer-modal")?.addEventListener("click", () => el.peerModal?.classList.add("hidden"));
  document.getElementById("btn-save-upstream")?.addEventListener("click", async () => {
    try {
      const val = document.getElementById("peer-upstream-select").value;
      await apiAdmin("/api/router/upstream", { body: { peer_id: val || null } });
      showToast("上游网关已更新");
      await refreshAll();
    } catch (err) {
      showToast(err.message);
    }
  });
  el.peerAddForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await apiAdmin("/api/router/peers", {
        body: {
          peer_id: document.getElementById("peer-add-id").value.trim(),
          url: document.getElementById("peer-add-url").value.trim(),
          public_key_pem: document.getElementById("peer-add-pubkey").value.trim() || undefined,
        },
      });
      showToast("Peer 节点已添加");
      el.peerModal?.classList.add("hidden");
      await refreshAll();
    } catch (err) {
      showToast(err.message);
    }
  });

  el.btnShareModal?.addEventListener("click", () => {
    const pubs = state.snapshot?.published || [];
    const list = document.getElementById("share-published-list");
    if (list) list.textContent = pubs.length ? pubs.map((p) => `/${p.slug} -> ${p.agent_id} (${p.invoke_count} calls)`).join("\n") : "暂无已发布能力";
    el.shareModal?.classList.remove("hidden");
  });
  document.getElementById("btn-close-share-modal")?.addEventListener("click", () => el.shareModal?.classList.add("hidden"));
  el.sharePubForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const aid = getSelectedAgent()?.agent_id;
    if (!aid) return;
    try {
      await apiAdmin(`/api/agents/${encodeURIComponent(aid)}/publish`, {
        body: {
          slug: document.getElementById("share-slug").value.trim(),
          cost_credits: Number(document.getElementById("share-credits").value || 0),
        },
      });
      showToast("能力已发布到 Origin-Shield");
      await refreshAll();
    } catch (err) {
      showToast(err.message);
    }
  });
  el.shareTenantForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const res = await apiAdmin("/api/router/tenants", {
        body: {
          tenant_id: document.getElementById("share-tenant-id").value.trim(),
          credits: Number(document.getElementById("share-tenant-credits").value || 100),
        },
      });
      const box = document.getElementById("share-new-token-box");
      if (box) {
        box.classList.remove("hidden");
        box.textContent = `Token (仅显示一次): ${res.token || JSON.stringify(res)}`;
      }
      await refreshAll();
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById("btn-close-recall-modal")?.addEventListener("click", () => el.recallModal?.classList.add("hidden"));
}

async function boot() {
  if (el.portLabel && window.location.port) {
    el.portLabel.textContent = `:${window.location.port}`;
  }
  renderAuthPill();
  bindEvents();
  if (typeof ResizeObserver === "function" && el.snapzyBoard) {
    const ro = new ResizeObserver(() => {
      if (state.mode === "canvas" && state.canvasSubView === "board") {
        renderSnapzyBusSvg();
      }
    });
    ro.observe(el.snapzyBoard);
  }
  window.addEventListener("resize", () => {
    if (state.mode === "canvas" && state.canvasSubView === "board") {
      renderSnapzyBusSvg();
    }
  });
  await refreshAll();
  connectSse();
  // ~5 FPS crisp procedural pixel sprite animation loop
  setInterval(() => {
    state.animFrame = (state.animFrame + 1) % 240;
    paintAllSpriteCanvases();
  }, 200);
}

void boot();
