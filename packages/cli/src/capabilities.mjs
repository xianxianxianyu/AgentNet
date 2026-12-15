import { DEFAULT_PORT, DELIVERY_MODES } from "../../protocol/src/index.mjs";
import { getDaemonCapabilities } from "../../daemon/src/capabilities.mjs";
import { emitJson, parseFlags } from "./http-client.mjs";

export function getCapabilitiesManifest() {
  const daemonCaps = getDaemonCapabilities();
  const cliInfo = daemonCaps.cli_drivers;

  const agentSubcommands = [
    "create",
    "ps",
    "inspect",
    "start",
    "stop",
    "remove",
    "send",
    "reply",
    "logs",
    "browse",
    "publish",
    "unpublish",
    "published",
    "runner",
  ];
  const routerSubcommands = [
    "status",
    "identity",
    "peer",
    "upstream",
    "inbox",
    "watch",
    "ack",
    "blob-get",
    "logs",
    "gc",
    "dlq",
    "tenant",
  ];

  return {
    ok: true,
    name: "agentnet",
    service: "com.agentnet.daemon",
    default_port: DEFAULT_PORT,
    protocol: {
      architecture: "all-in-dsh-v1",
      addressing: ["direct", "capability", "topic", "upstream", "subdomain"],
      delivery_modes: DELIVERY_MODES,
      cli_drivers: daemonCaps.supported_cli_drivers,
      role_presets: daemonCaps.role_presets,
      default_model_routes: daemonCaps.default_model_routes,
      oauth_providers: daemonCaps.oauth_providers,
      unserved_oauth_providers: daemonCaps.unserved_oauth_providers,
      hand_drivers: daemonCaps.hand_drivers,
      sandbox_drivers: daemonCaps.sandbox_drivers,
      browser_driver: "obscura",
      anti_distillation: ["tenant_ledger", "trace_scrubber", "ephemeral_session"],
      dsh_kernel: [
        "cordis_profile",
        "session_query_sqlite_fts5",
        "spill_policy_2048",
        "session_reference_grafting",
        "layerfs_hand_separation",
        "ref_graph",
        "semantic_watchdog",
        "dsh_exec_host_byom",
      ],
      network_ingress: ["localhost_uds", "tailnet_uds_whois", "lan_fail_closed", "origin_shield"],
    },
    runtime: {
      sandboxes: daemonCaps.sandbox_drivers,
      hand_drivers: daemonCaps.hand_drivers,
      cli_drivers: cliInfo,
      dsh_runtime: daemonCaps.dsh_runtime,
      sqlite_fts5: daemonCaps.sqlite_fts5,
      sandbox_tools: daemonCaps.sandbox_tools,
    },
    commands: {
      agent: { subcommands: agentSubcommands },
      auth: { subcommands: ["flows", "status", "login", "respond", "logout"] },
      router: { subcommands: routerSubcommands },
      top_level: [
        ...agentSubcommands,
        ...routerSubcommands,
        "auth",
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
        "daemon",
        "ui",
        "capabilities",
        "doctor",
      ],
    },
  };
}

export async function runCapabilitiesCli(argv = []) {
  const { flags } = parseFlags(argv, new Set(["json", "help"]));
  const caps = getCapabilitiesManifest();
  if (flags.json) {
    emitJson(caps);
  } else {
    console.log(`agentnet (${caps.service}, default :${caps.default_port})`);
    console.log(`CLI drivers: ${caps.protocol.cli_drivers.join(", ")}`);
    console.log(`Sandbox drivers: ${caps.protocol.sandbox_drivers.join(", ")}`);
    console.log(`Exchange modes: ${caps.protocol.addressing.join(", ")}`);
  }
  return 0;
}
