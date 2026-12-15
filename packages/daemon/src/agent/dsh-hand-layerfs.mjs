import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { createHttpError, ensurePrivateDir, readJsonIfExists, writeJsonAtomic } from "../router/router-store.mjs";
import { scrubBrainCredentialsEnv } from "./dsh-oauth-bridge.mjs";
import { findBinary } from "./sandbox-driver.mjs";

function execFileAsync(bin, args, { cwd, env, timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      { cwd, env, timeout: timeoutMs, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const wrapped = new Error(`${path.basename(bin)} ${args.join(" ")} failed: ${(stderr || stdout || err.message || "").trim()}`);
          wrapped.code = typeof err.code === "number" ? err.code : 1;
          wrapped.stdout = stdout || "";
          wrapped.stderr = stderr || "";
          reject(wrapped);
          return;
        }
        resolve({ stdout: stdout || "", stderr: stderr || "" });
      },
    );
  });
}

function sha256Text(bufOrStr) {
  return createHash("sha256").update(bufOrStr).digest("hex");
}

function resolveSafeInside(rootDir, relPath) {
  const cleanRel = String(relPath || "").replace(/^\/+/, "");
  if (!cleanRel || cleanRel.includes("\0")) {
    throw createHttpError(400, `Invalid workspace path "${relPath}".`, { code: "HandError" });
  }
  const resolvedRoot = path.resolve(rootDir);
  const full = path.resolve(resolvedRoot, cleanRel);
  if (full !== resolvedRoot && !full.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw createHttpError(403, `Path escapes hand root: "${relPath}".`, { code: "HandError" });
  }
  return { relPath: path.relative(resolvedRoot, full), fullPath: full };
}

function scanDirectoryFiles(rootDir, baseDir = rootDir, out = new Map()) {
  if (!rootDir || !existsSync(rootDir)) return out;
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".inbox") continue;
    const full = path.join(rootDir, entry.name);
    const rel = path.relative(baseDir, full);
    if (entry.isDirectory()) {
      scanDirectoryFiles(full, baseDir, out);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      try {
        const st = statSync(full);
        if (!st.isFile()) continue;
        const buf = readFileSync(full);
        out.set(rel, {
          sha256: sha256Text(buf),
          size: buf.length,
          isSymlink: entry.isSymbolicLink(),
        });
      } catch {
        // skip unreadable entries
      }
    }
  }
  return out;
}

async function mirrorSymlinkTree(srcDir, dstDir) {
  await ensurePrivateDir(dstDir);
  if (!srcDir || !existsSync(srcDir)) return;
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".inbox") continue;
    const srcFull = path.join(srcDir, entry.name);
    const dstFull = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      await mirrorSymlinkTree(srcFull, dstFull);
    } else if (entry.isFile()) {
      try {
        lstatSync(dstFull);
        await unlink(dstFull);
      } catch {}
      await symlink(srcFull, dstFull);
    }
  }
}

