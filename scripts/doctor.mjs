#!/usr/bin/env node

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { findBinary } from "../packages/daemon/src/agent/sandbox-driver.mjs";
import { resolveObscuraBinary } from "../packages/daemon/src/agent/obscura-driver.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const TEST_SUITES = [
  "packages/protocol/test/protocol.test.mjs",
  "packages/daemon/test/daemon-service.test.mjs",
  "packages/cli/test/cli.test.mjs",
  "packages/dashboard/test/dashboard.test.mjs",
  "packages/daemon/test/daemon.test.mjs",
  "packages/daemon/test/v4-kernel.test.mjs",
  "packages/daemon/test/all-in-dsh.test.mjs",
  "packages/daemon/test/switchboard.test.mjs",
  "packages/daemon/test/v1-2-super-agents.test.mjs",
];

function walkMjsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkMjsFiles(full, out);
    else if (entry.isFile() && /\.(mjs|js)$/.test(entry.name)) out.push(full);
  }
  return out;
}

export function auditRepo(repoRoot = REPO_ROOT) {
  const checks = [];
  const fail = (name, detail) => checks.push({ name, ok: false, detail });
  const pass = (name, detail = "ok") => checks.push({ name, ok: true, detail });

  // 1. Node >= 20
  const major = Number(process.versions.node.split(".")[0]);
  if (major >= 20) pass("node_version", process.version);
  else fail("node_version", `Requires Node >= 20, got ${process.version}`);

  // 2. Monorepo manifests & zero runtime npm deps
  const rootPkgPath = path.join(repoRoot, "package.json");
  if (!fs.existsSync(rootPkgPath)) {
    fail("root_package_json", "Missing root package.json");
  } else {
    const rootPkg = JSON.parse(fs.readFileSync(rootPkgPath, "utf8"));
    const depsCount = Object.keys(rootPkg.dependencies || {}).length;
    if (rootPkg.type === "module" && Array.isArray(rootPkg.workspaces) && depsCount === 0) {
      pass("root_manifest", "ESM workspaces, 0 runtime deps");
    } else {
      fail("root_manifest", `Invalid root package.json (type=${rootPkg.type}, deps=${depsCount})`);
    }
  }

  for (const pkg of ["protocol", "daemon", "cli", "dashboard"]) {
    const pkgPath = path.join(repoRoot, "packages", pkg, "package.json");
    if (!fs.existsSync(pkgPath)) {
      fail(`pkg_${pkg}`, `Missing packages/${pkg}/package.json`);
      continue;
    }
    const manifest = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    const deps = Object.keys(manifest.dependencies || {});
    if (manifest.type !== "module" || deps.length > 0) {
      fail(`pkg_${pkg}`, `Expected pure ESM & 0 deps, got deps=[${deps.join(",")}]`);
    } else {
      pass(`pkg_${pkg}`, `${manifest.name} (0 deps)`);
    }
  }

  // 3. No node_modules & no bare @agentnet/* imports
  if (fs.existsSync(path.join(repoRoot, "node_modules"))) {
    fail("no_node_modules", "Found node_modules directory in zero-dep repo");
  } else {
    pass("no_node_modules", "clean");
  }

  const badBareImports = [];
  for (const file of walkMjsFiles(path.join(repoRoot, "packages"))) {
    const src = fs.readFileSync(file, "utf8");
    if (/from\s+["']@agentnet\//.test(src) || /import\(["']@agentnet\//.test(src)) {
      badBareImports.push(path.relative(repoRoot, file));
    }
  }
  if (badBareImports.length > 0) {
    fail("relative_esm_imports", `Found bare @agentnet/* imports in: ${badBareImports.join(", ")}`);
  } else {
    pass("relative_esm_imports", "all cross-package imports use relative ESM paths");
  }

  // 4. Dashboard isolation & built dist/
  const distDir = path.join(repoRoot, "packages", "dashboard", "dist");
  const missingDist = ["index.html", "styles.css", "pixel-sprites.js", "app.js", "icon.svg"].filter(
    (f) => !fs.existsSync(path.join(distDir, f)),
  );
  if (missingDist.length > 0) {
    fail("dashboard_dist", `Missing built dist files: ${missingDist.join(", ")}`);
  } else {
    const dashViolations = [];
    for (const f of ["index.html", "styles.css", "pixel-sprites.js", "app.js"]) {
      const text = fs.readFileSync(path.join(distDir, f), "utf8");
      if (/packages\/(daemon|protocol)/.test(text) || /from\s+["']node:/.test(text)) {
        dashViolations.push(`${f}: daemon/node import`);
      }
      if (/manifest\.webmanifest|sw\.js|view-vaults/.test(text)) {
        dashViolations.push(`${f}: leftover legacy asset reference`);
      }
      const extUrls = text.match(/https?:\/\/(?!(?:127\.0\.0\.1|localhost)\b)[A-Za-z0-9.-]+/g) || [];
      if (extUrls.length > 0) {
        dashViolations.push(`${f}: external URL ${extUrls.join(",")}`);
      }
    }
    if (dashViolations.length > 0) fail("dashboard_isolation", dashViolations.join("; "));
    else pass("dashboard_isolation", "dist built, 0 daemon imports, 0 external URLs");
  }

  // 5. Open-source license, READMEs, and architecture docs
  const requiredFiles = [
    "LICENSE",
    "README.md",
    "README.zh-CN.md",
    "docs/01-architecture-and-addressing.md",
    "docs/02-formal-model.md",
    "docs/03-auth-and-security-model.md",
  ];
  const missingDocs = requiredFiles.filter((rel) => !fs.existsSync(path.join(repoRoot, rel)));
  if (missingDocs.length > 0) {
    fail("oss_docs_and_license", `Missing required OSS files: ${missingDocs.slice(0, 5).join(", ")}`);
  } else {
    pass("oss_docs_and_license", "LICENSE, README.md, README.zh-CN.md, and architecture docs intact");
  }

  // 5b. All-in DSH v1 invariants: Cordis patch present, legacy cli-drivers.mjs removed
  const cordisPatchPath = path.join(repoRoot, "profiles", "agentnet", "cordis.patch.yml");
  const legacyDriversPath = path.join(repoRoot, "packages", "daemon", "src", "agent", "cli-drivers.mjs");
  if (!fs.existsSync(cordisPatchPath)) {
    fail("cordis_patch", "Missing profiles/agentnet/cordis.patch.yml");
  } else if (fs.existsSync(legacyDriversPath)) {
    fail("cordis_patch", "Legacy packages/daemon/src/agent/cli-drivers.mjs must be deleted");
  } else {
    pass("cordis_patch", "profiles/agentnet/cordis.patch.yml intact and cli-drivers.mjs retired");
  }

  // 6. Executable entrypoints
  for (const binRel of ["packages/daemon/bin/agentnetd.mjs", "packages/cli/bin/agentnet.mjs"]) {
    const p = path.join(repoRoot, binRel);
    try {
      const mode = fs.statSync(p).mode & 0o777;
      if ((mode & 0o100) === 0) fail(`bin_${binRel}`, "missing +x permission");
      else pass(`bin_${binRel}`, "executable");
    } catch {
      fail(`bin_${binRel}`, "missing file");
    }
  }

  const tools = {
    git: findBinary("git"),
    obscura: resolveObscuraBinary(),
    dsh: findBinary("dsh"),
    layerfs: findBinary("layerfs"),
  };

  return {
    ok: checks.every((c) => c.ok),
    repoRoot,
    checks,
    tools,
  };
}

function checkOrphanedTestRunners() {
  if (process.platform === "win32") return [];
  try {
    const ps = execFileSync("ps", ["-axo", "pid,command"], { encoding: "utf8" });
    return ps
      .split(/\r?\n/)
      .filter((line) => line.includes("agent-runner.mjs") && /\/(?:private\/)?tmp\/an-/.test(line))
      .map((line) => line.trim());
  } catch {
    return [];
  }
}

export function runDoctor(argv = process.argv.slice(2)) {
  const jsonMode = argv.includes("--json");
  const runTests = argv.includes("--test");

  const audit = auditRepo(REPO_ROOT);
  const suiteResults = [];
  let testsOk = true;

  if (runTests) {
    const tmpBase = fs.existsSync("/private/tmp") ? "/private/tmp" : process.env.TMPDIR || "/tmp";
    const res = spawnSync(
      process.execPath,
      ["--test", ...TEST_SUITES.map((s) => path.join(REPO_ROOT, s))],
      {
        cwd: REPO_ROOT,
        stdio: jsonMode ? "pipe" : "inherit",
        encoding: "utf8",
        env: { ...process.env, TMPDIR: tmpBase },
      },
    );
    testsOk = res.status === 0;
    suiteResults.push({
      suites: TEST_SUITES,
      exitCode: res.status ?? 1,
      ok: testsOk,
    });
  }

  const orphanedRunners = runTests ? checkOrphanedTestRunners() : [];
  if (orphanedRunners.length > 0) {
    audit.checks.push({
      name: "no_orphaned_runners",
      ok: false,
      detail: `Leaked test runners: ${orphanedRunners.join(" | ")}`,
    });
  } else if (runTests) {
    audit.checks.push({ name: "no_orphaned_runners", ok: true, detail: "0 leaked test runners" });
  }

  const overallOk = audit.checks.every((c) => c.ok) && testsOk;
  const output = {
    ok: overallOk,
    ...audit,
    tests: runTests ? suiteResults : null,
  };

  if (jsonMode) {
    console.log(JSON.stringify(output, null, 2));
  } else {
    for (const c of output.checks) {
      console.log(`${c.ok ? "✔" : "✖"} ${c.name}: ${c.detail}`);
    }
    if (runTests) {
      console.log(`${testsOk ? "✔" : "✖"} test_suites (${TEST_SUITES.length} files): ${testsOk ? "PASS" : "FAIL"}`);
    }
  }
  return overallOk ? 0 : 1;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.exitCode = runDoctor();
}
