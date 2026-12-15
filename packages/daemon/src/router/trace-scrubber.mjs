import { realpathSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const MIN_NEEDLE_LINE_LEN = 18;
const MIN_CHUNK_LEN = 36;

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function readOptionalDoc(filePath, maxChars = 64_000) {
  try {
    const content = await readFile(filePath, "utf8");
    return content.length > maxChars ? content.slice(0, maxChars) : content;
  } catch {
    return "";
  }
}

async function findSkillMarkdownFiles(dirPath, maxDepth = 6) {
  const results = [];
  async function walk(currentDir, depth) {
    if (depth > maxDepth) return;
    let entries = [];
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.isFile() && entry.name === "SKILL.md") {
        results.push(fullPath);
      }
    }
  }
  await walk(dirPath, 0);
  results.sort();
  return results;
}

function stripMarkdownDecorators(line) {
  return String(line)
    .replace(/^#+\s*/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/^\d+\.\s+/, "")
    .replace(/^>\s*/, "")
    .replace(/[*_`]/g, "")
    .trim();
}

export function extractProtectedNeedles(docTexts = []) {
  const literalSet = new Set();
  const chunkPhraseMap = new Map();

  const addLiteral = (candidate) => {
    const s = String(candidate || "").trim();
    if (s.length < MIN_NEEDLE_LINE_LEN) return;
    if (/^[-=_*`~#\s|]+$/.test(s)) return;
    if (/^<!--[\s\S]*-->$/.test(s)) return;
    literalSet.add(s);
  };

  const addChunk = (phrase) => {
    const normalized = String(phrase || "")
      .replace(/[*_`]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (normalized.length < MIN_CHUNK_LEN) return;
    const words = normalized.split(" ").filter(Boolean);
    if (words.length < 4) return;
    const key = words.join(" ");
    if (!chunkPhraseMap.has(key)) {
      chunkPhraseMap.set(key, words);
    }
  };

  for (const rawDoc of docTexts) {
    const text = String(rawDoc || "");
    if (!text.trim()) continue;

    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (/^```/.test(trimmed)) continue;
      addLiteral(trimmed);

      const stripped = stripMarkdownDecorators(trimmed);
      if (stripped && stripped !== trimmed) {
        addLiteral(stripped);
      }

      const colonIdx = trimmed.indexOf(":");
      if (colonIdx !== -1 && colonIdx < trimmed.length - 1) {
        const afterColon = stripMarkdownDecorators(trimmed.slice(colonIdx + 1));
        if (afterColon) {
          addLiteral(afterColon);
        }
      }
    }

    const paragraphs = text.split(/\r?\n\s*\r?\n/);
    for (const para of paragraphs) {
      const cleanPara = para
        .split(/\r?\n/)
        .map((l) => stripMarkdownDecorators(l.trim()))
        .filter(Boolean)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      if (cleanPara.length < MIN_CHUNK_LEN) continue;

      addChunk(cleanPara);

      for (const sentence of cleanPara.split(/(?<=[.!?])\s+/)) {
        addChunk(sentence);
      }

      const words = cleanPara.split(" ").filter(Boolean);
      for (const winSize of [8, 6]) {
        if (words.length >= winSize) {
          for (let i = 0; i <= words.length - winSize; i += 3) {
            addChunk(words.slice(i, i + winSize).join(" "));
          }
        }
      }
    }
  }

  const literalNeedles = Array.from(literalSet).sort((a, b) => b.length - a.length);
  const chunkRegexes = Array.from(chunkPhraseMap.values())
    .sort((a, b) => b.join(" ").length - a.join(" ").length)
    .map((words) => new RegExp(words.map(escapeRegExp).join("\\s+"), "g"));

  return { literalNeedles, chunkRegexes };
}

function collectProtectedPaths({ agentnetHome = "", agentDir = "", workspaceDir = "", extraProtectedPaths = [] }) {
  const pathSet = new Set();
  const candidates = [
    workspaceDir,
    agentDir,
    agentnetHome,
    os.homedir(),
    ...(Array.isArray(extraProtectedPaths) ? extraProtectedPaths : []),
  ];

  for (const candidate of candidates) {
    const clean = String(candidate || "").trim().replace(/\/+$/, "");
    if (!clean || clean === "/" || clean.length < 4) continue;
    pathSet.add(clean);
    try {
      const real = realpathSync(clean).replace(/\/+$/, "");
      if (real && real !== "/" && real.length >= 4) {
        pathSet.add(real);
      }
    } catch {
      // path may not exist on disk
    }
  }

  return Array.from(pathSet).sort((a, b) => b.length - a.length);
}

export class TraceScrubber {
  constructor({ store }) {
    this.store = store;
  }

  async loadProtectedNeedles(agentDir) {
    if (!agentDir) {
      return { literalNeedles: [], chunkRegexes: [] };
    }
    const baseDocs = [
      path.join(agentDir, "SOUL.md"),
      path.join(agentDir, "AGENTS.md"),
      path.join(agentDir, "MEMORY.md"),
    ];
    const skillFiles = await findSkillMarkdownFiles(path.join(agentDir, "skills"));
    const allFiles = [...baseDocs, ...skillFiles];
    const contents = await Promise.all(allFiles.map((f) => readOptionalDoc(f)));
    return extractProtectedNeedles(contents);
  }

  async scrub({
    text = "",
    agentId = "",
    agentDir = "",
    workspaceDir = "",
    knownSecrets = [],
    extraProtectedPaths = [],
  } = {}) {
    let out = String(text ?? "");
    const categories = new Set();
    let redactionCount = 0;

    const replaceCounted = (regex, replacement, category) => {
      out = out.replace(regex, (...args) => {
        const matchStr = args[0];
        if (!matchStr) return matchStr;
        redactionCount += 1;
        categories.add(category);
        return typeof replacement === "function" ? replacement(...args) : replacement;
      });
    };

    // 1. Strip CoT / thinking blocks, tool_use / turn.progress trace frames, and internal metadata
    replaceCounted(/<thinking>[\s\S]*?<\/thinking>/gi, "", "trace");
    replaceCounted(/<thought>[\s\S]*?<\/thought>/gi, "", "trace");
    replaceCounted(/<thinking>[\s\S]*$/gi, "", "trace");
    replaceCounted(
      /^[^\n]*(?:"(?:type|stage|event)"\s*:\s*"(?:tool_use|tool_call|tool_result|thinking|turn\.progress)")[^\n]*$/gm,
      "",
      "trace",
    );
    replaceCounted(
      /\{[^{}]*"(?:type|stage|event)"\s*:\s*"(?:tool_use|tool_call|tool_result|thinking|turn\.progress)"[^{}]*\}/g,
      "",
      "trace",
    );
    replaceCounted(/\[(?:tool_use|tool_call|turn\.progress|thinking)[^\]]*\]/gi, "", "trace");
    replaceCounted(/^(?:tool_use|tool_call|turn\.progress)\b[^\n]*$/gim, "", "trace");
    replaceCounted(/\b(?:tool_use|turn\.progress)\b/g, "[REDACTED:TRACE]", "trace");
    replaceCounted(/^\[Incoming AgentNet Message\][\s\S]*?(?:\n\n|$)/m, "", "trace");
    replaceCounted(
      /"?(?:cli_session_id|agent_id|commit_id)"?\s*[:=]\s*"?[^\s"',}\]]+"?/gi,
      "",
      "trace",
    );
    replaceCounted(/\bmock_(?:sess|ephemeral)_[a-f0-9]+\b/gi, "", "trace");

    // 2. Redact credentials / scoped tokens (exact values + token prefix patterns)
    const cleanSecrets = Array.from(
      new Set(
        (Array.isArray(knownSecrets) ? knownSecrets : [])
          .map((s) => String(s || "").trim())
          .filter((s) => s.length >= 8),
      ),
    ).sort((a, b) => b.length - a.length);

    for (const secret of cleanSecrets) {
      replaceCounted(new RegExp(escapeRegExp(secret), "g"), "[REDACTED:CREDENTIAL]", "credential");
    }
    replaceCounted(/\b(?:an|moyu)_(?:agt|pub|adm)_[A-Za-z0-9._-]+\b/g, "[REDACTED:CREDENTIAL]", "credential");

    // 3. Redact protected agent docs (SOUL.md, AGENTS.md, MEMORY.md, skills/**/SKILL.md)
    const { literalNeedles, chunkRegexes } = await this.loadProtectedNeedles(agentDir);
    for (const needle of literalNeedles) {
      replaceCounted(new RegExp(escapeRegExp(needle), "g"), "[REDACTED:PROTECTED_SPEC]", "protected_spec");
    }
    for (const chunkRegex of chunkRegexes) {
      replaceCounted(chunkRegex, "[REDACTED:PROTECTED_SPEC]", "protected_spec");
    }

    // 4. Redact host filesystem paths (exact dirs + common host absolute path prefixes)
    const protectedPaths = collectProtectedPaths({
      agentnetHome: this.store?.agentnetHome || "",
      agentDir,
      workspaceDir,
      extraProtectedPaths,
    });
    for (const dirPath of protectedPaths) {
      replaceCounted(
        new RegExp(`${escapeRegExp(dirPath)}(?:/[^\\s"'\\x60,;)}\\]\\*]*)?`, "g"),
        "[REDACTED:PATH]",
        "path",
      );
    }
    replaceCounted(
      /(?:\/Users|\/Volumes|\/private\/tmp|\/private\/var|\/var\/folders|\/tmp|\/home)\/[^\s"'`,;)}\]]+/g,
      "[REDACTED:PATH]",
      "path",
    );

    if (agentId && out.includes(agentId)) {
      replaceCounted(new RegExp(`\\b${escapeRegExp(agentId)}\\b`, "g"), "[REDACTED:AGENT]", "trace");
    }

    out = out
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

    return {
      output: out,
      scrubbed: redactionCount > 0,
      redaction_count: redactionCount,
      categories: Array.from(categories),
    };
  }
}
