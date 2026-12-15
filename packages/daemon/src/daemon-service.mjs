import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  DEFAULT_SERVICE_LABEL,
  DEFAULT_SYSTEMD_UNIT,
  ENV_VARS,
  expandHome,
  resolveAgentNetHome,
} from "../../protocol/src/index.mjs";
import { getTailscaleServeStatus } from "./tailscale.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_REPO_ROOT = path.resolve(__dirname, "../../..");

const RUNTIME_STAGE_ITEMS = [
  "package.json",
  "profiles",
  "packages/protocol",
  "packages/daemon",
  "packages/cli",
  "packages/dashboard/package.json",
  "packages/dashboard/dist",
];

const EXCLUDED_DIR_NAMES = new Set([
  ".git",
  "node_modules",
  "test",
  "tests",
  "docs",
  "__pycache__",
  ".pytest_cache",
]);

function isExcludedName(name) {
  if (EXCLUDED_DIR_NAMES.has(name)) return true;
  if (name === ".DS_Store") return true;
  if (name.endsWith(".test.mjs") || name.endsWith(".test.js")) return true;
  if (name.endsWith(".log") || name.endsWith(".tmp")) return true;
  return false;
}

export function shouldIncludeInRuntimeStage(srcPath) {
  const parts = path.normalize(srcPath).split(path.sep);
  for (const part of parts) {
    if (!part) continue;
    if (isExcludedName(part)) return false;
  }
  return true;
}

export function isExternalVolumePath(targetPath) {
  const resolved = path.resolve(String(targetPath || ""));
  return resolved === "/Volumes" || resolved.startsWith("/Volumes/");
}

export function resolveRuntimeStaging({
  repoRoot = DEFAULT_REPO_ROOT,
  agentnetHome = resolveAgentNetHome(),
  platform = process.platform,
  forceStage = false,
} = {}) {
  const resolvedRepo = path.resolve(repoRoot);
  const resolvedHome = resolveAgentNetHome(agentnetHome);
  const externalVolume = platform === "darwin" && isExternalVolumePath(resolvedRepo);
  const staged = Boolean(forceStage || externalVolume);
  const runtimeRoot = staged ? path.join(resolvedHome, "runtime") : resolvedRepo;
  return {
    staged,
    externalVolume,
    repoRoot: resolvedRepo,
    runtimeRoot,
    entrypoint: path.join(runtimeRoot, "packages", "daemon", "bin", "agentnetd.mjs"),
    cliEntrypoint: path.join(runtimeRoot, "packages", "cli", "bin", "agentnet.mjs"),
  };
}

function copyFilteredTree(src, dest) {
  const stat = fs.lstatSync(src);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    if (isExcludedName(path.basename(src))) return;
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      if (isExcludedName(entry)) continue;
      copyFilteredTree(path.join(src, entry), path.join(dest, entry));
    }
    return;
  }
  if (!shouldIncludeInRuntimeStage(src)) return;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  if ((stat.mode & 0o111) !== 0) {
    fs.chmodSync(dest, 0o755);
  }
}

export function stageRuntimeCopy({ repoRoot = DEFAULT_REPO_ROOT, agentnetHome = resolveAgentNetHome() } = {}) {
  const resolvedRepo = path.resolve(repoRoot);
  const resolvedHome = resolveAgentNetHome(agentnetHome);
  const targetDir = path.join(resolvedHome, "runtime");
  const stagingDir = path.join(resolvedHome, `runtime.staging.${process.pid}.${Date.now()}`);
  const backupDir = path.join(resolvedHome, `runtime.old.${process.pid}.${Date.now()}`);

  fs.mkdirSync(resolvedHome, { recursive: true });
  fs.rmSync(stagingDir, { recursive: true, force: true });
  fs.mkdirSync(stagingDir, { recursive: true });

  const copiedItems = [];
  try {
    for (const rel of RUNTIME_STAGE_ITEMS) {
      const src = path.join(resolvedRepo, rel);
      if (!fs.existsSync(src)) continue;
      const dest = path.join(stagingDir, rel);
      copyFilteredTree(src, dest);
      copiedItems.push(rel);
    }

    // Ensure bin entrypoints remain executable even if copied across filesystems.
    for (const binRel of [
      "packages/daemon/bin/agentnetd.mjs",
      "packages/cli/bin/agentnet.mjs",
    ]) {
      const binDest = path.join(stagingDir, binRel);
      if (fs.existsSync(binDest)) {
        fs.chmodSync(binDest, 0o755);
      }
    }

    if (fs.existsSync(targetDir)) {
      fs.rmSync(backupDir, { recursive: true, force: true });
      fs.renameSync(targetDir, backupDir);
    }
    fs.renameSync(stagingDir, targetDir);
    fs.rmSync(backupDir, { recursive: true, force: true });
  } catch (err) {
    if (!fs.existsSync(targetDir) && fs.existsSync(backupDir)) {
      try {
        fs.renameSync(backupDir, targetDir);
      } catch {}
    }
    fs.rmSync(stagingDir, { recursive: true, force: true });
    throw err;
  }

  return {
    targetDir,
    copiedItems,
    entrypoint: path.join(targetDir, "packages", "daemon", "bin", "agentnetd.mjs"),
  };
}

