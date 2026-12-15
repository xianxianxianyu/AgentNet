import path from "node:path";
import { TRIGGER_CHANNELS, buildInlinePreview } from "../../../protocol/src/index.mjs";
import { readJsonIfExists, writeJsonAtomic } from "./router-store.mjs";

const DEFAULT_FILTER_RULES = Object.freeze({
  enabled: true,
  drop_self_echo: true,
  drop_quiet_ci_pass: true,
  mute_patterns: ["^ok$", "^ping$", "^ack$", "^heartbeat$", "\\[bot-ignore\\]"],
  ignore_senders: ["noise-bot", "echo-bot"],
  defect_clue_patterns: [
    "flake",
    "flaky",
    "regression",
    "crash",
    "panic",
    "deadlock",
    "exception",
    "500",
    "segfault",
    "race condition",
    "死锁",
    "回归",
    "报错",
    "崩溃",
  ],
});

export class FastFilter {
  constructor({ store, broadcast = null } = {}) {
    this.store = store;
    this.broadcast = typeof broadcast === "function" ? broadcast : () => {};
    this.rulesPath = path.join(store.routerDir, "filter-rules.json");
    this.rules = {
      ...DEFAULT_FILTER_RULES,
      mute_patterns: [...DEFAULT_FILTER_RULES.mute_patterns],
      ignore_senders: [...DEFAULT_FILTER_RULES.ignore_senders],
      defect_clue_patterns: [...DEFAULT_FILTER_RULES.defect_clue_patterns],
    };
    this.stats = {
      evaluated: 0,
      passed: 0,
      dropped: 0,
      speculative_tagged: 0,
      last_dropped_at: null,
    };
  }

  async init() {
    const saved = await readJsonIfExists(this.rulesPath);
    if (saved && typeof saved === "object") {
      this._applyRules(saved);
    } else {
      await writeJsonAtomic(this.rulesPath, this.rules, { mode: 0o600 });
    }
  }

  _applyRules(patch = {}) {
    if (typeof patch.enabled === "boolean") this.rules.enabled = patch.enabled;
    if (typeof patch.drop_self_echo === "boolean") this.rules.drop_self_echo = patch.drop_self_echo;
    if (typeof patch.drop_quiet_ci_pass === "boolean") {
      this.rules.drop_quiet_ci_pass = patch.drop_quiet_ci_pass;
    }
    if (Array.isArray(patch.mute_patterns)) {
      this.rules.mute_patterns = patch.mute_patterns.map((s) => String(s).trim()).filter(Boolean);
    }
    if (Array.isArray(patch.ignore_senders)) {
      this.rules.ignore_senders = patch.ignore_senders.map((s) => String(s).trim()).filter(Boolean);
    }
    if (Array.isArray(patch.defect_clue_patterns)) {
      this.rules.defect_clue_patterns = patch.defect_clue_patterns
        .map((s) => String(s).trim())
        .filter(Boolean);
    }
  }

  getRules() {
    return {
      ...this.rules,
      mute_patterns: [...this.rules.mute_patterns],
      ignore_senders: [...this.rules.ignore_senders],
      defect_clue_patterns: [...this.rules.defect_clue_patterns],
    };
  }

  getStats() {
    return { ...this.stats };
  }

  async updateRules(patch = {}) {
    this._applyRules(patch);
    await writeJsonAtomic(this.rulesPath, this.rules, { mode: 0o600 });
    return this.getRules();
  }

  evaluate(input = {}) {
    this.stats.evaluated += 1;
    const text = String(input.text ?? "").trim();
    const sender = String(input.from || input.sender || "").trim();
    const target = String(input.to || input.target_address || "").trim();
    const rawChannel = String(input.source_channel || input.channel || "cli").trim().toLowerCase();
    const channel = TRIGGER_CHANNELS.includes(rawChannel) ? rawChannel : "cli";

    if (!this.rules.enabled || input.bypass_filter === true) {
      this.stats.passed += 1;
      return {
        pass: true,
        reason: "filter_disabled",
        matched_rule: null,
        speculative_hint: Boolean(input.speculative_hint),
      };
    }

    if (this.rules.drop_self_echo && sender && target && sender === target && input.allow_self !== true) {
      this.stats.dropped += 1;
      this.stats.last_dropped_at = new Date().toISOString();
      this.broadcast({
        type: "router.fast_filter.dropped",
        reason: "self_echo",
        sender,
        target,
        preview: buildInlinePreview(text, 40),
        timestamp: this.stats.last_dropped_at,
      });
      return { pass: false, reason: "self_echo", matched_rule: "drop_self_echo", speculative_hint: false };
    }

    if (sender && this.rules.ignore_senders.includes(sender)) {
      this.stats.dropped += 1;
      this.stats.last_dropped_at = new Date().toISOString();
      this.broadcast({
        type: "router.fast_filter.dropped",
        reason: "ignored_sender",
        sender,
        target,
        preview: buildInlinePreview(text, 40),
        timestamp: this.stats.last_dropped_at,
      });
      return { pass: false, reason: "ignored_sender", matched_rule: sender, speculative_hint: false };
    }

    if (
      this.rules.drop_quiet_ci_pass &&
      channel === "ci" &&
      /\b(passed|success|green|all checks pass)\b/i.test(text) &&
      !/\b(fail|error|flaky|regression|timeout|panic)\b/i.test(text)
    ) {
      this.stats.dropped += 1;
      this.stats.last_dropped_at = new Date().toISOString();
      return {
        pass: false,
        reason: "quiet_ci_pass",
        matched_rule: "drop_quiet_ci_pass",
        speculative_hint: false,
      };
    }

    for (const pat of this.rules.mute_patterns) {
      let matched = false;
      try {
        matched = new RegExp(pat, "i").test(text);
      } catch {
        matched = text.toLowerCase() === pat.toLowerCase();
      }
      if (matched) {
        this.stats.dropped += 1;
        this.stats.last_dropped_at = new Date().toISOString();
        this.broadcast({
          type: "router.fast_filter.dropped",
          reason: "mute_pattern",
          matched_rule: pat,
          sender,
          preview: buildInlinePreview(text, 40),
          timestamp: this.stats.last_dropped_at,
        });
        return { pass: false, reason: "mute_pattern", matched_rule: pat, speculative_hint: false };
      }
    }

    let speculativeHint = Boolean(input.speculative_hint);
    if (!speculativeHint && (channel === "im" || channel === "ci" || channel === "github_pr" || input.group_channel)) {
      for (const clue of this.rules.defect_clue_patterns) {
        if (text.toLowerCase().includes(clue.toLowerCase())) {
          speculativeHint = true;
          break;
        }
      }
    }
    if (speculativeHint) {
      this.stats.speculative_tagged += 1;
    }
    this.stats.passed += 1;
    return {
      pass: true,
      reason: "passed",
      matched_rule: null,
      speculative_hint: speculativeHint,
    };
  }
}
