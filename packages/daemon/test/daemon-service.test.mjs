import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  buildLaunchdPlist,
  buildSystemdUnit,
  getDaemonServiceStatus,
  installDaemonService,
  isExternalVolumePath,
  parsePlistMeta,
  parseServiceArgs,
  probeDaemonHealth,
  resolveRuntimeStaging,
  restartDaemonService,
  shouldIncludeInRuntimeStage,
  stageRuntimeCopy,
  uninstallDaemonService,
} from "../src/daemon-service.mjs";
import { parseTailscaleServeUrl } from "../src/tailscale.mjs";
import { createDaemonServer } from "../src/server.mjs";

function makeTmpDir(prefix = "an-svc-") {
  const base = fs.existsSync("/private/tmp") ? "/private/tmp" : os.tmpdir();
  return fs.mkdtempSync(path.join(base, prefix));
}

describe("daemon-service & runtime staging", () => {
  it("detects /Volumes paths and stages external macOS runtimes into ~/.agentnet/runtime", () => {
    assert.equal(isExternalVolumePath("/Volumes/ExternalDisk/project/agentnet"), true);
    assert.equal(isExternalVolumePath("/Users/alice/code/agentnet"), false);

    const staged = resolveRuntimeStaging({
      repoRoot: "/Volumes/ExternalDisk/project/agentnet",
      agentnetHome: "/Users/alice/.agentnet",
      platform: "darwin",
    });
    assert.equal(staged.staged, true);
    assert.equal(staged.runtimeRoot, "/Users/alice/.agentnet/runtime");
    assert.equal(
      staged.entrypoint,
      "/Users/alice/.agentnet/runtime/packages/daemon/bin/agentnetd.mjs"
    );

    const direct = resolveRuntimeStaging({
      repoRoot: "/opt/agentnet",
      agentnetHome: "/home/alice/.agentnet",
      platform: "linux",
    });
    assert.equal(direct.staged, false);
    assert.equal(direct.entrypoint, "/opt/agentnet/packages/daemon/bin/agentnetd.mjs");
  });

  it("filters out git, tests, docs, node_modules, and temp files during staging", () => {
    assert.equal(shouldIncludeInRuntimeStage("packages/daemon/src/server.mjs"), true);
    assert.equal(shouldIncludeInRuntimeStage("packages/daemon/test/daemon.test.mjs"), false);
    assert.equal(shouldIncludeInRuntimeStage("docs/README.md"), false);
    assert.equal(shouldIncludeInRuntimeStage(".git/HEAD"), false);
    assert.equal(shouldIncludeInRuntimeStage("node_modules/foo/index.js"), false);
    assert.equal(shouldIncludeInRuntimeStage("packages/daemon/.DS_Store"), false);
  });

  it("stages runtime atomically and preserves executable daemon entrypoint", (t) => {
    const tmp = makeTmpDir();
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const fakeRepo = path.join(tmp, "repo");
    const agentnetHome = path.join(tmp, "home");
    fs.mkdirSync(path.join(fakeRepo, "packages", "protocol", "src"), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, "packages", "daemon", "bin"), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, "packages", "daemon", "test"), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, "packages", "cli", "bin"), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, "packages", "dashboard", "dist"), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, "profiles", "agentnet"), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, "docs"), { recursive: true });

    fs.writeFileSync(path.join(fakeRepo, "package.json"), '{"name":"agentnet"}\n');
    fs.writeFileSync(path.join(fakeRepo, "profiles", "agentnet", "cordis.patch.yml"), "- id: agent-preset-registry\n");
    fs.writeFileSync(path.join(fakeRepo, "packages", "protocol", "src", "index.mjs"), "export {};\n");
    fs.writeFileSync(
      path.join(fakeRepo, "packages", "daemon", "bin", "agentnetd.mjs"),
      "#!/usr/bin/env node\n",
      { mode: 0o755 }
    );
    fs.writeFileSync(path.join(fakeRepo, "packages", "daemon", "test", "skip.test.mjs"), "// skip\n");
    fs.writeFileSync(path.join(fakeRepo, "packages", "cli", "bin", "agentnet.mjs"), "#!/usr/bin/env node\n");
    fs.writeFileSync(path.join(fakeRepo, "packages", "dashboard", "dist", "index.html"), "<html></html>\n");
    fs.writeFileSync(path.join(fakeRepo, "docs", "secret.md"), "skip\n");

    const res = stageRuntimeCopy({ repoRoot: fakeRepo, agentnetHome });
    assert.equal(fs.existsSync(res.entrypoint), true);
    assert.equal(fs.existsSync(path.join(res.targetDir, "profiles", "agentnet", "cordis.patch.yml")), true);
    assert.equal(fs.existsSync(path.join(res.targetDir, "packages", "dashboard", "dist", "index.html")), true);
    assert.equal(fs.existsSync(path.join(res.targetDir, "packages", "daemon", "test", "skip.test.mjs")), false);
    assert.equal(fs.existsSync(path.join(res.targetDir, "docs", "secret.md")), false);
    const mode = fs.statSync(res.entrypoint).mode & 0o777;
    assert.equal(mode & 0o100, 0o100);
  });

  it("builds valid launchd plist and systemd unit manifests", () => {
    const plist = buildLaunchdPlist({
      nodeBin: "/opt/homebrew/bin/node",
      entrypoint: "/Users/alice/.agentnet/runtime/packages/daemon/bin/agentnetd.mjs",
      port: 4847,
      host: "0.0.0.0",
      agentnetHome: "/Users/alice/.agentnet",
      bindLan: true,
      noUi: true,
      tailscale: true,
      trustedTailnetUsers: ["you@example.com", "alice@tailnet.ts.net"],
      homeDir: "/Users/alice",
    });
    assert.match(plist, /com\.agentnet\.daemon/);
    assert.match(plist, /\/Users\/alice\/\.local\/bin/);
    assert.match(plist, /AGENTNET_TRUSTED_TAILNET_USERS/);
    const meta = parsePlistMeta(plist);
    assert.equal(meta.port, 4847);
    assert.equal(meta.host, "0.0.0.0");
    assert.equal(meta.agentnetHome, "/Users/alice/.agentnet");
    assert.equal(meta.bindLan, true);
    assert.equal(meta.noUi, true);
    assert.equal(meta.tailscale, true);
    assert.deepEqual(meta.trustedTailnetUsers, ["you@example.com", "alice@tailnet.ts.net"]);

    const unit = buildSystemdUnit({
      nodeBin: "/usr/bin/node",
      entrypoint: "/opt/agentnet/packages/daemon/bin/agentnetd.mjs",
      port: 4847,
      host: "127.0.0.1",
      agentnetHome: "/home/alice/.agentnet",
      tailscale: true,
      trustedTailnetUsers: ["you@example.com"],
      homeDir: "/home/alice",
    });
    assert.match(unit, /ExecStart=\/usr\/bin\/node \/opt\/agentnet\/packages\/daemon\/bin\/agentnetd\.mjs/);
    assert.match(unit, /AGENTNET_HOME=\/home\/alice\/\.agentnet/);
    assert.match(unit, /--tailscale/);
    assert.match(unit, /--trusted-tailnet-users "you@example\.com"/);
    assert.match(unit, /AGENTNET_TRUSTED_TAILNET_USERS=you@example\.com/);

    const parsedCli = parseServiceArgs([
      "install",
      "--port",
      "4847",
      "--tailscale",
      "--trusted-tailnet-users",
      "you@example.com,bob@tailnet.ts.net",
      "--stage-runtime",
    ]);
    assert.equal(parsedCli.sub, "install");
    assert.equal(parsedCli.tailscale, true);
    assert.deepEqual(parsedCli.trustedTailnetUsers, [
      "you@example.com",
      "bob@tailnet.ts.net",
    ]);
  });

  it("parses tailscale serve status URLs with secret-path proxy targets", () => {
    const sampleServe = [
      "https://my-node.tailnet.ts.net:3847 (tailnet only)",
      "|-- / proxy http://127.0.0.1:3847",
      "",
      "https://my-node.tailnet.ts.net (tailnet only)",
      "|-- / proxy http://127.0.0.1:8777",
      "",
      "https://my-node.tailnet.ts.net:4847 (tailnet only)",
      "|-- / proxy http://127.0.0.1:4847/_ts/0123456789abcdef0123456789abcdef",
    ].join("\n");

    assert.equal(parseTailscaleServeUrl(sampleServe, 4847), "https://my-node.tailnet.ts.net:4847");
    assert.equal(parseTailscaleServeUrl(sampleServe, 3847), "https://my-node.tailnet.ts.net:3847");
    assert.equal(parseTailscaleServeUrl(sampleServe, 8777), "https://my-node.tailnet.ts.net");
    assert.equal(parseTailscaleServeUrl(sampleServe, 484), null);
  });

  it("manages install/status/restart/uninstall lifecycles without touching live OS init", async (t) => {
    const tmp = makeTmpDir();
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const homeDir = path.join(tmp, "userhome");
    const agentnetHome = path.join(tmp, "agentnet-home");
    const calls = [];
    const execFn = (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === "launchctl" && args[0] === "print") return "com.agentnet.daemon";
      if (cmd === "systemctl" && args.includes("is-active")) return "active";
      return "";
    };
    const healthFn = async () => ({
      healthy: true,
      statusCode: 200,
      url: "http://127.0.0.1:4847",
      data: { ok: true, service: "agentnetd" },
    });

    const tailscaleStatusFn = () => ({
      available: true,
      tailscaleUrl: "https://my-node.tailnet.ts.net:4847",
    });

    const installed = await installDaemonService({
      platform: "darwin",
      homeDir,
      agentnetHome,
      port: 4847,
      noUi: true,
      tailscale: true,
      trustedTailnetUsers: ["you@example.com"],
      execFn,
      healthFn,
    });
    assert.equal(installed.ok, true);
    assert.equal(installed.tailscale, true);
    assert.deepEqual(installed.trustedTailnetUsers, ["you@example.com"]);
    assert.equal(fs.existsSync(installed.serviceFile), true);
    assert.ok(calls.some((c) => c[0] === "launchctl" && c[1] === "bootstrap"));

    const status = await getDaemonServiceStatus({
      platform: "darwin",
      homeDir,
      agentnetHome,
      execFn,
      healthFn,
      tailscaleStatusFn,
    });
    assert.equal(status.installed, true);
    assert.equal(status.running, true);
    assert.equal(status.noUi, true);
    assert.equal(status.tailscale, true);
    assert.deepEqual(status.trustedTailnetUsers, ["you@example.com"]);
    assert.equal(status.tailscaleUrl, "https://my-node.tailnet.ts.net:4847");

    const restarted = await restartDaemonService({
      platform: "darwin",
      homeDir,
      agentnetHome,
      execFn,
      healthFn,
      tailscaleStatusFn,
    });
    assert.equal(restarted.ok, true);
    assert.equal(restarted.tailscale, true);
    assert.deepEqual(restarted.trustedTailnetUsers, ["you@example.com"]);

    const removed = await uninstallDaemonService({
      platform: "darwin",
      homeDir,
      agentnetHome,
      execFn,
    });
    assert.equal(removed.ok, true);
    assert.equal(fs.existsSync(installed.serviceFile), false);
  });

  it("boots standalone createDaemonServer with --no-ui and passes probeDaemonHealth", async (t) => {
    const tmp = makeTmpDir();
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const daemon = await createDaemonServer({
      agentnetHome: path.join(tmp, "home"),
      port: 0,
      noUi: true,
    });
    t.after(() => daemon.close());

    const probe = await probeDaemonHealth({ host: "127.0.0.1", port: daemon.port });
    assert.equal(probe.healthy, true);
    assert.equal(probe.data.service, "agentnetd");
    assert.equal(probe.data.uiEnabled, false);

    const rootRes = await fetch(`${daemon.url}/`);
    assert.equal(rootRes.status, 404);
    const rootJson = await rootRes.json();
    assert.equal(rootJson.code, "UiDisabled");
  });
});
