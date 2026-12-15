import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  AVATAR_ARCHETYPES,
  CANONICAL_TOOL_SLOTS,
  CLI_DRIVERS,
  DEFAULT_HOME,
  DEFAULT_HOST,
  DEFAULT_MODEL_ROUTES,
  DEFAULT_PORT,
  DEFAULT_PUBLIC_DOMAIN,
  DEFAULT_ROUTER_DISABLED_TOOLS,
  DEFAULT_SERVICE_LABEL,
  DEFAULT_SYSTEMD_UNIT,
  DEFAULT_URL,
  DSH_ROLE_PRESETS,
  ENV_VARS,
  ERROR_CODES,
  EXCHANGE_MODES,
  HAND_DRIVERS,
  INLINE_PREVIEW_MAX_CHARS,
  TOKEN_PREFIXES,
  buildInlinePreview,
  countChannelUnits,
  createHttpError,
  createRouterSessionState,
  createThread,
  createTrigger,
  createWatchdogReport,
  createWorkerSessionRecord,
  defaultArchetypeForAgent,
  generateSessionId,
  isValidAgentId,
  isValidRecipientAddress,
  matchesTopicPattern,
  normalizeTopics,
  parseAgentAddress,
  parseExchangeTarget,
  parseSubdomainAgent,
  resolveAgentNetHome,
  scrubTracePreview,
  shapeChannelEgress,
} from "../src/index.mjs";

