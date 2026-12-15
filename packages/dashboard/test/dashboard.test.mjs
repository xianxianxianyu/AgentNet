import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildDashboard } from "../build.mjs";
import { createDaemonServer } from "../../daemon/src/server.mjs";
import { fetchPage, resolveObscuraBinary } from "../../daemon/src/agent/obscura-driver.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(__dirname, "../dist");

function makeTmpDir(prefix = "an-dash-") {
  const base = fs.existsSync("/private/tmp") ? "/private/tmp" : os.tmpdir();
  return fs.mkdtempSync(path.join(base, prefix));
}

function parseEval(content) {
  let parsed = JSON.parse(String(content || "{}").trim());
  if (typeof parsed === "string") parsed = JSON.parse(parsed);
  return parsed;
}

describe("@agentnet/dashboard v4 Obsidian Pixel-Bento UI", () => {
  it("builds static dist/ with pixel-sprites.js, zero daemon/node imports and zero external CDN URLs", () => {
    const res = buildDashboard();
    assert.equal(res.ok, true);
    for (const file of ["index.html", "styles.css", "pixel-sprites.js", "app.js", "icon.svg"]) {
      assert.equal(fs.existsSync(path.join(DIST_DIR, file)), true, `missing dist/${file}`);
    }
    const html = fs.readFileSync(path.join(DIST_DIR, "index.html"), "utf8");
    const sprites = fs.readFileSync(path.join(DIST_DIR, "pixel-sprites.js"), "utf8");
    const js = fs.readFileSync(path.join(DIST_DIR, "app.js"), "utf8");
    assert.doesNotMatch(html, /manifest\.webmanifest|sw\.js|view-vaults|view-plugin/);
    assert.doesNotMatch(sprites, /packages\/daemon|node:|https?:\/\/(?!(?:127\.0\.0\.1|localhost))/);
    assert.doesNotMatch(js, /packages\/daemon|node:|https?:\/\/(?!(?:127\.0\.0\.1|localhost))/);
    assert.match(js, /TAILNET · 私网免密/);
    assert.match(js, /isTailnetAutoAuth/);
    assert.match(js, /localStorage/);
    assert.match(js, /\/api\/events\?token=/);
    assert.ok(html.includes('id="oauth-vault-modal"'));
    assert.ok(html.includes('id="worker-inspector-modal"'));
  });

  it("renders Snapzy Canvas (Inbox/Router/You + named Super Agents), LOCAL免密 auto-auth, Provenance Modal, Stage & Telemetry under Obscura Seatbelt", async (t) => {
    const tmp = makeTmpDir();
    const home = path.join(tmp, "home");
    const daemon = await createDaemonServer({
      agentnetHome: home,
      port: 0,
      noUi: false,
      dashboardDistDir: DIST_DIR,
    });
    t.after(async () => {
      await daemon.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${daemon.adminToken}`,
    };

    const pmRes = await fetch(`${daemon.url}/node/agents`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "产品助手",
        sa_id: "pm-helper",
        purpose: "产品需求评审与规划",
        capabilities: ["cap:product", "cap:prd"],
        routing_keywords: ["产品", "需求", "prd"],
        avatar_archetype: "cyber_coder",
      }),
    });
    assert.equal(pmRes.status, 201);

    for (const sample of [
      { title: "架构设计评审", text: "设计前端 Canvas UI 架构与代码重构方案", source_channel: "cli", dispatch_mode: "dry_run" },
      { title: "产品 PRD 评审", text: "请产品助手整理产品需求与 prd 优先级", source_channel: "github_pr", dispatch_mode: "dry_run" },
      { title: "深度调研分析", text: "请深度调研 Multi-OAuth 授权机制并写综述", source_channel: "cli", dispatch_mode: "dry_run" },
      { title: "产品优先级待拍板", text: "不确定选哪个方案，请店主拍板", source_channel: "main_chat", dispatch_mode: "dry_run" },
    ]) {
      const r = await fetch(`${daemon.url}/api/router/inbox`, {
        method: "POST",
        headers,
        body: JSON.stringify(sample),
      });
      assert.equal(r.status, 201);
    }

    const trigRes = await fetch(`${daemon.url}/api/agents/pm-helper/trigger`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        from: "owner",
        source_channel: "github_pr",
        thread_id: "pr:agentnet#114",
        text: "Review dashboard integration and validate speculative CoW path across all modules",
        payload: { mock_action: "e2e_mock", reply_text: "Verified PR #114 integration cleanly." },
      }),
    });
    assert.equal(trigRes.status, 200);

    const browserAct = await fetch(`${daemon.url}/api/agents/pm-helper/tool-activity`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        tool: "browser",
        active: true,
        title: "Scanning Obscura Web DOM",
        subtitle: "Auditing Bento telemetry",
        step_index: 2,
        step_total: 4,
        tokens_delta: 640,
      }),
    });
    assert.equal(browserAct.status, 200);

    const reqApproval = await fetch(`${daemon.url}/api/agents/pm-helper/approvals`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        tool: "layerfs",
        summary: "Promote verified CoW fix to PR #114",
        detail: "2 files touched; unit suite 100% passing",
      }),
    });
    assert.equal(reqApproval.status, 201);
    const { approval } = await reqApproval.json();

    for (const asset of ["/", "/styles.css", "/pixel-sprites.js", "/app.js", "/icon.svg"]) {
      const r = await fetch(`${daemon.url}${asset}`);
      assert.equal(r.status, 200, `Expected 200 for ${asset}`);
    }

    // Verify loopback same-origin auto-auth succeeds with zero Bearer token
    const zeroTokDrop = await fetch(`${daemon.url}/api/router/inbox`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-AgentNet-UI": "1",
        Origin: `http://127.0.0.1:${daemon.port}`,
        "Sec-Fetch-Site": "same-origin",
      },
      body: JSON.stringify({
        title: "Zero-token UI drop",
        text: "设计 UI 画布交互与代码重构",
        source_channel: "cli",
        dispatch_mode: "dry_run",
      }),
    });
    assert.equal(zeroTokDrop.status, 201);

    const obscuraBin = resolveObscuraBinary();
    assert.ok(obscuraBin, "obscura binary must exist on macOS host for Seatbelt E2E");

    // Pass 1: Verify default Canvas Board (LOCAL免密, Inbox/Router/You, SVG conduits, Super Agent names, Provenance Modal, Trace Tree, Stage & Telemetry)
    const evalPass1 = `(() => {
      const authPillText = document.getElementById('btn-an-unlock')?.textContent?.trim() || '';
      const popoverHidden = document.getElementById('an-unlock-popover')?.classList.contains('hidden');
      const storedToken = window.sessionStorage.getItem('agentnet.adminToken');
      const canvasModeActive = document.getElementById('btn-an-mode-canvas')?.classList.contains('active');
      const boardVisible = !document.getElementById('an-snapzy-board')?.classList.contains('hidden');
      const hasInboxHub = Boolean(document.getElementById('an-hub-inbox'));
      const hasRouterHub = Boolean(document.getElementById('an-hub-router'));
      const hasYouHub = Boolean(document.getElementById('an-hub-you'));
      const topConduitLines = document.querySelectorAll('#an-svg-in-router line, #an-svg-router-you line').length;
      const busPaths = document.querySelectorAll('#an-snapzy-bus-svg path').length;
      const busPorts = document.querySelectorAll('#an-snapzy-bus-svg circle').length;
      const laneTitles = Array.from(document.querySelectorAll('#an-snapzy-lanes .an-lane-title')).map((el) => el.textContent.trim());
      const laneVers = Array.from(document.querySelectorAll('#an-snapzy-lanes .an-lane-ver')).map((el) => el.textContent.trim());
      const youCount = Number(document.getElementById('an-you-count')?.textContent || '0');

      // Click first card in bottom lanes -> verify Provenance Modal opens with Why + Sorted by + Super Agent name
      const firstCard = document.querySelector('#an-snapzy-lanes .an-lane-card');
      firstCard?.click();
      const provOpen = !document.getElementById('provenance-modal')?.classList.contains('hidden');
      const provWhy = document.getElementById('prov-why')?.textContent?.trim() || '';
      const provSortedBy = document.getElementById('prov-sorted-by')?.textContent?.trim() || '';
      const provAgent = document.getElementById('prov-agent')?.textContent?.trim() || '';
      document.getElementById('btn-close-prov-modal')?.click();

      // Click pm-helper column header -> verify Right-Sidebar Pixel Identity Card updates with name & @slug
      document.querySelector('[data-select-lane="pm-helper"]')?.click();
      const overviewAfterPm = document.getElementById('an-overview-name')?.textContent?.trim() || '';
      const overviewSlugAfterPm = document.getElementById('an-overview-slug')?.textContent?.trim() || '';

      const cv = document.getElementById('an-overview-canvas');
      let nonZeroPx = 0;
      if (cv && cv.getContext) {
        const data = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
        for (let i = 3; i < data.length; i += 4) if (data[i] > 0) nonZeroPx++;
      }
      const combTicks = document.querySelectorAll('#an-comb-bar .an-comb-tick').length;
      const toolTiles = document.querySelectorAll('#an-tools-grid .an-tool-tile').length;
      const toolsGridText = document.getElementById('an-tools-grid')?.textContent || '';
      const toolIcons = document.querySelectorAll('#an-tools-grid .an-tool-icon').length;
      const toolSvgs = document.querySelectorAll('#an-tools-grid svg.an-tool-icon').length;
      const toolShields = document.querySelectorAll('#an-tools-grid svg.an-tool-shield').length;
      const toolTopLabels = document.querySelectorAll('#an-tools-grid .an-tool-top .an-tool-head .an-tool-label').length;
      const toolBottomStates = document.querySelectorAll('#an-tools-grid .an-tool-bottom .an-tool-state').length;
      const approvalVisible = !document.getElementById('an-approval-card')?.classList.contains('hidden');
      const approvalSummary = document.getElementById('an-approval-summary')?.textContent || '';
      const badgeBefore = document.getElementById('an-activity-badge')?.textContent || '';
      const hasWatchdog = Boolean(document.getElementById('an-watchdog-card'));
      const hasOrigin = Boolean(document.getElementById('an-origin-card'));

      // Sub-toggle Trace Tree
      document.getElementById('btn-an-canvas-tree')?.click();
      const canvasNodes = document.querySelectorAll('.an-tree-node').length;
      const canvasEdges = document.querySelectorAll('.an-tree-edge').length;

      // Switch to Stage
      document.getElementById('btn-an-mode-stage')?.click();
      const rosterCount = document.querySelectorAll('.an-agent-row').length;
      const stageTitle = document.getElementById('an-stage-title')?.textContent || '';
      const workerCards = document.querySelectorAll('.an-worker-card').length;
      const streamMsgs = document.querySelectorAll('.an-msg-bubble').length;

      // Switch to Telemetry
      document.getElementById('btn-an-mode-telemetry')?.click();
      const waffleCols = document.querySelectorAll('#an-waffle-chart .an-waffle-col').length;
      const dotRows = document.querySelectorAll('#an-dotmatrix-chart .an-dm-row').length;

      return JSON.stringify({
        errors: window.__agentnetErrors || [],
        authPillText,
        popoverHidden,
        storedToken,
        canvasModeActive,
        boardVisible,
        hasInboxHub,
        hasRouterHub,
        hasYouHub,
        topConduitLines,
        busPaths,
        busPorts,
        laneTitles,
        laneVers,
        youCount,
        provOpen,
        provWhy,
        provSortedBy,
        provAgent,
        overviewAfterPm,
        overviewSlugAfterPm,
        nonZeroPx,
        rosterCount,
        stageTitle,
        workerCards,
        streamMsgs,
        combTicks,
        toolTiles,
        toolsGridText,
        toolIcons,
        toolSvgs,
        toolShields,
        toolTopLabels,
        toolBottomStates,
        approvalVisible,
        approvalSummary,
        badgeBefore,
        hasWatchdog,
        hasOrigin,
        waffleCols,
        dotRows,
        canvasNodes,
        canvasEdges,
      });
    })()`;

    const visit1 = await fetchPage({
      agentId: "dash-e2e-1",
      agentnetHome: home,
      url: `${daemon.url}/`,
      evalJs: evalPass1,
      allowLocalPorts: [daemon.port],
      timeoutSec: 30,
    });
    assert.equal(visit1.ok, true, visit1.stderr);
    assert.equal(visit1.sandboxed, true);
    const p1 = parseEval(visit1.content);
    assert.deepEqual(p1.errors, [], `JS console errors pass1: ${JSON.stringify(p1.errors)}`);
    assert.equal(p1.authPillText, "LOCAL · 本机免密");
    assert.equal(p1.popoverHidden, true);
    assert.equal(p1.storedToken, null);
    assert.equal(p1.canvasModeActive, true);
    assert.equal(p1.boardVisible, true);
    assert.equal(p1.hasInboxHub, true);
    assert.equal(p1.hasRouterHub, true);
    assert.equal(p1.hasYouHub, true);
    assert.ok(p1.topConduitLines >= 2);
    assert.ok(p1.busPaths >= 2);
    assert.ok(p1.busPorts >= 3);
    assert.deepEqual(p1.laneTitles, ["小鱼", "Researcher", "产品助手"]);
    assert.deepEqual(p1.laneVers, ["@xiaoyu", "@researcher", "@pm-helper"]);
    for (const legacyTitle of ["AGY", "CODEX", "DSH"]) {
      assert.equal(p1.laneTitles.includes(legacyTitle), false, `Unexpected legacy swimlane ${legacyTitle}`);
    }
    assert.ok(p1.youCount >= 1);
    assert.equal(p1.provOpen, true);
    assert.ok(p1.provWhy.length > 0);
    assert.ok(p1.provSortedBy.length > 0);
    assert.ok(p1.provAgent.length > 0);
    assert.equal(p1.overviewAfterPm, "产品助手");
    assert.equal(p1.overviewSlugAfterPm, "@pm-helper");
    assert.ok(p1.nonZeroPx > 100, `Expected drawn 64x64 sprite pixels, got ${p1.nonZeroPx}`);
    assert.equal(p1.rosterCount, 3);
    assert.equal(p1.stageTitle, "产品助手");
    assert.ok(p1.workerCards >= 1);
    assert.ok(p1.streamMsgs >= 1);
    assert.equal(p1.combTicks, 60);
    assert.equal(p1.toolTiles, 6);
    assert.doesNotMatch(p1.toolsGridText, /\b(globe|mail|spark|layers|card)\b/i);
    assert.equal(p1.toolIcons, 6);
    assert.equal(p1.toolSvgs, 5);
    assert.equal(p1.toolShields, 2);
    assert.equal(p1.toolTopLabels, 6);
    assert.equal(p1.toolBottomStates, 6);
    assert.equal(p1.approvalVisible, true);
    assert.match(p1.approvalSummary, /Promote verified CoW fix/);
    assert.equal(p1.badgeBefore, "NEEDS APPROVAL");
    assert.equal(p1.hasWatchdog, true);
    assert.equal(p1.hasOrigin, true);
    assert.equal(p1.waffleCols, 4);
    assert.equal(p1.dotRows, 4);
    assert.ok(p1.canvasNodes >= 2);
    assert.ok(p1.canvasEdges >= 1);

    // Pass 2: Approve gate & toggle Pause -> verify live DOM renders PAUSED + Safety Orange Resume button cleanly
    const resolveRes = await fetch(
      `${daemon.url}/api/agents/pm-helper/approvals/${approval.approval_id}/resolve`,
      { method: "POST", headers, body: JSON.stringify({ decision: "approve" }) },
    );
    assert.equal(resolveRes.status, 200);

    const pauseRes = await fetch(`${daemon.url}/api/agents/pm-helper/pause-wake`, {
      method: "POST",
      headers,
      body: JSON.stringify({ paused: true }),
    });
    assert.equal(pauseRes.status, 200);

    const evalPass2 = `(() => {
      document.querySelector('[data-select-lane="pm-helper"]')?.click();
      const approvalHidden = document.getElementById('an-approval-card')?.classList.contains('hidden');
      const badgeText = document.getElementById('an-activity-badge')?.textContent || '';
      const hasResumeBtn = document.getElementById('an-pause-btn')?.classList.contains('resume');
      const footerText = document.getElementById('an-footer-live')?.textContent || '';
      return JSON.stringify({
        errors: window.__agentnetErrors || [],
        approvalHidden,
        badgeText,
        hasResumeBtn,
        footerText,
      });
    })()`;

    const visit2 = await fetchPage({
      agentId: "dash-e2e-2",
      agentnetHome: home,
      url: `${daemon.url}/#/agentnet`,
      evalJs: evalPass2,
      allowLocalPorts: [daemon.port],
      timeoutSec: 30,
    });
    assert.equal(visit2.ok, true, visit2.stderr);
    const p2 = parseEval(visit2.content);
    assert.deepEqual(p2.errors, [], `JS console errors pass2: ${JSON.stringify(p2.errors)}`);
    assert.equal(p2.approvalHidden, true);
    assert.equal(p2.badgeText, "PAUSED");
    assert.equal(p2.hasResumeBtn, true);
    assert.match(p2.footerText, /PAUSED/);
  });

  it("renders Multi-Super-Agent Node Global View from /node/agents & 3-Layer BG Truth Card in Cockpit without altering OAuth Vault UI", async (t) => {
    const obscuraBin = resolveObscuraBinary();
    if (!obscuraBin) {
      t.skip("Obscura headless browser binary not installed");
      return;
    }

    const tmp = makeTmpDir("an-dash-v12-");
    const home = path.join(tmp, "home");
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, "app.mjs"), "export const ok = true;\n", "utf8");
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const daemon = await createDaemonServer({ agentnetHome: home, port: 0 });
    t.after(() => daemon.close());

    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${daemon.adminToken}`,
    };

    const longTask = `Verify xiaoyu multi-Super-Agent Cockpit rendering & BG Truth persistence :: ${"Y".repeat(120)}`;
    const trig = await fetch(`${daemon.url}/agents/xiaoyu/v1/triggers`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        thread_id: "dash_v12_th",
        text: longTask,
        base_dir: repo,
        write_files: [{ path: "hello.txt", content: "world\n" }],
        verify_cmd: 'node -e "process.exit(0)"',
        constraints: ["never modify .env"],
      }),
    });
    assert.equal(trig.status, 200);

    const evalV12 = `(() => {
      const laneTitles = Array.from(document.querySelectorAll('#an-snapzy-lanes .an-lane-title')).map((el) => el.textContent.trim());
      const badgeTexts = Array.from(document.querySelectorAll('#an-snapzy-lanes .an-model-badge')).map((el) => el.textContent.trim());
      document.querySelector('[data-select-lane="xiaoyu"]')?.click();
      document.getElementById('btn-an-mode-stage')?.click();
      const stageTitle = document.getElementById('an-stage-title')?.textContent || '';
      const stageSub = document.getElementById('an-stage-sub')?.textContent || '';
      const bgBadge = document.getElementById('an-bg-epoch-badge')?.textContent || '';
      const bgDeltasText = document.getElementById('an-bg-deltas-list')?.textContent || '';
      const bgSpillCount = document.querySelectorAll('#an-bg-spills-row [data-bg-spill]').length;
      const hasOAuthModal = Boolean(document.getElementById('oauth-vault-modal'));
      const workerCardsText = document.getElementById('an-worker-pool-grid')?.textContent || '';
      return JSON.stringify({
        errors: window.__agentnetErrors || [],
        laneTitles,
        badgeTexts,
        stageTitle,
        stageSub,
        bgBadge,
        bgDeltasText,
        bgSpillCount,
        hasOAuthModal,
        workerCardsText,
      });
    })()`;

    const visit = await fetchPage({
      agentId: "dash-e2e-v12",
      agentnetHome: home,
      url: `${daemon.url}/`,
      evalJs: evalV12,
      allowLocalPorts: [daemon.port],
      timeoutSec: 30,
    });
    assert.equal(visit.ok, true, visit.stderr);
    const out = parseEval(visit.content);
    assert.deepEqual(out.errors, [], `JS console errors v1.2: ${JSON.stringify(out.errors)}`);
    assert.ok(out.laneTitles.includes("小鱼"), `Expected 小鱼 lane in ${JSON.stringify(out.laneTitles)}`);
    assert.ok(out.laneTitles.includes("Researcher"), `Expected Researcher lane in ${JSON.stringify(out.laneTitles)}`);
    assert.ok(out.badgeTexts.some((t) => /Lead:\s*deepseek-v4-pro/.test(t)), "Expected read-only Lead badge");
    assert.ok(out.badgeTexts.some((t) => /Partner:\s*deepseek-flash/.test(t)), "Expected read-only Partner badge");
    assert.ok(out.badgeTexts.some((t) => /BG v1 \(\+1\)/.test(t)), "Expected BG v1 (+1) badge");
    assert.equal(out.stageTitle, "小鱼");
    assert.match(out.stageSub, /Lead:deepseek-v4-pro/);
    assert.match(out.bgBadge, /Epoch v1 · \+1 deltas/);
    assert.match(out.bgDeltasText, /never modify \.env/);
    assert.ok(out.bgSpillCount >= 1, "Expected clickable SpillLocator chip in BG Truth card");
    assert.equal(out.hasOAuthModal, true);
    assert.match(out.workerCardsText, /#1/);
  });

  it("drives Switchboard Bento modal and failed-probe one-click protocol switch (#btn-sb-fix-api) with 0 JS errors under Obscura CDP", async (t) => {
    const obscuraBin = resolveObscuraBinary();
    if (!obscuraBin) {
      t.skip("Obscura headless browser binary not installed");
      return;
    }

    const tmp = makeTmpDir("an-dash-sb-");
    const home = path.join(tmp, "home");
    const dshHome = path.join(tmp, "dsh-home");
    const repo = path.join(tmp, "repo");
    const storageDir = path.join(tmp, "obscura-storage");
    const readyFile = path.join(tmp, "obscura-ready.json");
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(storageDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(repo, "app.mjs"), "export const ok = true;\n", "utf8");

    const mockServer = http.createServer((req, res) => {
      if (req.url === "/chat-only/v1/responses") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "responses endpoint not supported" } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
    const mockPort = mockServer.address().port;

    const daemon = await createDaemonServer({
      agentnetHome: home,
      dshHome,
      port: 0,
      noUi: false,
      dashboardDistDir: DIST_DIR,
    });

    let ws = null;
    let obscuraProc = null;
    t.after(async () => {
      try { ws?.close(); } catch {}
      if (obscuraProc && obscuraProc.exitCode === null) {
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            try { obscuraProc.kill("SIGKILL"); } catch {}
            resolve();
          }, 800);
          timer.unref?.();
          obscuraProc.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
          try { obscuraProc.kill("SIGTERM"); } catch { resolve(); }
        });
      }
      await daemon.close();
      await new Promise((resolve) => mockServer.close(resolve));
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${daemon.adminToken}`,
    };
    const trig = await fetch(`${daemon.url}/agents/xiaoyu/v1/triggers`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        thread_id: "dash_sb_th",
        text: "Seed xiaoyu multi-agent swimlane & BG truth",
        base_dir: repo,
        write_files: [{ path: "seeded.txt", content: "ok\n" }],
        verify_cmd: 'node -e "process.exit(0)"',
        constraints: ["never touch secrets.env"],
      }),
    });
    assert.equal(trig.status, 200);

    obscuraProc = spawn(
      obscuraBin,
      [
        "serve",
        "--port",
        "0",
        "--allow-private-network",
        "--storage-dir",
        storageDir,
        "--ready-file",
        readyFile,
        "--quiet",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    for (let i = 0; i < 100 && !fs.existsSync(readyFile); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(fs.existsSync(readyFile), true, "Expected obscura serve ready file");
    const info = JSON.parse(fs.readFileSync(readyFile, "utf8").trim());

    ws = new WebSocket(`ws://${info.host}:${info.port}${info.websocket_path}`);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = reject;
    });
    let seq = 1;
    const rpc = (method, params = {}, sessionId = undefined) =>
      new Promise((resolve, reject) => {
        const id = seq++;
        const onMsg = (ev) => {
          const msg = JSON.parse(ev.data);
          if (msg.id === id) {
            ws.removeEventListener("message", onMsg);
            if (msg.error) reject(new Error(JSON.stringify(msg.error)));
            else resolve(msg.result);
          }
        };
        ws.addEventListener("message", onMsg);
        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });

    const { targetId } = await rpc("Target.createTarget", { url: `${daemon.url}/` });
    const { sessionId } = await rpc("Target.attachToTarget", { targetId, flatten: true });

    const expr = `(async () => {
      const waitFor = async (fn, ms = 5000) => {
        const deadline = Date.now() + ms;
        while (Date.now() < deadline) {
          const val = fn();
          if (val) return val;
          await new Promise((r) => setTimeout(r, 30));
        }
        return fn();
      };

      await waitFor(() => document.querySelectorAll('#an-snapzy-lanes .an-lane-title').length >= 2);
      const laneTitles = Array.from(document.querySelectorAll('#an-snapzy-lanes .an-lane-title')).map((el) => el.textContent.trim());

      document.querySelector('[data-select-lane="xiaoyu"]')?.click();
      document.getElementById('btn-an-mode-stage')?.click();
      const bgBadge = document.getElementById('an-bg-epoch-badge')?.textContent?.trim() || '';

      document.getElementById('btn-an-oauth-vault')?.click();
      await waitFor(() => document.querySelectorAll('#sb-roles-grid [data-sb-role]').length === 3);

      document.getElementById('btn-sb-add-provider')?.click();
      document.getElementById('sb-ed-name').value = 'Chat Only Relay';
      document.getElementById('sb-ed-baseurl').value = 'http://127.0.0.1:${mockPort}/chat-only/v1';
      document.getElementById('sb-ed-apikey').value = 'sk-ui-probe-1234567890';

      document.getElementById('btn-sb-probe-draft')?.click();
      const bannerEl = await waitFor(() => {
        const b = document.getElementById('sb-editor-probe-result');
        return b && !b.classList.contains('hidden') ? b : null;
      });

      const bannerText = bannerEl?.textContent?.trim() || '';
      const bannerHasErr = Boolean(bannerEl?.classList.contains('err'));
      const fixBtn = document.getElementById('btn-sb-fix-api');
      const hasFixBtn = Boolean(fixBtn);
      fixBtn?.click();

      const apiEl = document.getElementById('sb-ed-api');
      return JSON.stringify({
        errors: window.__agentnetErrors || [],
        laneTitles,
        bgBadge,
        bannerText,
        bannerHasErr,
        hasFixBtn,
        apiAfterFix: apiEl?.value || '',
        apiDisabledAfterFix: Boolean(apiEl?.disabled),
      });
    })()`;

    const cdpOut = await rpc(
      "Runtime.evaluate",
      {
        expression: expr,
        awaitPromise: true,
        returnByValue: true,
      },
      sessionId,
    );
    const out = parseEval(cdpOut?.result?.value || "{}");
    assert.deepEqual(out.errors, [], `JS console errors in Switchboard CDP flow: ${JSON.stringify(out.errors)}`);
    assert.ok(out.laneTitles.includes("小鱼"), `Expected 小鱼 in ${JSON.stringify(out.laneTitles)}`);
    assert.ok(out.laneTitles.includes("Researcher"), `Expected Researcher in ${JSON.stringify(out.laneTitles)}`);
    assert.match(out.bgBadge, /Epoch v1 · \+1 deltas/);
    assert.equal(out.bannerHasErr, true);
    assert.match(out.bannerText, /openai-completions/);
    assert.doesNotMatch(out.bannerText, /HTTP 200/);
    assert.equal(out.hasFixBtn, true);
    assert.equal(out.apiAfterFix, "openai-completions");
    assert.equal(out.apiDisabledAfterFix, false);
  });

  it("opens + 新建 Super Agent modal, creates a named Super Agent, renders its name in Snapzy swimlanes & sidebar, and excludes AGY/CODEX/DSH under Obscura CDP", async (t) => {
    const obscuraBin = resolveObscuraBinary();
    if (!obscuraBin) {
      t.skip("Obscura headless browser binary not installed");
      return;
    }

    const tmp = makeTmpDir("an-dash-create-sa-");
    const home = path.join(tmp, "home");
    const storageDir = path.join(tmp, "obscura-storage");
    const readyFile = path.join(tmp, "obscura-ready.json");
    fs.mkdirSync(storageDir, { recursive: true, mode: 0o700 });

    const daemon = await createDaemonServer({
      agentnetHome: home,
      port: 0,
      noUi: false,
      dashboardDistDir: DIST_DIR,
    });

    let ws = null;
    let obscuraProc = null;
    t.after(async () => {
      try { ws?.close(); } catch {}
      if (obscuraProc && obscuraProc.exitCode === null) {
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            try { obscuraProc.kill("SIGKILL"); } catch {}
            resolve();
          }, 800);
          timer.unref?.();
          obscuraProc.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
          try { obscuraProc.kill("SIGTERM"); } catch { resolve(); }
        });
      }
      await daemon.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    obscuraProc = spawn(
      obscuraBin,
      [
        "serve",
        "--port",
        "0",
        "--allow-private-network",
        "--storage-dir",
        storageDir,
        "--ready-file",
        readyFile,
        "--quiet",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    for (let i = 0; i < 100 && !fs.existsSync(readyFile); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(fs.existsSync(readyFile), true, "Expected obscura serve ready file");
    const info = JSON.parse(fs.readFileSync(readyFile, "utf8").trim());

    ws = new WebSocket(`ws://${info.host}:${info.port}${info.websocket_path}`);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = reject;
    });
    let seq = 1;
    const rpc = (method, params = {}, sessionId = undefined) =>
      new Promise((resolve, reject) => {
        const id = seq++;
        const onMsg = (ev) => {
          const msg = JSON.parse(ev.data);
          if (msg.id === id) {
            ws.removeEventListener("message", onMsg);
            if (msg.error) reject(new Error(JSON.stringify(msg.error)));
            else resolve(msg.result);
          }
        };
        ws.addEventListener("message", onMsg);
        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });

    const { targetId } = await rpc("Target.createTarget", { url: `${daemon.url}/` });
    const { sessionId } = await rpc("Target.attachToTarget", { targetId, flatten: true });

    const expr = `(async () => {
      const waitFor = async (fn, ms = 5000) => {
        const deadline = Date.now() + ms;
        while (Date.now() < deadline) {
          const val = fn();
          if (val) return val;
          await new Promise((r) => setTimeout(r, 30));
        }
        return fn();
      };

      await waitFor(() => document.querySelectorAll('#an-snapzy-lanes .an-lane-title').length >= 2);
      const hasImportLocalBtn = Boolean(document.getElementById('btn-an-import-local'));
      document.getElementById('btn-an-canvas-new-agent')?.click();

      const modalOpen = await waitFor(() => !document.getElementById('create-agent-modal')?.classList.contains('hidden'));
      const nameInput = document.getElementById('new-agent-name');
      const idInput = document.getElementById('new-agent-id');

      // Verify ASCII auto-slug preview first
      nameInput.value = 'Architecture Bot';
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
      const autoSlug = idInput.value;

      // Fill Chinese Super Agent name + explicit sa_id slug
      nameInput.value = '论文助手';
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
      idInput.value = 'paper-helper';
      idInput.dispatchEvent(new Event('input', { bubbles: true }));
      const previewText = document.getElementById('new-agent-subdomain-preview')?.textContent?.trim() || '';
      document.getElementById('new-agent-role').value = '论文检索与综述写作';
      document.getElementById('new-agent-caps').value = 'cap:paper,cap:survey';

      document.getElementById('btn-submit-create-agent')?.click();

      const createdLane = await waitFor(() => document.querySelector('[data-select-lane="paper-helper"]'));
      const modalClosed = document.getElementById('create-agent-modal')?.classList.contains('hidden');
      const laneTitles = Array.from(document.querySelectorAll('#an-snapzy-lanes .an-lane-title')).map((el) => el.textContent.trim());
      const sidebarNames = Array.from(document.querySelectorAll('#an-sidebar-list .an-agent-name')).map((el) => el.textContent.trim());
      const sidebarSlugs = Array.from(document.querySelectorAll('#an-sidebar-list .an-agent-slug')).map((el) => el.textContent.trim());
      const stageTitle = document.getElementById('an-stage-title')?.textContent?.trim() || '';
      const overviewName = document.getElementById('an-overview-name')?.textContent?.trim() || '';
      const overviewSlug = document.getElementById('an-overview-slug')?.textContent?.trim() || '';

      return JSON.stringify({
        errors: window.__agentnetErrors || [],
        hasImportLocalBtn,
        modalOpen,
        autoSlug,
        previewText,
        createdLane: Boolean(createdLane),
        modalClosed,
        laneTitles,
        sidebarNames,
        sidebarSlugs,
        stageTitle,
        overviewName,
        overviewSlug,
      });
    })()`;

    const cdpOut = await rpc(
      "Runtime.evaluate",
      {
        expression: expr,
        awaitPromise: true,
        returnByValue: true,
      },
      sessionId,
    );
    const out = parseEval(cdpOut?.result?.value || "{}");
    assert.deepEqual(out.errors, [], `JS console errors in Create Super Agent CDP flow: ${JSON.stringify(out.errors)}`);
    assert.equal(out.hasImportLocalBtn, false);
    assert.equal(out.modalOpen, true);
    assert.equal(out.autoSlug, "architecture-bot");
    assert.equal(out.previewText, "paper-helper.agents.example.com");
    assert.equal(out.createdLane, true);
    assert.equal(out.modalClosed, true);
    assert.deepEqual(out.laneTitles, ["小鱼", "Researcher", "论文助手"]);
    for (const legacyTitle of ["AGY", "CODEX", "DSH"]) {
      assert.equal(out.laneTitles.includes(legacyTitle), false, `Unexpected legacy swimlane ${legacyTitle}`);
    }
    assert.ok(out.sidebarNames.includes("论文助手"));
    assert.ok(out.sidebarSlugs.includes("@paper-helper"));
    assert.equal(out.stageTitle, "论文助手");
    assert.equal(out.overviewName, "论文助手");
    assert.equal(out.overviewSlug, "@paper-helper");
  });
});