function escapeXml(text) {
  return String(text || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function unescapeXml(text) {
  return String(text || "")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

function normalizeTrustedTailnetUsers(input) {
  if (Array.isArray(input)) {
    return input.map((u) => String(u || "").trim()).filter(Boolean);
  }
  if (typeof input === "string") {
    return input
      .split(",")
      .map((u) => u.trim())
      .filter(Boolean);
  }
  return [];
}

function buildDaemonArgs({
  port,
  host,
  agentnetHome,
  bindLan,
  noUi,
  tailscale,
  trustedTailnetUsers = [],
}) {
  const args = [
    "--port",
    String(port),
    "--host",
    String(host),
    "--home",
    String(agentnetHome),
  ];
  if (bindLan) args.push("--bind-lan");
  if (noUi) args.push("--no-ui");
  if (tailscale) args.push("--tailscale");
  const users = normalizeTrustedTailnetUsers(trustedTailnetUsers);
  if (users.length > 0) {
    args.push("--trusted-tailnet-users", users.join(","));
  }
  return args;
}

function buildServicePath(nodeBin = process.execPath, homeDir = os.homedir()) {
  const parts = [
    path.dirname(nodeBin),
    path.join(homeDir, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ];
  return [...new Set(parts.filter(Boolean))].join(":");
}

export function buildLaunchdPlist({
  label = DEFAULT_SERVICE_LABEL,
  nodeBin = process.execPath,
  entrypoint,
  port = DEFAULT_PORT,
  host = DEFAULT_HOST,
  agentnetHome = resolveAgentNetHome(),
  bindLan = false,
  noUi = false,
  tailscale = false,
  trustedTailnetUsers = [],
  homeDir = os.homedir(),
} = {}) {
  const logDir = path.join(agentnetHome, "logs");
  const stdoutLog = path.join(logDir, "daemon.log");
  const stderrLog = path.join(logDir, "daemon.err.log");
  const normalizedUsers = normalizeTrustedTailnetUsers(trustedTailnetUsers);
  const programArgs = [
    nodeBin,
    entrypoint,
    ...buildDaemonArgs({
      port,
      host,
      agentnetHome,
      bindLan,
      noUi,
      tailscale,
      trustedTailnetUsers: normalizedUsers,
    }),
  ];
  const envEntries = [
    ["HOME", homeDir],
    ["PATH", buildServicePath(nodeBin, homeDir)],
    [ENV_VARS.HOME, agentnetHome],
    [ENV_VARS.PORT, String(port)],
    [ENV_VARS.HOST, String(host)],
    ...(normalizedUsers.length > 0
      ? [[ENV_VARS.TRUSTED_TAILNET_USERS, normalizedUsers.join(",")]]
      : []),
  ];

  const argsXml = programArgs
    .map((item) => `    <string>${escapeXml(item)}</string>`)
    .join("\n");
  const envXml = envEntries
    .map(
      ([k, v]) => `    <key>${escapeXml(k)}</key>\n    <string>${escapeXml(v)}</string>`
    )
    .join("\n");

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${escapeXml(label)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    argsXml,
    "  </array>",
    "  <key>WorkingDirectory</key>",
    `  <string>${escapeXml(agentnetHome)}</string>`,
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    envXml,
    "  </dict>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <true/>",
    "  <key>StandardOutPath</key>",
    `  <string>${escapeXml(stdoutLog)}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${escapeXml(stderrLog)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

function systemdQuote(arg) {
  const s = String(arg);
  if (/^[A-Za-z0-9_./:-]+$/.test(s)) return s;
  return `"${s.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

export function buildSystemdUnit({
  nodeBin = process.execPath,
  entrypoint,
  port = DEFAULT_PORT,
  host = DEFAULT_HOST,
  agentnetHome = resolveAgentNetHome(),
  bindLan = false,
  noUi = false,
  tailscale = false,
  trustedTailnetUsers = [],
  homeDir = os.homedir(),
} = {}) {
  const normalizedUsers = normalizeTrustedTailnetUsers(trustedTailnetUsers);
  const execArgs = [
    nodeBin,
    entrypoint,
    ...buildDaemonArgs({
      port,
      host,
      agentnetHome,
      bindLan,
      noUi,
      tailscale,
      trustedTailnetUsers: normalizedUsers,
    }),
  ]
    .map(systemdQuote)
    .join(" ");

  return [
    "[Unit]",
    "Description=AgentNet Standalone MTA/Exchange Daemon",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${agentnetHome}`,
    `Environment="PATH=${buildServicePath(nodeBin, homeDir)}"`,
    `Environment="${ENV_VARS.HOME}=${agentnetHome}"`,
    `Environment="${ENV_VARS.PORT}=${port}"`,
    `Environment="${ENV_VARS.HOST}=${host}"`,
    ...(normalizedUsers.length > 0
      ? [`Environment=${systemdQuote(`${ENV_VARS.TRUSTED_TAILNET_USERS}=${normalizedUsers.join(",")}`)}`]
      : []),
    `ExecStart=${execArgs}`,
    "Restart=always",
    "RestartSec=2",
    `StandardOutput=append:${path.join(agentnetHome, "logs", "daemon.log")}`,
    `StandardError=append:${path.join(agentnetHome, "logs", "daemon.err.log")}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export function parsePlistMeta(xml) {
  if (!xml) return {};
  const strings = [...xml.matchAll(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/g)];
  let port = null;
  let host = null;
  let agentnetHome = null;
  let noUi = false;
  let bindLan = false;
  let tailscale = false;
  let trustedTailnetUsers = [];
  if (strings[0]?.[1]) {
    const args = [...strings[0][1].matchAll(/<string>([^<]*)<\/string>/g)].map((m) =>
      unescapeXml(m[1]),
    );
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === "--port" && args[i + 1]) port = Number(args[i + 1]);
      if (args[i] === "--host" && args[i + 1]) host = args[i + 1];
      if (args[i] === "--home" && args[i + 1]) agentnetHome = args[i + 1];
      if (args[i] === "--no-ui") noUi = true;
      if (args[i] === "--bind-lan") bindLan = true;
      if (args[i] === "--tailscale") tailscale = true;
      if (args[i] === "--trusted-tailnet-users" && args[i + 1]) {
        trustedTailnetUsers = normalizeTrustedTailnetUsers(args[i + 1]);
      } else if (args[i].startsWith("--trusted-tailnet-users=")) {
        trustedTailnetUsers = normalizeTrustedTailnetUsers(
          args[i].slice("--trusted-tailnet-users=".length),
        );
      }
    }
  }
  return { port, host, agentnetHome, noUi, bindLan, tailscale, trustedTailnetUsers };
}

export async function probeDaemonHealth({ host = DEFAULT_HOST, port = DEFAULT_PORT, timeoutMs = 1500 } = {}) {
  const connectHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const targetUrl = `http://${connectHost}:${port}/api/health`;
  return new Promise((resolve) => {
    const req = http.get(targetUrl, { timeout: timeoutMs }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => {
        try {
          const data = JSON.parse(body || "{}");
          resolve({
            healthy: res.statusCode === 200 && Boolean(data.ok) && data.service === "agentnetd",
            statusCode: res.statusCode,
            url: `http://${connectHost}:${port}`,
            data,
          });
        } catch {
          resolve({
            healthy: false,
            statusCode: res.statusCode,
            url: `http://${connectHost}:${port}`,
            data: null,
          });
        }
      });
    });
    req.on("timeout", () => {
      req.destroy(new Error("timeout"));
    });
    req.on("error", (err) => {
      resolve({
        healthy: false,
        statusCode: 0,
        url: `http://${connectHost}:${port}`,
        error: err.message,
      });
    });
  });
}

async function waitForHealth(probeFn, { timeoutMs = 8000, intervalMs = 200 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = { healthy: false };
  while (Date.now() < deadline) {
    last = await probeFn();
    if (last?.healthy) return last;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return last;
}

function defaultExec(cmd, args, { ignoreError = false } = {}) {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    if (ignoreError) {
      return err.stdout || err.stderr || "";
    }
    const msg = err.stderr?.toString()?.trim() || err.message;
    throw new Error(`${cmd} ${args.join(" ")} failed: ${msg}`);
  }
}

export function resolveServicePaths({
  platform = process.platform,
  homeDir = os.homedir(),
  label = DEFAULT_SERVICE_LABEL,
  unitName = DEFAULT_SYSTEMD_UNIT,
  agentnetHome,
} = {}) {
  const resolvedHome = resolveAgentNetHome(agentnetHome, homeDir);
  return {
    platform,
    homeDir,
    agentnetHome: resolvedHome,
    label,
    unitName,
    plistPath: path.join(homeDir, "Library", "LaunchAgents", `${label}.plist`),
    systemdUnitPath: path.join(homeDir, ".config", "systemd", "user", unitName),
    logFile: path.join(resolvedHome, "logs", "daemon.log"),
    errLogFile: path.join(resolvedHome, "logs", "daemon.err.log"),
  };
}

export async function installDaemonService(options = {}) {
  const platform = options.platform || process.platform;
  const homeDir = options.homeDir || os.homedir();
  const repoRoot = path.resolve(options.repoRoot || DEFAULT_REPO_ROOT);
  const agentnetHome = resolveAgentNetHome(options.agentnetHome || options.home, homeDir);
  const bindLan = Boolean(options.bindLan);
  const host = options.host || (bindLan ? "0.0.0.0" : DEFAULT_HOST);
  const port = Number(options.port || DEFAULT_PORT);
  const noUi = Boolean(options.noUi);
  const tailscale = Boolean(options.tailscale);
  const trustedTailnetUsers = normalizeTrustedTailnetUsers(options.trustedTailnetUsers);
  const nodeBin = options.nodeBin || process.execPath;
  const uid = options.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
  const execFn = options.execFn || defaultExec;
  const healthFn =
    options.healthFn || (() => probeDaemonHealth({ host, port, timeoutMs: 1200 }));

  fs.mkdirSync(path.join(agentnetHome, "logs"), { recursive: true });
  fs.mkdirSync(path.join(agentnetHome, "run"), { recursive: true });

  const stagingInfo = resolveRuntimeStaging({
    repoRoot,
    agentnetHome,
    platform,
    forceStage: Boolean(options.stageRuntime),
  });
  let stagedResult = null;
  if (stagingInfo.staged) {
    stagedResult = stageRuntimeCopy({ repoRoot, agentnetHome });
  }

  const paths = resolveServicePaths({ platform, homeDir, agentnetHome });

  if (platform === "darwin") {
    fs.mkdirSync(path.dirname(paths.plistPath), { recursive: true });
    const plist = buildLaunchdPlist({
      label: paths.label,
      nodeBin,
      entrypoint: stagingInfo.entrypoint,
      port,
      host,
      agentnetHome,
      bindLan,
      noUi,
      tailscale,
      trustedTailnetUsers,
      homeDir,
    });
    fs.writeFileSync(paths.plistPath, plist, "utf8");
    const domain = `gui/${uid}`;
    const serviceTarget = `${domain}/${paths.label}`;
    execFn("launchctl", ["bootout", serviceTarget], { ignoreError: true });
    if (execFn === defaultExec) {
      const bootoutDeadline = Date.now() + 1500;
      while (Date.now() < bootoutDeadline) {
        try {
          execFileSync("launchctl", ["print", serviceTarget], { stdio: "ignore" });
          await new Promise((r) => setTimeout(r, 150));
        } catch {
          break;
        }
      }
    }
    try {
      execFn("launchctl", ["bootstrap", domain, paths.plistPath]);
    } catch (err) {
      if (execFn !== defaultExec) throw err;
      await new Promise((r) => setTimeout(r, 300));
      execFn("launchctl", ["bootstrap", domain, paths.plistPath]);
    }
    execFn("launchctl", ["kickstart", "-k", serviceTarget], { ignoreError: true });
  } else if (platform === "linux") {
    fs.mkdirSync(path.dirname(paths.systemdUnitPath), { recursive: true });
    const unit = buildSystemdUnit({
      nodeBin,
      entrypoint: stagingInfo.entrypoint,
      port,
      host,
      agentnetHome,
      bindLan,
      noUi,
      tailscale,
      trustedTailnetUsers,
      homeDir,
    });
    fs.writeFileSync(paths.systemdUnitPath, unit, "utf8");
    execFn("systemctl", ["--user", "daemon-reload"]);
    execFn("systemctl", ["--user", "enable", "--now", paths.unitName]);
    execFn("systemctl", ["--user", "restart", paths.unitName]);
  } else {
    throw new Error(`Unsupported platform for daemon service: ${platform}`);
  }

  const health = await waitForHealth(healthFn, {
    timeoutMs: options.waitTimeoutMs ?? 8000,
    intervalMs: 200,
  });

  return {
    ok: Boolean(health?.healthy),
    action: "install",
    platform,
    label: platform === "darwin" ? paths.label : paths.unitName,
    serviceFile: platform === "darwin" ? paths.plistPath : paths.systemdUnitPath,
    agentnetHome,
    staged: stagingInfo.staged,
    runtimeRoot: stagingInfo.runtimeRoot,
    entrypoint: stagingInfo.entrypoint,
    copiedItems: stagedResult?.copiedItems || [],
    port,
    host,
    noUi,
    bindLan,
    tailscale,
    trustedTailnetUsers,
    url: health?.url || `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`,
    health,
    logFile: paths.logFile,
  };
}

export async function getDaemonServiceStatus(options = {}) {
  const platform = options.platform || process.platform;
  const homeDir = options.homeDir || os.homedir();
  const agentnetHome = resolveAgentNetHome(options.agentnetHome || options.home, homeDir);
  const paths = resolveServicePaths({ platform, homeDir, agentnetHome });
  const uid = options.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
  const execFn = options.execFn || defaultExec;

  let installed = false;
  let unitMeta = {};
  let loaded = false;

  if (platform === "darwin") {
    installed = fs.existsSync(paths.plistPath);
    if (installed) {
      unitMeta = parsePlistMeta(fs.readFileSync(paths.plistPath, "utf8"));
    }
    const out = execFn("launchctl", ["print", `gui/${uid}/${paths.label}`], {
      ignoreError: true,
    });
    loaded = Boolean(out && out.includes(paths.label));
  } else if (platform === "linux") {
    installed = fs.existsSync(paths.systemdUnitPath);
    const out = execFn("systemctl", ["--user", "is-active", paths.unitName], {
      ignoreError: true,
    });
    loaded = String(out || "").trim() === "active";
  }

  const port = Number(options.port || unitMeta.port || DEFAULT_PORT);
  const host = options.host || unitMeta.host || DEFAULT_HOST;
  const healthFn =
    options.healthFn || (() => probeDaemonHealth({ host, port, timeoutMs: 1200 }));
  const health = await healthFn();
  const tsStatus = options.tailscaleStatusFn
    ? options.tailscaleStatusFn(port)
    : getTailscaleServeStatus(undefined, port);

  return {
    ok: Boolean(health?.healthy),
    platform,
    installed,
    loaded,
    running: Boolean(health?.healthy),
    label: platform === "darwin" ? paths.label : paths.unitName,
    serviceFile: platform === "darwin" ? paths.plistPath : paths.systemdUnitPath,
    agentnetHome: unitMeta.agentnetHome || agentnetHome,
    port,
    host,
    noUi: Boolean(unitMeta.noUi),
    bindLan: Boolean(unitMeta.bindLan),
    tailscale: Boolean(unitMeta.tailscale),
    trustedTailnetUsers: unitMeta.trustedTailnetUsers || [],
    tailscaleUrl: tsStatus?.tailscaleUrl || null,
    url: health?.url || `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`,
    health,
    logFile: paths.logFile,
  };
}

export async function restartDaemonService(options = {}) {
  const status = await getDaemonServiceStatus(options);
  return installDaemonService({
    ...options,
    port: options.port ?? status.port,
    host: options.host ?? status.host,
    agentnetHome: options.agentnetHome ?? options.home ?? status.agentnetHome,
    noUi: options.noUi ?? status.noUi,
    bindLan: options.bindLan ?? status.bindLan,
    tailscale: options.tailscale ?? status.tailscale,
    trustedTailnetUsers: options.trustedTailnetUsers ?? status.trustedTailnetUsers,
  });
}

export async function uninstallDaemonService(options = {}) {
  const platform = options.platform || process.platform;
  const homeDir = options.homeDir || os.homedir();
  const agentnetHome = resolveAgentNetHome(options.agentnetHome || options.home, homeDir);
  const paths = resolveServicePaths({ platform, homeDir, agentnetHome });
  const uid = options.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
  const execFn = options.execFn || defaultExec;

  if (platform === "darwin") {
    execFn("launchctl", ["bootout", `gui/${uid}/${paths.label}`], { ignoreError: true });
    if (fs.existsSync(paths.plistPath)) {
      fs.rmSync(paths.plistPath, { force: true });
    }
  } else if (platform === "linux") {
    execFn("systemctl", ["--user", "disable", "--now", paths.unitName], { ignoreError: true });
    if (fs.existsSync(paths.systemdUnitPath)) {
      fs.rmSync(paths.systemdUnitPath, { force: true });
    }
    execFn("systemctl", ["--user", "daemon-reload"], { ignoreError: true });
  }

  return {
    ok: true,
    action: "uninstall",
    platform,
    label: platform === "darwin" ? paths.label : paths.unitName,
    serviceFile: platform === "darwin" ? paths.plistPath : paths.systemdUnitPath,
  };
}

export function readDaemonLogs(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const agentnetHome = resolveAgentNetHome(options.agentnetHome || options.home, homeDir);
  const paths = resolveServicePaths({ homeDir, agentnetHome });
  const lines = Number(options.lines || 80);
  const chunks = [];
  for (const [label, filePath] of [
    ["stdout", paths.logFile],
    ["stderr", paths.errLogFile],
  ]) {
    if (!fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, "utf8");
    const tail = raw.split(/\r?\n/).slice(-lines).join("\n");
    chunks.push(`==> ${label}: ${filePath} <==\n${tail}`);
  }
  return {
    ok: true,
    logFile: paths.logFile,
    errLogFile: paths.errLogFile,
    text: chunks.join("\n\n") || "(no daemon logs yet)",
  };
}

export function parseServiceArgs(argv = []) {
  const args = [...argv];
  const sub = args[0] && !args[0].startsWith("-") ? args.shift() : "status";
  const opts = { sub, json: false, lines: 80, follow: false };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--json") opts.json = true;
    else if (a === "--bind-lan") opts.bindLan = true;
    else if (a === "--no-ui") opts.noUi = true;
    else if (a === "--tailscale") opts.tailscale = true;
    else if (a === "--trusted-tailnet-users" && args[i + 1]) {
      opts.trustedTailnetUsers = normalizeTrustedTailnetUsers(args[i + 1]);
      i += 1;
    } else if (a.startsWith("--trusted-tailnet-users=")) {
      opts.trustedTailnetUsers = normalizeTrustedTailnetUsers(
        a.slice("--trusted-tailnet-users=".length),
      );
    } else if (a === "--stage-runtime") opts.stageRuntime = true;
    else if (a === "--follow" || a === "-f") opts.follow = true;
    else if (a === "--port" && args[i + 1]) {
      opts.port = Number(args[i + 1]);
      i += 1;
    } else if (a === "--host" && args[i + 1]) {
      opts.host = args[i + 1];
      i += 1;
    } else if ((a === "--home" || a === "--agentnet-home") && args[i + 1]) {
      opts.agentnetHome = expandHome(args[i + 1]);
      i += 1;
    } else if ((a === "--lines" || a === "-n") && args[i + 1]) {
      opts.lines = Number(args[i + 1]);
      i += 1;
    }
  }
  return opts;
}

export async function runDaemonServiceCli(argv = []) {
  const opts = parseServiceArgs(argv);
  let result;
  if (opts.sub === "install") {
    result = await installDaemonService(opts);
  } else if (opts.sub === "status") {
    result = await getDaemonServiceStatus(opts);
  } else if (opts.sub === "restart") {
    result = await restartDaemonService(opts);
  } else if (opts.sub === "uninstall") {
    result = await uninstallDaemonService(opts);
  } else if (opts.sub === "logs") {
    if (opts.follow) {
      const paths = resolveServicePaths({ agentnetHome: opts.agentnetHome });
      const child = spawn("tail", ["-n", String(opts.lines), "-f", paths.logFile], {
        stdio: "inherit",
      });
      await new Promise((resolve) => child.on("exit", resolve));
      return { ok: true };
    }
    result = readDaemonLogs(opts);
    if (!opts.json) {
      console.log(result.text);
      return result;
    }
  } else {
    throw new Error(`Unknown daemon subcommand: ${opts.sub}`);
  }

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `${result.label || "com.agentnet.daemon"}: ${
        result.action || (result.running ? "running" : "stopped")
      } (${result.url || result.serviceFile})`
    );
  }
  return result;
}