describe("@agentnet/protocol", () => {
  it("exports canonical standalone defaults, env vars, and token prefixes", () => {
    assert.equal(DEFAULT_PORT, 4847);
    assert.equal(DEFAULT_HOST, "127.0.0.1");
    assert.equal(DEFAULT_URL, "http://127.0.0.1:4847");
    assert.equal(DEFAULT_HOME, path.join(os.homedir(), ".agentnet"));
    assert.equal(DEFAULT_SERVICE_LABEL, "com.agentnet.daemon");
    assert.equal(DEFAULT_SYSTEMD_UNIT, "agentnetd.service");
    assert.deepEqual(TOKEN_PREFIXES, {
      ADMIN: "an_adm_",
      AGENT: "an_agt_",
      TENANT: "an_pub_",
    });
    assert.equal(ENV_VARS.HOME, "AGENTNET_HOME");
    assert.equal(ENV_VARS.URL, "AGENTNET_URL");
    assert.equal(ENV_VARS.TOKEN, "AGENTNET_TOKEN");
    assert.equal(ENV_VARS.AGENT_ID, "AGENTNET_AGENT_ID");
    assert.equal(ENV_VARS.TRACE_ID, "AGENTNET_TRACE_ID");
    assert.equal(ENV_VARS.PARENT_MSG_ID, "AGENTNET_PARENT_MSG_ID");
    assert.equal(ENV_VARS.DSH_BIN, "AGENTNET_DSH_BIN");
    assert.equal(ENV_VARS.DSH_HOME, "DSH_HOME");
    assert.equal(ENV_VARS.PUBLIC_DOMAIN, "AGENTNET_PUBLIC_DOMAIN");
    assert.deepEqual(CLI_DRIVERS, ["dsh", "mock"]);
    assert.deepEqual(DSH_ROLE_PRESETS, ["router", "watchdog", "architect", "coder", "researcher"]);
    assert.deepEqual(HAND_DRIVERS, ["layerfs", "git-worktree", "sandbox-dir"]);
    assert.equal(DEFAULT_PUBLIC_DOMAIN, "agents.example.com");
    assert.equal(DEFAULT_MODEL_ROUTES.coder, "openai-codex/gpt-5.3-codex");
    assert.deepEqual(parseSubdomainAgent("coder.agents.example.com:4847"), {
      agentId: "coder",
      domain: "agents.example.com",
      host: "coder.agents.example.com",
      isSubdomain: true,
    });
    assert.match(generateSessionId(), /^ses_/);
    assert.equal(resolveAgentNetHome({}, {}), DEFAULT_HOME);
    assert.equal(
      resolveAgentNetHome({}, { AGENTNET_HOME: "~/custom-agentnet" }),
      path.join(os.homedir(), "custom-agentnet"),
    );
  });

  it("parses direct, peer, capability, and topic routing addresses", () => {
    assert.deepEqual(EXCHANGE_MODES, ["direct", "capability", "topic", "upstream"]);

    assert.deepEqual(parseExchangeTarget("alpha"), {
      raw: "alpha",
      mode: "direct",
      agentId: "alpha",
      peerId: null,
      isRemote: false,
      capability: null,
      topic: null,
    });

    assert.deepEqual(parseExchangeTarget("beta@team-router"), {
      raw: "beta@team-router",
      mode: "direct",
      agentId: "beta",
      peerId: "team-router",
      isRemote: true,
      capability: null,
      topic: null,
    });

    assert.deepEqual(parseExchangeTarget("cap:code-review"), {
      raw: "cap:code-review",
      mode: "capability",
      capability: "code-review",
      topic: null,
      agentId: null,
      peerId: null,
      isRemote: false,
    });

    assert.deepEqual(parseExchangeTarget("topic:release.prod"), {
      raw: "topic:release.prod",
      mode: "topic",
      topic: "release.prod",
      capability: null,
      agentId: null,
      peerId: null,
      isRemote: false,
    });

    assert.equal(parseAgentAddress("a@b@c"), null);
    assert.equal(parseExchangeTarget("cap:bad space"), null);
    assert.equal(parseExchangeTarget("topic:../escape"), null);
    assert.equal(isValidAgentId("owner"), false);
    assert.equal(isValidAgentId("all"), false);
    assert.equal(isValidRecipientAddress("cap:security"), true);
    assert.equal(isValidRecipientAddress("bad target"), false);
  });

  it("matches topic wildcards and normalizes topic lists", () => {
    assert.equal(matchesTopicPattern("release.*", "release.prod"), true);
    assert.equal(matchesTopicPattern("release.*", "release."), false);
    assert.equal(matchesTopicPattern("*", "anything"), true);
    assert.equal(matchesTopicPattern("alerts", "alerts"), true);
    assert.equal(matchesTopicPattern("alerts", "deploy"), false);
    assert.deepEqual(normalizeTopics("release.*, alerts, release.*, bad topic"), [
      "release.*",
      "alerts",
    ]);
  });

  it("defines canonical error codes and scrubs preview tokens", () => {
    assert.equal(ERROR_CODES.QuotaExhausted.status, 402);
    assert.equal(ERROR_CODES.CrossOriginForbidden.status, 403);
    assert.equal(ERROR_CODES.OriginShieldRejected.status, 403);
    assert.equal(ERROR_CODES.RateLimitExceeded.status, 429);
    assert.equal(ERROR_CODES.BucketQuotaExceeded.status, 507);

    const err = createHttpError(402, "No credits", { code: "QuotaExhausted", fix: "Topup" });
    assert.equal(err.statusCode, 402);
    assert.equal(err.payload.code, "QuotaExhausted");
    assert.equal(err.payload.fix, "Topup");

    const scrubbed = scrubTracePreview("Authorization: Bearer an_adm_secret123456 moyu_agt_x_123");
    assert.equal(scrubbed.includes("an_adm_secret123456"), false);
    assert.equal(scrubbed.includes("moyu_agt_x_123"), false);
  });

  it("constructs v4 Trigger/Thread/SuperAgent/Watchdog schemas and shapes IM <=100 unit egress", () => {
    assert.equal(INLINE_PREVIEW_MAX_CHARS, 50);
    assert.deepEqual([...DEFAULT_ROUTER_DISABLED_TOOLS], ["bash", "write_file", "edit_file"]);
    assert.equal(CANONICAL_TOOL_SLOTS.length, 6);
    assert.ok(AVATAR_ARCHETYPES.includes(defaultArchetypeForAgent("coder")));

    const preview = buildInlinePreview("A".repeat(120));
    assert.equal(preview.length, 50);
    assert.ok(preview.endsWith("…"));

    const trig = createTrigger({
      thread_id: "pr:repo#114",
      source_channel: "github_pr",
      sender: "reviewer",
      target_address: "coder",
      text: "Please inspect the concurrency race inside worker pool dispatch lock",
      speculative_hint: true,
    });
    assert.match(trig.trigger_id, /^tr_/);
    assert.equal(trig.thread_id, "pr:repo#114");
    assert.equal(trig.inline_preview.length, 50);
    assert.equal(trig.speculative_hint, true);

    const thread = createThread({
      thread_id: "pr:repo#114",
      kind: "github_pr",
      target_agent_id: "coder",
      subscriber_worker_ids: ["wk_1", "wk_1", "wk_2"],
    });
    assert.deepEqual(thread.subscriber_worker_ids, ["wk_1", "wk_2"]);

    const rs = createRouterSessionState({ agent_id: "coder" });
    assert.equal(rs.batch_window_ms, 200);
    assert.equal(rs.max_batch_size, 8);
    assert.deepEqual(rs.disabled_tools, ["bash", "write_file", "edit_file"]);

    const wk = createWorkerSessionRecord({
      agent_id: "coder",
      thread_id: "pr:repo#114",
      sandbox_driver: "layerfs",
      speculative: true,
    });
    assert.match(wk.worker_id, /^ses_/);
    assert.equal(wk.wid, wk.worker_id);
    assert.equal(wk.session_id, wk.worker_id);
    assert.equal(wk.continuable, true);
    assert.equal(wk.role, "speculative");

    const wd = createWatchdogReport({
      agent_id: "coder",
      worker_id: wk.worker_id,
      health_state: "looping",
      diagnosis: "Repeated ECONNREFUSED 3x",
    });
    assert.match(wd.report_id, /^wd_/);
    assert.equal(wd.health_state, "looping");

    // English IM > 100 words gets capped <= 100 units with CAS pointer
    const longEn = Array.from({ length: 140 }, (_, i) => `word${i}`).join(" ");
    const imEn = shapeChannelEgress(longEn, "im", undefined, { casRef: "cas://abc123" });
    assert.equal(imEn.truncated, true);
    assert.ok(imEn.unit_count <= 100, `expected <=100 units, got ${imEn.unit_count}`);
    assert.match(imEn.text, /cas:\/\/abc123/);

    // Dense CJK IM > 100 characters cannot bypass via zero spaces
    const longCjk = "测试超长中文回复是否被严格限制在一百个单元以内绝不刷屏".repeat(6);
    const imCjk = shapeChannelEgress(longCjk, "im", undefined, { casRef: "cas://cjk999" });
    assert.equal(imCjk.truncated, true);
    assert.ok(countChannelUnits(imCjk.text) <= 100, `expected <=100 CJK units, got ${countChannelUnits(imCjk.text)}`);
    assert.match(imCjk.text, /cas:\/\/cjk999/);

    // github_pr & cli keep full structured output
    const prOut = shapeChannelEgress(longEn, "github_pr");
    assert.equal(prOut.truncated, false);
    assert.equal(prOut.text, longEn);
  });
});
