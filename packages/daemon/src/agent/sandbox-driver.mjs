import { execFile, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants as fsConstants, existsSync, statSync } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { ENV_VARS, expandHome } from "../../../protocol/src/index.mjs";

export const SUPPORTED_SANDBOX_DRIVERS = ["dir", "git-worktree", "layerfs"];

function isExecutableFile(filePath) {
  try {
    if (!filePath || !existsSync(filePath)) return false;
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findBinary(name, candidates = [], env = process.env) {
  for (const candidate of candidates) {
    const expanded = expandHome(candidate);
    if (expanded && isExecutableFile(expanded)) {
      return expanded;
    }
  }
  const pathVal = String(env.PATH || "");
  for (const dir of pathVal.split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, name);
    if (isExecutableFile(full)) {
      return full;
    }
  }
  const res = spawnSync("which", [name], { encoding: "utf8", timeout: 1500, env });
  if (res.status === 0) {
    const resolved = String(res.stdout || "").trim().split(/\r?\n/)[0];
    if (resolved && isExecutableFile(resolved)) {
      return resolved;
    }
  }
  return null;
}

function execFileAsync(bin, args, { cwd = undefined, env = process.env, timeout = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      {
        cwd,
        env,
        timeout,
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          const msg = (stderr || stdout || err.message || "").trim();
          const wrapped = new Error(`${path.basename(bin)} ${args.join(" ")} failed: ${msg}`);
          wrapped.cause = err;
          wrapped.exitCode = typeof err.code === "number" ? err.code : 1;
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

async function writeJsonAtomic(filePath, data, mode = 0o600) {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`);
  try {
    await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode });
    try {
      await chmod(tmp, mode);
    } catch {
      // ignore
    }
    await rename(tmp, filePath);
  } catch (err) {
    try {
      await unlink(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

async function readJsonSafe(filePath) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    return null;
  }
}

async function ensureGitExcludeLines(commonGitDir, entries = []) {
  const infoDir = path.join(commonGitDir, "info");
  await mkdir(infoDir, { recursive: true });
  const excludePath = path.join(infoDir, "exclude");
  let existing = "";
  try {
    existing = await readFile(excludePath, "utf8");
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }
  const existingLines = new Set(
    existing
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean),
  );
  const toAppend = [];
  for (const entry of entries) {
    const clean = String(entry || "").trim();
    if (clean && !existingLines.has(clean)) {
      toAppend.push(clean);
      existingLines.add(clean);
    }
  }
  if (toAppend.length > 0) {
    const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
    await writeFile(excludePath, `${existing}${prefix}${toAppend.join("\n")}\n`, "utf8");
  }
}

function parseJsonLinesOrObject(rawText) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        return JSON.parse(lines[i]);
      } catch {
        // continue
      }
    }
    return null;
  }
}

export class SandboxDriver {
  constructor({ agentDir, manifest, env = process.env }) {
    this.agentDir = path.resolve(agentDir);
    this.manifest = manifest || {};
    this.env = env;
  }

  async mount(_ctx) {
    throw new Error("SandboxDriver.mount() must be implemented by subclass");
  }

  async commit(_ctx) {
    throw new Error("SandboxDriver.commit() must be implemented by subclass");
  }

  async unmount(_ctx) {
    throw new Error("SandboxDriver.unmount() must be implemented by subclass");
  }

  async rewind(_ctx) {
    return { rewound: false };
  }

  async status() {
    throw new Error("SandboxDriver.status() must be implemented by subclass");
  }
}

export class DirSandboxDriver extends SandboxDriver {
  constructor({ agentDir, manifest, env = process.env }) {
    super({ agentDir, manifest, env });
    const configuredWorkspace = manifest?.sandbox?.workspace_dir;
    this.workspaceDir = configuredWorkspace
      ? expandHome(configuredWorkspace)
      : path.join(this.agentDir, "workspace");
    this.statePath = path.join(this.agentDir, "sandbox-state.json");
    this.mounted = false;
    this.mountCount = 0;
    this.unmountCount = 0;
    this.headCommit = null;
    this.epoch = null;
  }

  async _persistState(patch = {}) {
    const prev = (await readJsonSafe(this.statePath)) || {};
    const next = {
      driver: "dir",
      mount_path: this.workspaceDir,
      branch: null,
      ...prev,
      ...patch,
      mounted: this.mounted,
      mount_count: this.mountCount,
      unmount_count: this.unmountCount,
      head_commit: this.headCommit,
      epoch: this.epoch,
      updated_at: new Date().toISOString(),
    };
    await writeJsonAtomic(this.statePath, next, 0o600);
    return next;
  }

  async mount({ agentId, epoch = 1 } = {}) {
    const isInternalWorkspace =
      this.workspaceDir === this.agentDir ||
      this.workspaceDir.startsWith(`${this.agentDir}${path.sep}`);
    await mkdir(this.workspaceDir, {
      recursive: true,
      mode: isInternalWorkspace ? 0o700 : 0o755,
    });
    if (isInternalWorkspace) {
      try {
        await chmod(this.workspaceDir, 0o700);
      } catch {
        // ignore
      }
    }

    const prev = (await readJsonSafe(this.statePath)) || {};
    this.mountCount = Number(prev.mount_count || 0) + 1;
    this.unmountCount = Number(prev.unmount_count || 0);
    this.headCommit = prev.head_commit || this.headCommit || null;
    this.mounted = true;
    this.epoch = epoch;

    await this._persistState({
      agent_id: agentId || this.manifest.agent_id || path.basename(this.agentDir),
      last_mount_at: new Date().toISOString(),
    });

    return {
      driver: "dir",
      mounted: true,
      mountPath: this.workspaceDir,
      branch: null,
      headCommit: this.headCommit,
      mountCount: this.mountCount,
    };
  }

  async commit({ message = "", msgId = null } = {}) {
    const commitId = `dir_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
    const committedAt = new Date().toISOString();
    this.headCommit = commitId;
    await this._persistState({
      last_commit_at: committedAt,
      last_commit_msg: message || (msgId ? `turn:${msgId}` : "checkpoint"),
      last_commit_msg_id: msgId || null,
    });
    return {
      commitId,
      driver: "dir",
      committedAt,
      summary: message || (msgId ? `turn:${msgId}` : "checkpoint"),
    };
  }

  async unmount() {
    this.mounted = false;
    this.unmountCount += 1;
    const unmountedAt = new Date().toISOString();
    await this._persistState({
      last_unmount_at: unmountedAt,
    });
    return {
      unmounted: true,
      driver: "dir",
      unmountedAt,
      unmountCount: this.unmountCount,
    };
  }

  async status() {
    const persisted = await readJsonSafe(this.statePath);
    return {
      driver: "dir",
      mounted: this.mounted,
      mountPath: this.workspaceDir,
      branch: null,
      headCommit: this.headCommit || persisted?.head_commit || null,
      mountCount: this.mountCount || persisted?.mount_count || 0,
      unmountCount: this.unmountCount || persisted?.unmount_count || 0,
      lastMountAt: persisted?.last_mount_at || null,
      lastUnmountAt: persisted?.last_unmount_at || null,
    };
  }
}

export class GitWorktreeSandboxDriver extends SandboxDriver {
  constructor({ agentDir, manifest, env = process.env }) {
    super({ agentDir, manifest, env });
    const gwCfg = manifest?.sandbox?.git_worktree || {};
    const rawRepo = manifest?.sandbox?.repo_dir || gwCfg.repo_dir || manifest?.sandbox?.workspace_dir || "";
    this.repoDir = rawRepo ? expandHome(rawRepo) : "";
    this.baseBranch = manifest?.sandbox?.base_branch || gwCfg.base_branch || null;
    const rawWtRoot = manifest?.sandbox?.worktree_root || gwCfg.worktree_root || "";
    this.worktreeRoot = rawWtRoot ? expandHome(rawWtRoot) : path.join(this.agentDir, "worktrees");
    this.autoCommitOnTurnEnd =
      (manifest?.sandbox?.auto_commit_on_turn_end ?? gwCfg.auto_commit_on_turn_end) !== false;
    this.statePath = path.join(this.agentDir, "sandbox-state.json");
    this.mounted = false;
    this.mountPath = null;
    this.branch = null;
    this.mountCount = 0;
    this.unmountCount = 0;
    this.headCommit = null;
    this.epoch = null;
  }

  static detectBinary(env = process.env) {
    return findBinary("git", [], env);
  }

  async _persistState(patch = {}) {
    const prev = (await readJsonSafe(this.statePath)) || {};
    const next = {
      driver: "git-worktree",
      repo_dir: this.repoDir || null,
      mount_path: this.mountPath,
      branch: this.branch,
      ...prev,
      ...patch,
      repo_dir: this.repoDir || null,
      mount_path: this.mountPath,
      branch: this.branch,
      mounted: this.mounted,
      mount_count: this.mountCount,
      unmount_count: this.unmountCount,
      head_commit: this.headCommit,
      epoch: this.epoch,
      updated_at: new Date().toISOString(),
    };
    await writeJsonAtomic(this.statePath, next, 0o600);
    return next;
  }

  async _execGit(args, { cwd = undefined } = {}) {
    const bin = GitWorktreeSandboxDriver.detectBinary(this.env);
    if (!bin) {
      const err = new Error("git binary not found on PATH.");
      err.code = "GitBinaryNotFound";
      err.fix = "Install git and ensure it is available on PATH.";
      throw err;
    }
    return execFileAsync(bin, args, { cwd, env: this.env, timeout: 30_000 });
  }

  async mount({ agentId, epoch = Date.now(), msgId = null } = {}) {
    if (!this.repoDir || !existsSync(this.repoDir)) {
      const err = new Error(`Git repository directory does not exist: "${this.repoDir || "(unset)"}"`);
      err.code = "InvalidGitRepo";
      err.fix = "Pass --repo <git-repo-dir> or configure sandbox.repo_dir in agent.json.";
      throw err;
    }

    try {
      const inside = await this._execGit(["-C", this.repoDir, "rev-parse", "--is-inside-work-tree"]);
      if (inside.stdout.trim() !== "true") {
        throw new Error("not inside a git work tree");
      }
    } catch (cause) {
      if (cause.code === "GitBinaryNotFound") throw cause;
      const err = new Error(`Path "${this.repoDir}" is not a valid git repository.`);
      err.code = "InvalidGitRepo";
      err.fix = "Initialize a git repository (`git init && git commit`) or switch to `--sandbox dir`.";
      err.cause = cause;
      throw err;
    }

    const resolvedAgentId = agentId || this.manifest.agent_id || path.basename(this.agentDir);
    const turnEpoch = epoch || Date.now();
    const branch = `agentnet/${resolvedAgentId}/turn-${turnEpoch}`;
    const mountPath = path.join(this.worktreeRoot, `turn-${turnEpoch}`);
    const baseRef = this.baseBranch || "HEAD";

    await mkdir(this.worktreeRoot, { recursive: true, mode: 0o700 });
    try {
      await chmod(this.worktreeRoot, 0o700);
    } catch {
      // ignore
    }

    if (existsSync(mountPath)) {
      await this._execGit(["-C", this.repoDir, "worktree", "remove", "--force", mountPath]).catch(() => {});
      await rm(mountPath, { recursive: true, force: true }).catch(() => {});
      await this._execGit(["-C", this.repoDir, "worktree", "prune"]).catch(() => {});
    }

    await this._execGit(["-C", this.repoDir, "worktree", "add", "-B", branch, mountPath, baseRef]);

    const commonDirRes = await this._execGit(["-C", mountPath, "rev-parse", "--git-common-dir"]);
    const rawCommonDir = commonDirRes.stdout.trim();
    const commonGitDir = path.isAbsolute(rawCommonDir)
      ? rawCommonDir
      : path.resolve(mountPath, rawCommonDir);

    const excludeEntries = [".inbox/"];
    const agentGuideSrc = path.join(this.agentDir, "AGENTS.md");
    const agentGuideDst = path.join(mountPath, "AGENTS.md");
    let hasTrackedAgentsMd = false;
    try {
      await this._execGit(["-C", mountPath, "ls-files", "--error-unmatch", "AGENTS.md"]);
      hasTrackedAgentsMd = true;
    } catch {
      hasTrackedAgentsMd = false;
    }

    if (!hasTrackedAgentsMd && existsSync(agentGuideSrc) && !existsSync(agentGuideDst)) {
      excludeEntries.push("AGENTS.md");
      await ensureGitExcludeLines(commonGitDir, excludeEntries);
      try {
        await lstat(agentGuideDst);
      } catch {
        try {
          await symlink(agentGuideSrc, agentGuideDst);
        } catch {
          await copyFile(agentGuideSrc, agentGuideDst);
        }
      }
    } else {
      await ensureGitExcludeLines(commonGitDir, excludeEntries);
    }

    const headRes = await this._execGit(["-C", mountPath, "rev-parse", "HEAD"]);
    const headCommit = headRes.stdout.trim() || null;

    const prev = (await readJsonSafe(this.statePath)) || {};
    this.mountCount = Number(prev.mount_count || 0) + 1;
    this.unmountCount = Number(prev.unmount_count || 0);
    this.mounted = true;
    this.mountPath = mountPath;
    this.branch = branch;
    this.headCommit = headCommit;
    this.epoch = turnEpoch;

    await this._persistState({
      agent_id: resolvedAgentId,
      last_mount_msg_id: msgId || null,
      last_mount_at: new Date().toISOString(),
    });

    return {
      mountPath: this.mountPath,
      driver: "git-worktree",
      branch: this.branch,
      mounted: true,
      headCommit: this.headCommit,
      mountCount: this.mountCount,
    };
  }

  async commit({ message = "", msgId = null } = {}) {
    if (!this.mounted || !this.mountPath || !existsSync(this.mountPath)) {
      throw new Error("GitWorktreeSandboxDriver is not mounted.");
    }
    const commitMsg = message || (msgId ? `turn:${msgId}` : "checkpoint");
    await this._execGit(["-C", this.mountPath, "add", "-A"]);
    const statusRes = await this._execGit(["-C", this.mountPath, "status", "--porcelain"]);
    let changed = false;
    if (statusRes.stdout.trim()) {
      await this._execGit([
        "-C",
        this.mountPath,
        "-c",
        "user.name=AgentNet Runner",
        "-c",
        "user.email=runner@agents.example.com",
        "commit",
        "-m",
        commitMsg,
      ]);
      changed = true;
    }

    const headRes = await this._execGit(["-C", this.mountPath, "rev-parse", "HEAD"]);
    const commitId = headRes.stdout.trim();
    const committedAt = new Date().toISOString();
    this.headCommit = commitId;

    await this._persistState({
      last_commit_at: committedAt,
      last_commit_msg: commitMsg,
      last_commit_msg_id: msgId || null,
    });

    return {
      commitId,
      driver: "git-worktree",
      branch: this.branch,
      changed,
      committedAt,
      summary: commitMsg,
    };
  }

  async unmount({ cleanup = true } = {}) {
    if (cleanup && this.mountPath && this.repoDir) {
      await this._execGit(["-C", this.repoDir, "worktree", "remove", "--force", this.mountPath]).catch(() => {});
      await rm(this.mountPath, { recursive: true, force: true }).catch(() => {});
      await this._execGit(["-C", this.repoDir, "worktree", "prune"]).catch(() => {});
    }
    this.mounted = false;
    this.unmountCount += 1;
    const unmountedAt = new Date().toISOString();
    await this._persistState({
      last_unmount_at: unmountedAt,
    });
    return {
      unmounted: true,
      driver: "git-worktree",
      cleaned: Boolean(cleanup),
      branch: this.branch,
      unmountedAt,
      unmountCount: this.unmountCount,
    };
  }

  async rewind({ deleteBranch = true } = {}) {
    const targetBranch = this.branch;
    if (this.mounted || (this.mountPath && existsSync(this.mountPath))) {
      await this.unmount({ cleanup: true });
    }
    if (deleteBranch && targetBranch && this.repoDir) {
      await this._execGit(["-C", this.repoDir, "branch", "-D", targetBranch]).catch(() => {});
    }
    this.headCommit = null;
    if (deleteBranch) {
      this.branch = null;
    }
    await this._persistState({
      last_rewind_at: new Date().toISOString(),
    });
    return {
      rewound: true,
      driver: "git-worktree",
      deletedBranch: deleteBranch ? targetBranch : null,
    };
  }

  async status() {
    const persisted = await readJsonSafe(this.statePath);
    return {
      driver: "git-worktree",
      mounted: this.mounted,
      mountPath: this.mountPath || persisted?.mount_path || null,
      repoDir: this.repoDir || persisted?.repo_dir || null,
      branch: this.branch || persisted?.branch || null,
      headCommit: this.headCommit || persisted?.head_commit || null,
      mountCount: this.mountCount || persisted?.mount_count || 0,
      unmountCount: this.unmountCount || persisted?.unmount_count || 0,
      lastMountAt: persisted?.last_mount_at || null,
      lastUnmountAt: persisted?.last_unmount_at || null,
      binaryDetected: Boolean(GitWorktreeSandboxDriver.detectBinary(this.env)),
    };
  }
}

export class LayerFsSandboxDriver extends SandboxDriver {
  constructor({ agentDir, manifest, env = process.env }) {
    super({ agentDir, manifest, env });
    const cfg = manifest?.sandbox?.layerfs || {};
    this.configuredBin = cfg.bin || null;
    this.project = cfg.project || cfg.store || manifest?.agent_id || path.basename(this.agentDir);
    this.baseBranch = cfg.base_branch || cfg.branch || "main";
    this.turnBranch = null;
    this.workspaceSelector = null;
    this.mountPath = path.join(this.agentDir, "mnt");
    this.statePath = path.join(this.agentDir, "sandbox-state.json");
    this.mounted = false;
    this.mountCount = 0;
    this.unmountCount = 0;
    this.headCommit = null;
    this.epoch = null;
  }

  static detectBinary(configuredBin = null, env = process.env) {
    const candidates = [];
    if (configuredBin) candidates.push(configuredBin);
    if (env[ENV_VARS.LAYERFS_BIN]) candidates.push(env[ENV_VARS.LAYERFS_BIN]);
    if (env.MOYU_LAYERFS_BIN) candidates.push(env.MOYU_LAYERFS_BIN);
    return findBinary("layerfs", candidates, env);
  }

  _requireBinary() {
    const bin = LayerFsSandboxDriver.detectBinary(this.configuredBin, this.env);
    if (!bin) {
      const err = new Error(
        `LayerFsBinaryNotFound: could not locate the \`layerfs\` v2 CLI binary (project="${this.project}").`,
      );
      err.code = "LayerFsBinaryNotFound";
      err.fix =
        "Install layerfs v2 (or set AGENTNET_LAYERFS_BIN=/path/to/layerfs), or switch to --sandbox dir or --sandbox git-worktree.";
      throw err;
    }
    return bin;
  }

  async _execLayerFs(bin, args) {
    const res = await execFileAsync(bin, args, { env: this.env, timeout: 30_000 });
    return {
      stdout: res.stdout,
      stderr: res.stderr,
      json: parseJsonLinesOrObject(res.stdout),
    };
  }

  async _persistState(patch = {}) {
    const prev = (await readJsonSafe(this.statePath)) || {};
    const next = {
      driver: "layerfs",
      project: this.project,
      base_branch: this.baseBranch,
      mount_path: this.mountPath,
      branch: this.turnBranch || this.baseBranch,
      workspace: this.workspaceSelector,
      ...prev,
      ...patch,
      project: this.project,
      base_branch: this.baseBranch,
      mount_path: this.mountPath,
      branch: this.turnBranch || this.baseBranch,
      workspace: this.workspaceSelector,
      mounted: this.mounted,
      mount_count: this.mountCount,
      unmount_count: this.unmountCount,
      head_commit: this.headCommit,
      epoch: this.epoch,
      updated_at: new Date().toISOString(),
    };
    await writeJsonAtomic(this.statePath, next, 0o600);
    return next;
  }

  async mount({ agentId, epoch = Date.now(), msgId = null } = {}) {
    const bin = this._requireBinary();
    const resolvedAgentId = agentId || this.manifest.agent_id || path.basename(this.agentDir);
    const turnEpoch = epoch || Date.now();
    this.turnBranch = `agentnet/${resolvedAgentId}/turn-${turnEpoch}`;

    await this._execLayerFs(bin, [
      "branch",
      "fork",
      this.project,
      this.turnBranch,
      this.baseBranch,
      "--json",
    ]);

    const mountOut = await this._execLayerFs(bin, [
      "workspace",
      "mount",
      this.project,
      this.turnBranch,
      "--json",
    ]);

    const plainLine = String(mountOut.stdout || "")
      .trim()
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.startsWith("/"));
    this.mountPath =
      mountOut.json?.mount_path ||
      mountOut.json?.mountPath ||
      mountOut.json?.path ||
      plainLine ||
      this.mountPath;
    this.workspaceSelector =
      mountOut.json?.workspace_id ||
      mountOut.json?.workspace ||
      mountOut.json?.id ||
      `${this.project}/${this.turnBranch}`;

    const prev = (await readJsonSafe(this.statePath)) || {};
    this.mountCount = Number(prev.mount_count || 0) + 1;
    this.unmountCount = Number(prev.unmount_count || 0);
    this.mounted = true;
    this.epoch = turnEpoch;

    await this._persistState({
      agent_id: resolvedAgentId,
      last_mount_msg_id: msgId || null,
      last_mount_at: new Date().toISOString(),
    });

    return {
      mountPath: this.mountPath,
      driver: "layerfs",
      branch: this.turnBranch,
      workspace: this.workspaceSelector,
      mounted: true,
      headCommit: this.headCommit,
      mountCount: this.mountCount,
    };
  }

  async commit({ message = "", msgId = null } = {}) {
    const bin = this._requireBinary();
    if (!this.workspaceSelector) {
      throw new Error("LayerFsSandboxDriver is not mounted.");
    }
    const commitMsg = message || (msgId ? `turn:${msgId}` : "checkpoint");
    const out = await this._execLayerFs(bin, [
      "workspace",
      "commit",
      this.workspaceSelector,
      "-m",
      commitMsg,
      "--json",
    ]);
    const commitId =
      out.json?.commit_id ||
      out.json?.commitId ||
      out.json?.id ||
      out.json?.sha ||
      `lfs_${Date.now().toString(36)}`;
    const committedAt = new Date().toISOString();
    this.headCommit = commitId;

    await this._persistState({
      last_commit_at: committedAt,
      last_commit_msg: commitMsg,
      last_commit_msg_id: msgId || null,
    });

    return {
      commitId,
      driver: "layerfs",
      branch: this.turnBranch,
      committedAt,
      summary: commitMsg,
    };
  }

  async unmount() {
    if (this.mounted && this.workspaceSelector) {
      const bin = this._requireBinary();
      await this._execLayerFs(bin, ["workspace", "unmount", this.workspaceSelector, "--json"]);
    }
    this.mounted = false;
    this.unmountCount += 1;
    const unmountedAt = new Date().toISOString();
    await this._persistState({
      last_unmount_at: unmountedAt,
    });
    return {
      unmounted: true,
      driver: "layerfs",
      workspace: this.workspaceSelector,
      unmountedAt,
      unmountCount: this.unmountCount,
    };
  }

  async rewind() {
    const bin = this._requireBinary();
    const deletedBranch = this.turnBranch;
    if (this.mounted && this.workspaceSelector) {
      await this._execLayerFs(bin, ["workspace", "unmount", this.workspaceSelector, "--json"]);
    }
    if (this.turnBranch) {
      await this._execLayerFs(bin, ["branch", "delete", this.project, this.turnBranch, "--json"]);
    }
    this.mounted = false;
    this.headCommit = null;
    this.workspaceSelector = null;
    this.turnBranch = null;
    await this._persistState({
      last_rewind_at: new Date().toISOString(),
    });
    return {
      rewound: true,
      driver: "layerfs",
      deletedBranch,
    };
  }

  async status() {
    const persisted = await readJsonSafe(this.statePath);
    const bin = LayerFsSandboxDriver.detectBinary(this.configuredBin, this.env);
    return {
      driver: "layerfs",
      mounted: this.mounted,
      mountPath: this.mountPath || persisted?.mount_path || null,
      project: this.project,
      branch: this.turnBranch || persisted?.branch || this.baseBranch,
      baseBranch: this.baseBranch,
      workspace: this.workspaceSelector || persisted?.workspace || null,
      headCommit: this.headCommit || persisted?.head_commit || null,
      mountCount: this.mountCount || persisted?.mount_count || 0,
      unmountCount: this.unmountCount || persisted?.unmount_count || 0,
      lastMountAt: persisted?.last_mount_at || null,
      lastUnmountAt: persisted?.last_unmount_at || null,
      binaryDetected: Boolean(bin),
      binaryPath: bin,
    };
  }
}

export function createSandboxDriver({ agentDir, manifest, env = process.env }) {
  const kind = String(manifest?.sandbox?.driver || "dir").trim().toLowerCase();
  if (kind === "git-worktree") {
    return new GitWorktreeSandboxDriver({ agentDir, manifest, env });
  }
  if (kind === "layerfs") {
    return new LayerFsSandboxDriver({ agentDir, manifest, env });
  }
  return new DirSandboxDriver({ agentDir, manifest, env });
}
