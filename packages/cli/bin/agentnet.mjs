#!/usr/bin/env node

import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const AGENT_VERBS = new Set([
  "create",
  "ps",
  "list",
  "inspect",
  "start",
  "stop",
  "remove",
  "rm",
  "send",
  "reply",
  "logs",
  "browse",
  "publish",
  "unpublish",
  "published",
  "runner",
]);

const ROUTER_VERBS = new Set([
  "status",
  "identity",
  "peer",
  "upstream",
  "inbox",
  "watch",
  "ack",
  "blob-get",
  "gc",
  "dlq",
  "tenant",
]);

const V4_VERBS = new Set([
  "thread",
  "worker",
  "search",
  "recall",
  "speculative",
  "watchdog",
  "byom",
  "trigger",
  "overview",
  "approve",
]);

function printRootHelp() {
  console.log(`agentnet — Standalone AgentNet CLI (:4847, ~/.agentnet)

Usage:
  agentnet <command> [options]

Super Agents (All-in DSH Cordis Super Agents):
  agent <list|create|inspect|bg>  Manage first-class Super Agents (name + subdomain slug)
  create <id>            Register an isolated runner-backed agent (dsh | mock)
  ps                     List runner-backed agents
  inspect <id>           Inspect manifest, preset, model route, and storage
  start|stop <id>        Start (optionally --daemon) or stop runner
  remove <id> [--purge]  Remove Super Agent registration
  send --to <target>     Send message (direct | cap: | topic: | upstream)
  reply --to <target>    Reply to active message / trace
  logs <id> [--follow]   Tail or follow runner logs
  browse <url>           Browse URL inside Obscura Seatbelt sandbox
  publish|unpublish|published  Manage external pay-per-call capabilities
  runner --id <id>       Run isolated Layer 2 Runner directly

OAuth, Switchboard & Credentials Bridge:
  auth flows [--json]    List pi-ai OAuth, google-ai-ultra, deepseek-account, apiconnect flows
  auth login <provider>  Connect subscription OAuth or API key
  auth logout <provider> Revoke stored provider credential
  switchboard <status|set|probe|roles|remove>  Manage model providers, 16-tok probes & role slots

White-Box DSH Kernel & RefGraph:
  thread <list|show|subscribe|unsubscribe|takeover|resume>
  worker <create|list|inspect|context|steer|switch-model|hand|stop>
  search <query>         Full-text SQLite FTS5 + RefGraph session search
  recall <id> [--hops 2] [--expand-cas]
  speculative <run|list>
  watchdog <status|tick|ask>
  byom <register|list|remove|exec>
  trigger <agent_id> --text "<msg>" [--channel ...] [--thread <id>]
  overview <agent_id> | approve <agent_id> <approval_id> [--approve|--decline]

Router / Mesh / Governance:
  status | identity      Daemon router status and Ed25519 node identity
  peer <list|add|remove|ping|agents>
  upstream <show|set|clear>
  inbox | watch | ack    Inbox management and SSE watch stream
  blob-get | gc | dlq | tenant
  router <subcommand>    Explicit router namespace

Daemon & Dashboard:
  daemon <install|status|restart|logs|uninstall>
  ui [--port 4847] [--no-ui] [--bind-lan] [--open]
  capabilities [--json]
  doctor [--test]`);
}

async function runDoctor(args) {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const doctorPath = path.resolve(__dirname, "../../../scripts/doctor.mjs");
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [doctorPath, ...args], {
      stdio: "inherit",
      env: process.env,
    });
    child.on("exit", (code) => resolve(code ?? 1));
    child.on("error", (err) => {
      console.error(err.message);
      resolve(1);
    });
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];

  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    printRootHelp();
    process.exitCode = 0;
    return;
  }

  if (cmd === "agent") {
    const { runAgentCli } = await import("../src/agent-cli.mjs");
    process.exitCode = await runAgentCli(argv.slice(1), process.env, { agentNamespace: true });
    return;
  }

  if (AGENT_VERBS.has(cmd)) {
    const { runAgentCli } = await import("../src/agent-cli.mjs");
    process.exitCode = await runAgentCli(argv);
    return;
  }

  if (cmd === "router") {
    const rest = argv.slice(1);
    if (rest[0] === "logs") {
      const { runRouterCli } = await import("../src/router-cli.mjs");
      process.exitCode = await runRouterCli(rest);
      return;
    }
    const { runRouterCli } = await import("../src/router-cli.mjs");
    process.exitCode = await runRouterCli(rest);
    return;
  }

  if (ROUTER_VERBS.has(cmd)) {
    const { runRouterCli } = await import("../src/router-cli.mjs");
    process.exitCode = await runRouterCli(argv);
    return;
  }

  if (cmd === "auth") {
    const { runAuthCli } = await import("../src/auth-cli.mjs");
    process.exitCode = await runAuthCli(argv.slice(1));
    return;
  }

  if (cmd === "switchboard" || cmd === "models") {
    const { runSwitchboardCli } = await import("../src/switchboard-cli.mjs");
    process.exitCode = await runSwitchboardCli(argv.slice(1));
    return;
  }

  if (V4_VERBS.has(cmd)) {
    const { runV4Cli } = await import("../src/v4-cli.mjs");
    process.exitCode = await runV4Cli(argv);
    return;
  }

  if (cmd === "daemon") {
    const { runDaemonServiceCli } = await import("../../daemon/src/daemon-service.mjs");
    const res = await runDaemonServiceCli(argv.slice(1));
    process.exitCode = res?.ok === false ? 1 : 0;
    return;
  }

  if (cmd === "ui") {
    const { runDaemonCli } = await import("../../daemon/src/server.mjs");
    await runDaemonCli(argv.slice(1));
    return;
  }

  if (cmd === "capabilities") {
    const { runCapabilitiesCli } = await import("../src/capabilities.mjs");
    process.exitCode = await runCapabilitiesCli(argv.slice(1));
    return;
  }

  if (cmd === "doctor") {
    process.exitCode = await runDoctor(argv.slice(1));
    return;
  }

  console.error(`Unknown agentnet command: "${cmd}". Run \`agentnet --help\`.`);
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err?.stack || err?.message || String(err));
  process.exit(1);
});