function buildUnifiedDiff(relPath, oldText, newText) {
  if (oldText === newText) return "";
  const oldLines = oldText === null ? [] : String(oldText).split(/\r?\n/);
  const newLines = newText === null ? [] : String(newText).split(/\r?\n/);
  const header = [
    `--- a/${relPath}`,
    `+++ b/${relPath}`,
    `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
  ];
  for (const line of oldLines) header.push(`-${line}`);
  for (const line of newLines) header.push(`+${line}`);
  return `${header.join("\n")}\n`;
}

function isGitRepository(dirPath, env = process.env) {
  if (!dirPath || !existsSync(dirPath)) return false;
  if (existsSync(path.join(dirPath, ".git"))) return true;
  const gitBin = findBinary("git", [], env);
  return Boolean(gitBin && existsSync(path.join(dirPath, ".git")));
}

export class DshHandLayerFsManager {
  constructor({ store, layerfsBackend = null, env = process.env, broadcast = null } = {}) {
    this.store = store;
    this.env = env;
    this.layerfsBackend = layerfsBackend;
    this.broadcast = typeof broadcast === "function" ? broadcast : () => {};
    this.handsRoot = path.join(store.agentnetHome, "hands");
    this.handsPath = path.join(store.routerDir, "hands.json");
    this.hands = new Map();
  }

  async init() {
    await ensurePrivateDir(this.handsRoot);
    const saved = await readJsonIfExists(this.handsPath);
    this.hands.clear();
    if (saved && Array.isArray(saved.hands)) {
      for (const h of saved.hands) {
        if (h?.wid) this.hands.set(h.wid, h);
      }
    }
  }

  async _persist() {
    const compact = Array.from(this.hands.values()).slice(-300);
    await writeJsonAtomic(this.handsPath, { v: 1, hands: compact }, { mode: 0o600 });
  }

  hasLayerFsBackend() {
    return Boolean(this.layerfsBackend || this.env?.AGENTNET_LAYERFS_ENDPOINT);
  }

  resolveDriver(preferredDriver = null, baseDir = null) {
    const pref = preferredDriver ? String(preferredDriver).trim().toLowerCase() : "";
    if (pref === "layerfs" && this.hasLayerFsBackend()) return "layerfs";
    if (pref === "git-worktree" && isGitRepository(baseDir, this.env)) return "git-worktree";
    if (pref === "sandbox-dir" || pref === "dir") return "sandbox-dir";
    if (this.hasLayerFsBackend()) return "layerfs";
    if (baseDir && isGitRepository(baseDir, this.env)) return "git-worktree";
    return "sandbox-dir";
  }

  getHand(wid) {
    const h = this.hands.get(String(wid || "").trim());
    return h ? structuredClone(h) : null;
  }

  async createHand({
    wid,
    agentId = "",
    baseDir = null,
    preferredDriver = null,
    branch = null,
  } = {}) {
    const cleanWid = String(wid || "").trim();
    if (!cleanWid) throw createHttpError(400, "Missing wid for Hand creation.", { code: "HandError" });
    const resolvedBase = baseDir ? path.resolve(baseDir) : null;
    const driver = this.resolveDriver(preferredDriver, resolvedBase);
    const handRoot = path.join(this.handsRoot, cleanWid);
    await ensurePrivateDir(handRoot);

    const now = new Date().toISOString();
    const assignedBranch = branch || `agentnet/${cleanWid}`;
    let workspacePath = path.join(handRoot, "view");
    let baseline = {};
    let headCommit = null;

    if (driver === "layerfs" && this.layerfsBackend) {
      const forked = await this.layerfsBackend.fork({
        wid: cleanWid,
        baseDir: resolvedBase,
        branch: assignedBranch,
        containerMount: `/workspaces/${cleanWid}`,
      });
      workspacePath = forked?.mountPath || `/workspaces/${cleanWid}`;
      headCommit = forked?.commitId || null;
    } else if (driver === "git-worktree" && resolvedBase) {
      const gitBin = findBinary("git", [], this.env);
      if (!gitBin) {
        throw createHttpError(409, "git binary not found for git-worktree Hand.", { code: "HandError" });
      }
      workspacePath = path.join(handRoot, "worktree");
      if (existsSync(workspacePath)) {
        await execFileAsync(gitBin, ["-C", resolvedBase, "worktree", "remove", "--force", workspacePath], { env: this.env }).catch(() => {});
        await rm(workspacePath, { recursive: true, force: true }).catch(() => {});
      }
      await execFileAsync(gitBin, ["-C", resolvedBase, "worktree", "add", "-B", assignedBranch, workspacePath, "HEAD"], { env: this.env });
      const headRes = await execFileAsync(gitBin, ["-C", workspacePath, "rev-parse", "HEAD"], { env: this.env });
      headCommit = headRes.stdout.trim() || null;
    } else {
      // Zero-cpSync symlink-CoW sandbox-dir hand
      await ensurePrivateDir(workspacePath);
      if (resolvedBase && existsSync(resolvedBase)) {
        await mirrorSymlinkTree(resolvedBase, workspacePath);
        const scanned = scanDirectoryFiles(resolvedBase);
        for (const [rel, meta] of scanned.entries()) {
          baseline[rel] = { sha256: meta.sha256, size: meta.size };
        }
      }
    }

    const record = {
      wid: cleanWid,
      agent_id: agentId,
      driver,
      base_dir: resolvedBase,
      hand_root: handRoot,
      workspace_path: workspacePath,
      branch: assignedBranch,
      head_commit: headCommit,
      baseline,
      touched: [],
      tombstones: [],
      status: "mounted",
      credential_scrubbed: true,
      created_at: now,
      updated_at: now,
    };
    this.hands.set(cleanWid, record);
    await this._persist();
    return structuredClone(record);
  }

  async ensureHand(opts = {}) {
    const existing = this.hands.get(String(opts.wid || "").trim());
    if (existing && existing.status === "mounted") return structuredClone(existing);
    return this.createHand(opts);
  }

  async writeFileInHand(wid, relPath, content) {
    const hand = this.hands.get(String(wid || "").trim());
    if (!hand) throw createHttpError(404, `Hand "${wid}" not found.`, { code: "WorkerNotFound" });
    if (hand.driver === "layerfs" && this.layerfsBackend?.writeFile) {
      await this.layerfsBackend.writeFile(hand.wid, relPath, String(content));
      hand.updated_at = new Date().toISOString();
      await this._persist();
      return { ok: true, path: relPath };
    }
    const { relPath: cleanRel, fullPath } = resolveSafeInside(hand.workspace_path, relPath);
    await mkdir(path.dirname(fullPath), { recursive: true });
    // Unlink symlink first so we NEVER mutate base_dir through a symlink!
    try {
      const lst = lstatSync(fullPath);
      if (lst.isSymbolicLink()) await unlink(fullPath);
    } catch {}
    await writeFile(fullPath, String(content), "utf8");
    if (!hand.touched.includes(cleanRel)) hand.touched.push(cleanRel);
    hand.tombstones = (hand.tombstones || []).filter((p) => p !== cleanRel);
    hand.updated_at = new Date().toISOString();
    await this._persist();
    return { ok: true, path: cleanRel };
  }

  async deleteFileInHand(wid, relPath) {
    const hand = this.hands.get(String(wid || "").trim());
    if (!hand) throw createHttpError(404, `Hand "${wid}" not found.`, { code: "WorkerNotFound" });
    if (hand.driver === "layerfs" && this.layerfsBackend?.deleteFile) {
      await this.layerfsBackend.deleteFile(hand.wid, relPath);
      hand.updated_at = new Date().toISOString();
      await this._persist();
      return { ok: true, path: relPath };
    }
    const { relPath: cleanRel, fullPath } = resolveSafeInside(hand.workspace_path, relPath);
    await rm(fullPath, { force: true }).catch(() => {});
    if (!hand.tombstones.includes(cleanRel)) hand.tombstones.push(cleanRel);
    hand.touched = (hand.touched || []).filter((p) => p !== cleanRel);
    hand.updated_at = new Date().toISOString();
    await this._persist();
    return { ok: true, path: cleanRel };
  }

  async listChanges(wid, { diffPath = null } = {}) {
    const hand = this.hands.get(String(wid || "").trim());
    if (!hand) throw createHttpError(404, `Hand "${wid}" not found.`, { code: "WorkerNotFound" });

    let changes = [];
    let diffText = null;

    if (hand.driver === "layerfs" && this.layerfsBackend) {
      changes = await this.layerfsBackend.listChanges(hand.wid);
      if (diffPath) {
        diffText = await this.layerfsBackend.diff(hand.wid, diffPath);
      }
    } else if (hand.driver === "git-worktree" && hand.workspace_path && existsSync(hand.workspace_path)) {
      const gitBin = findBinary("git", [], this.env);
      const stRes = await execFileAsync(gitBin, ["-C", hand.workspace_path, "status", "--porcelain"], { env: this.env });
      for (const line of stRes.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const code = line.slice(0, 2);
        const rel = line.slice(3).trim();
        const status = code.includes("D") ? "deleted" : code.includes("?") || code.includes("A") ? "added" : "modified";
        changes.push({ path: rel, status });
      }
      if (diffPath) {
        const cleanRel = resolveSafeInside(hand.workspace_path, diffPath).relPath;
        const dRes = await execFileAsync(gitBin, ["-C", hand.workspace_path, "diff", "HEAD", "--", cleanRel], { env: this.env }).catch(() => ({ stdout: "" }));
        if (dRes.stdout.trim()) {
          diffText = dRes.stdout;
        } else {
          const full = path.join(hand.workspace_path, cleanRel);
          if (existsSync(full)) {
            diffText = buildUnifiedDiff(cleanRel, null, await readFile(full, "utf8"));
          } else {
            diffText = "";
          }
        }
      }
    } else if (existsSync(hand.workspace_path)) {
      const current = scanDirectoryFiles(hand.workspace_path);
      const baseMap = hand.baseline || {};
      const seen = new Set();
      for (const [rel, meta] of current.entries()) {
        seen.add(rel);
        const baseEntry = baseMap[rel];
        if (!baseEntry) {
          changes.push({ path: rel, status: "added" });
        } else if (!meta.isSymlink && baseEntry.sha256 !== meta.sha256) {
          changes.push({ path: rel, status: "modified" });
        }
      }
      for (const rel of Object.keys(baseMap)) {
        if (!seen.has(rel) || (hand.tombstones || []).includes(rel)) {
          if (!changes.some((c) => c.path === rel)) {
            changes.push({ path: rel, status: "deleted" });
          }
        }
      }
      if (diffPath) {
        const { relPath: cleanRel, fullPath } = resolveSafeInside(hand.workspace_path, diffPath);
        const baseFull = hand.base_dir ? path.join(hand.base_dir, cleanRel) : null;
        const oldText = baseFull && existsSync(baseFull) ? await readFile(baseFull, "utf8").catch(() => null) : null;
        const newText = existsSync(fullPath) ? await readFile(fullPath, "utf8").catch(() => null) : null;
        diffText = buildUnifiedDiff(cleanRel, oldText, newText);
      }
    }

    const normalizedChanges = changes.map((c) => ({
      path: c.path,
      status: c.status || c.kind || "modified",
      kind: c.kind || c.status || "modified",
    }));
    normalizedChanges.sort((a, b) => a.path.localeCompare(b.path));
    return {
      ok: true,
      wid: hand.wid,
      driver: hand.driver,
      branch: hand.branch,
      workspace_path: hand.workspace_path,
      status: hand.status,
      count: normalizedChanges.length,
      change_count: normalizedChanges.length,
      changes: normalizedChanges,
      ...(diffPath ? { diff_path: diffPath, diff: diffText ?? "" } : {}),
    };
  }

  async forkHand(sourceWid, targetWid, { branch = null, agentId = "" } = {}) {
    const src = this.hands.get(String(sourceWid || "").trim());
    if (!src) throw createHttpError(404, `Source Hand "${sourceWid}" not found.`, { code: "WorkerNotFound" });

    if (src.driver === "layerfs" && this.layerfsBackend) {
      const forked = await this.layerfsBackend.fork({
        wid: targetWid,
        fromWid: src.wid,
        branch: branch || `agentnet/${targetWid}`,
        containerMount: `/workspaces/${targetWid}`,
      });
      const rec = {
        wid: targetWid,
        agent_id: agentId || src.agent_id,
        driver: "layerfs",
        base_dir: src.base_dir,
        hand_root: path.join(this.handsRoot, targetWid),
        workspace_path: forked?.mountPath || `/workspaces/${targetWid}`,
        branch: branch || `agentnet/${targetWid}`,
        head_commit: forked?.commitId || src.head_commit,
        baseline: { ...(src.baseline || {}) },
        touched: [...(src.touched || [])],
        tombstones: [...(src.tombstones || [])],
        forked_from: src.wid,
        status: "mounted",
        credential_scrubbed: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      this.hands.set(targetWid, rec);
      await this._persist();
      return structuredClone(rec);
    }

    const created = await this.createHand({
      wid: targetWid,
      agentId: agentId || src.agent_id,
      baseDir: src.base_dir,
      preferredDriver: src.driver,
      branch: branch || `agentnet/${targetWid}`,
    });

    // Replay sparse uncommitted changes from source hand without cpSync
    const srcChanges = await this.listChanges(src.wid);
    for (const ch of srcChanges.changes) {
      if (ch.status === "deleted") {
        await this.deleteFileInHand(targetWid, ch.path);
      } else {
        const srcFile = path.join(src.workspace_path, ch.path);
        if (existsSync(srcFile)) {
          const content = await readFile(srcFile, "utf8");
          await this.writeFileInHand(targetWid, ch.path, content);
        }
      }
    }
    const targetRec = this.hands.get(targetWid);
    if (targetRec) {
      targetRec.forked_from = src.wid;
      await this._persist();
    }
    return this.getHand(targetWid) || created;
  }

  async publishHand(wid, { message = "" } = {}) {
    const hand = this.hands.get(String(wid || "").trim());
    if (!hand) throw createHttpError(404, `Hand "${wid}" not found.`, { code: "WorkerNotFound" });

    const before = await this.listChanges(hand.wid);
    const now = new Date().toISOString();
    let commitId = null;

    if (hand.driver === "layerfs" && this.layerfsBackend) {
      const pub = await this.layerfsBackend.publish(hand.wid, { message: message || `publish:${hand.wid}` });
      commitId = pub?.commitId || `lfs_${Date.now().toString(36)}`;
    } else if (hand.driver === "git-worktree" && hand.workspace_path && existsSync(hand.workspace_path)) {
      const gitBin = findBinary("git", [], this.env);
      await execFileAsync(gitBin, ["-C", hand.workspace_path, "add", "-A"], { env: this.env });
      const st = await execFileAsync(gitBin, ["-C", hand.workspace_path, "status", "--porcelain"], { env: this.env });
      if (st.stdout.trim()) {
        await execFileAsync(
          gitBin,
          [
            "-C",
            hand.workspace_path,
            "-c",
            "user.name=AgentNet Hand",
            "-c",
            "user.email=hand@agents.example.com",
            "commit",
            "-m",
            message || `publish:${hand.wid}`,
          ],
          { env: this.env },
        );
      }
      const headRes = await execFileAsync(gitBin, ["-C", hand.workspace_path, "rev-parse", "HEAD"], { env: this.env });
      commitId = headRes.stdout.trim();
    } else {
      // sandbox-dir publish: apply touched files and tombstones onto base_dir if present
      if (hand.base_dir && existsSync(hand.base_dir)) {
        for (const ch of before.changes) {
          const { fullPath: destPath } = resolveSafeInside(hand.base_dir, ch.path);
          if (ch.status === "deleted") {
            await rm(destPath, { force: true }).catch(() => {});
          } else {
            const srcPath = path.join(hand.workspace_path, ch.path);
            await mkdir(path.dirname(destPath), { recursive: true });
            const content = await readFile(srcPath);
            await writeFile(destPath, content);
          }
        }
      }
      commitId = `pub_${Date.now().toString(36)}`;
    }

    hand.head_commit = commitId;
    hand.status = "published";
    hand.updated_at = now;
    await this._persist();

    this.broadcast({
      type: "hand.published",
      wid: hand.wid,
      driver: hand.driver,
      commit_id: commitId,
      published_files: before.changes.length,
      timestamp: now,
    });

    return {
      ok: true,
      wid: hand.wid,
      driver: hand.driver,
      published: true,
      commit_id: commitId,
      published_files: before.changes,
      change_count: before.changes.length,
    };
  }

  async discardHand(wid) {
    const hand = this.hands.get(String(wid || "").trim());
    if (!hand) throw createHttpError(404, `Hand "${wid}" not found.`, { code: "WorkerNotFound" });
    const t0 = performance.now();

    if (hand.driver === "layerfs" && this.layerfsBackend) {
      await this.layerfsBackend.discard(hand.wid);
    } else if (hand.driver === "git-worktree" && hand.base_dir && hand.workspace_path) {
      const gitBin = findBinary("git", [], this.env);
      if (gitBin) {
        await execFileAsync(gitBin, ["-C", hand.base_dir, "worktree", "remove", "--force", hand.workspace_path], { env: this.env }).catch(() => {});
        await execFileAsync(gitBin, ["-C", hand.base_dir, "branch", "-D", hand.branch], { env: this.env }).catch(() => {});
        await execFileAsync(gitBin, ["-C", hand.base_dir, "worktree", "prune"], { env: this.env }).catch(() => {});
      }
    }

    await rm(hand.hand_root, { recursive: true, force: true }).catch(() => {});
    const discardMs = Number((performance.now() - t0).toFixed(2));
    hand.status = "discarded";
    hand.touched = [];
    hand.tombstones = [];
    hand.updated_at = new Date().toISOString();
    await this._persist();

    this.broadcast({
      type: "hand.discarded",
      wid: hand.wid,
      driver: hand.driver,
      discard_ms: discardMs,
      timestamp: hand.updated_at,
    });

    return {
      ok: true,
      wid: hand.wid,
      driver: hand.driver,
      discarded: true,
      discard_ms: discardMs,
    };
  }

  async execInHand(wid, command, args = [], { timeoutMs = 15_000 } = {}) {
    const hand = this.hands.get(String(wid || "").trim());
    if (!hand) throw createHttpError(404, `Hand "${wid}" not found.`, { code: "WorkerNotFound" });
    const cleanEnv = {
      ...scrubBrainCredentialsEnv(this.env),
      AGENTNET_HAND_WID: hand.wid,
      AGENTNET_HAND_DRIVER: hand.driver,
    };
    if (hand.driver === "layerfs" && this.layerfsBackend?.exec) {
      return this.layerfsBackend.exec(hand.wid, command, args, { env: cleanEnv, timeoutMs });
    }
    const cwd = existsSync(hand.workspace_path) ? hand.workspace_path : hand.hand_root;
    if (!args || args.length === 0) {
      return new Promise((resolve) => {
        execFile(
          "/bin/sh",
          ["-c", String(command)],
          { cwd, env: cleanEnv, timeout: timeoutMs, encoding: "utf8", maxBuffer: 2 * 1024 * 1024 },
          (err, stdout, stderr) => {
            resolve({
              ok: !err,
              exitCode: err ? (typeof err.code === "number" ? err.code : 1) : 0,
              stdout: stdout || "",
              stderr: stderr || (err && !stdout && !stderr ? err.message : ""),
              credential_scrubbed: true,
            });
          },
        );
      });
    }
    return new Promise((resolve) => {
      execFile(
        String(command),
        args.map((a) => String(a)),
        { cwd, env: cleanEnv, timeout: timeoutMs, encoding: "utf8", maxBuffer: 2 * 1024 * 1024 },
        (err, stdout, stderr) => {
          resolve({
            ok: !err,
            exitCode: err ? (typeof err.code === "number" ? err.code : 1) : 0,
            stdout: stdout || "",
            stderr: stderr || (err && !stdout && !stderr ? err.message : ""),
            credential_scrubbed: true,
          });
        },
      );
    });
  }
}
