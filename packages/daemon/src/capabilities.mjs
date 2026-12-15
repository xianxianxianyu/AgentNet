import {
  DEFAULT_MODEL_ROUTES,
  DSH_ROLE_PRESETS,
  HAND_DRIVERS,
} from "../../protocol/src/index.mjs";
import {
  ACTIVE_PI_AI_OAUTH_PROVIDERS,
  UNSERVED_OAUTH_PROVIDERS,
} from "./agent/dsh-oauth-bridge.mjs";
import {
  detectAvailableCliDrivers,
  resolveCordisPatchPath,
  resolveDshInstallDir,
  SUPPORTED_CLI_DRIVERS,
} from "./agent/dsh-runtime.mjs";
import { resolveObscuraBinary } from "./agent/obscura-driver.mjs";
import {
  findBinary,
  LayerFsSandboxDriver,
  SUPPORTED_SANDBOX_DRIVERS,
} from "./agent/sandbox-driver.mjs";

export function getDaemonCapabilities(env = process.env) {
  const cliInfo = detectAvailableCliDrivers(env);
  const gitBin = findBinary("git", [], env);
  const obscuraBin = resolveObscuraBinary({ env });
  const layerfsBin = LayerFsSandboxDriver.detectBinary(null, env);
  const dshInstallDir = resolveDshInstallDir(env);
  const cordisPatchPath = resolveCordisPatchPath(env.AGENTNET_HOME || null);

  return {
    ok: true,
    architecture: "all-in-dsh-v1",
    cli_drivers: cliInfo,
    supported_cli_drivers: SUPPORTED_CLI_DRIVERS,
    dsh_runtime: {
      ready: Boolean(cliInfo.dsh?.ready),
      bin: cliInfo.dsh?.bin || null,
      version: cliInfo.dsh?.version || null,
      install_dir: dshInstallDir,
      cordis_profile: cordisPatchPath,
    },
    cordis_profile: cordisPatchPath,
    role_presets: [...DSH_ROLE_PRESETS],
    default_model_routes: structuredClone(DEFAULT_MODEL_ROUTES),
    oauth_providers: [...ACTIVE_PI_AI_OAUTH_PROVIDERS, "google-ai-ultra", "deepseek-account", "apiconnect"],
    unserved_oauth_providers: [...UNSERVED_OAUTH_PROVIDERS],
    hand_drivers: [...HAND_DRIVERS],
    sqlite_fts5: true,
    sandbox_drivers: SUPPORTED_SANDBOX_DRIVERS,
    sandbox_tools: {
      git: { ready: Boolean(gitBin), bin: gitBin || null },
      obscura: { ready: Boolean(obscuraBin), bin: obscuraBin || null },
      layerfs: { ready: Boolean(layerfsBin), bin: layerfsBin || null },
    },
  };
}
