import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  maskCredentialSecret,
  validateApiKeyFormat,
} from "../../protocol/src/index.mjs";
import {
  buildDshArgs,
  buildDshSdkArgs,
  resolveDshBinary,
  resolveProviderPatchPath,
} from "../src/agent/dsh-runtime.mjs";
import { createDaemonServer } from "../src/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const CLI_BIN = path.join(REPO_ROOT, "packages", "cli", "bin", "agentnet.mjs");

function makeTmpBase() {
  return existsSync("/private/tmp") ? "/private/tmp" : os.tmpdir();
}

function runCliAsync(args, env = {}, { timeoutMs = 10_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_BIN, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ status: -1, stdout, stderr: `${stderr}\nCLI timed out` });
    }, timeoutMs);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ status: code ?? 1, stdout, stderr });
    });
  });
}

async function apiJson(url, { method = "GET", token = "", body = undefined } = {}) {
  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(url, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const raw = await res.text();
  let data = {};
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    data = { raw };
  }
  return { status: res.status, data, raw };
}

async function startMockUpstream(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    let bodyJson = null;
    try {
      bodyJson = bodyText ? JSON.parse(bodyText) : null;
    } catch {}
    requests.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: bodyJson,
    });
    await handler(req, res, bodyJson);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

describe("AgentNet Unified Model & Key Switchboard", () => {
  it("dual-writes .credentials.yaml (0600) & secret-free Cordis patch, validates with DSH & preserves unrelated secrets", async (t) => {
    const tmp = await mkdtemp(path.join(makeTmpBase(), "an-sb-dual-"));
    const agentnetHome = path.join(tmp, "agentnet");
    const dshHome = path.join(tmp, "dsh-home");
    await mkdir(dshHome, { recursive: true, mode: 0o700 });

    const existingCreds = [
      "version: 1",
      "refs:",
      "  DEEPSEEK_API_KEY: sk-ds-existing-1234567890abcdef",
      "records:",
      "  llm-pi-ai/anthropic:",
      "    kind: grant",
      "    payload:",
      "      type: oauth",
      "      access: oat_preserved_grant_token_999",
      "      refresh: ort_preserved_refresh_999",
      "      expires: 1999999999999",
      "",
    ].join("\n");
    const credsPath = path.join(dshHome, ".credentials.yaml");
    await writeFile(credsPath, existingCreds, { encoding: "utf8", mode: 0o600 });
    await chmod(credsPath, 0o600);

    const daemon = await createDaemonServer({ agentnetHome, dshHome, port: 0, noUi: true });
    t.after(async () => {
      await daemon.close();
      await rm(tmp, { recursive: true, force: true });
    });

    const token = daemon.adminToken;
    const rawRelaySecret = "sk-relay-secret-abcdef123456";
    const putRes = await apiJson(`${daemon.url}/api/settings/providers/codex-relay`, {
      method: "PUT",
      token,
      body: {
        displayName: "Codex Relay Primary",
        preset: "codex-relay",
        api: "openai-responses",
        baseURL: "http://127.0.0.1:19999/v1/",
        apiKey: `  ${rawRelaySecret}  `,
        headers: { "X-Relay-Client": "agentnet-test" },
      },
    });
    assert.equal(putRes.status, 200, JSON.stringify(putRes.data));
    assert.equal(putRes.data.provider.id, "codex-relay");
    assert.equal(putRes.data.provider.baseURL, "http://127.0.0.1:19999/v1");
    assert.equal(putRes.data.provider.apiKeyEnv, "AGENTNET_PROVIDER_CODEX_RELAY_API_KEY");
    assert.equal(putRes.data.provider.credential.configured, true);
    assert.equal(putRes.data.provider.credential.source, "file");
    assert.ok(!putRes.raw.includes(rawRelaySecret), "HTTP response must never leak raw secret");
    assert.ok(!putRes.raw.includes("sk-ds-existing"), "HTTP response must never leak existing secret");

    const st = await stat(credsPath);
    assert.equal(st.mode & 0o777, 0o600);
    const credsText = await readFile(credsPath, "utf8");
    assert.match(credsText, /DEEPSEEK_API_KEY:\s*sk-ds-existing-1234567890abcdef/);
    assert.match(credsText, /AGENTNET_PROVIDER_CODEX_RELAY_API_KEY:\s*sk-relay-secret-abcdef123456/);
    assert.match(credsText, /oat_preserved_grant_token_999/);

    const patchPath = path.join(dshHome, "agentnet-providers.patch.yml");
    const metaPath = path.join(dshHome, "agentnet-switchboard.meta.json");
    const patchText = await readFile(patchPath, "utf8");
    const metaText = await readFile(metaPath, "utf8");
    assert.ok(!patchText.includes(rawRelaySecret));
    assert.ok(!metaText.includes(rawRelaySecret));

    // Validate against real DSH --dump-config in isolated DSH_HOME
    const dshBin = resolveDshBinary();
    assert.ok(dshBin, "Expected dsh binary installed");
    const dumpRes = spawnSync(
      dshBin,
      [
        "--profile",
        "sdk-preset",
        "--patch",
        path.join(REPO_ROOT, "profiles", "agentnet", "cordis.patch.yml"),
        "--patch",
        patchPath,
        "--dump-config",
      ],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 15_000, env: { ...process.env, DSH_HOME: dshHome } },
    );
    assert.equal(dumpRes.status, 0, dumpRes.stderr || dumpRes.stdout);
    assert.match(dumpRes.stdout, /codex-relay/);
    assert.match(dumpRes.stdout, /gpt-6\.3-astra/);
    assert.match(dumpRes.stdout, /modelSelection:\s*true/);

    // Validate with @deepseek-ai/dsh-llm-pi-ai Config schema directly
    const piAiMod = await import(
      pathToFileURL("/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js").href
    );
    const viewRes = await apiJson(`${daemon.url}/api/settings/switchboard`, { token });
    assert.equal(viewRes.status, 200);
    assert.ok(!viewRes.raw.includes(rawRelaySecret));
    const p = viewRes.data.providers.find((x) => x.id === "codex-relay");
    assert.doesNotThrow(() => {
      piAiMod.Config({
        providers: {
          "codex-relay": {
            displayName: p.displayName,
            api: p.api,
            baseURL: p.baseURL,
            apiKeyEnv: p.apiKeyEnv,
            models: p.models,
            headers: p.headers,
          },
        },
      });
    });

    // Editing with blank apiKey preserves stored secret in .credentials.yaml
    const editBlank = await apiJson(`${daemon.url}/api/settings/providers/codex-relay`, {
      method: "PUT",
      token,
      body: { displayName: "Codex Relay Renamed", apiKey: "", expectedRevision: viewRes.data.revision },
    });
    assert.equal(editBlank.status, 200);
    assert.equal(editBlank.data.provider.credential.configured, true);
    assert.match(await readFile(credsPath, "utf8"), /sk-relay-secret-abcdef123456/);
  });

  it("enforces key hygiene, masking, revision conflict, ProviderInUse lock, safe cleanup & owner auth", async (t) => {
    assert.equal(maskCredentialSecret("sk-12345"), "••••••••");
    const rawLong = "sk-proj-secret1234567890abcd";
    const longMask = maskCredentialSecret(rawLong);
    assert.equal(longMask.length, rawLong.length);
    assert.ok(longMask.startsWith("sk-proj-") && longMask.endsWith("abcd") && longMask.includes("••••••••"));
    assert.ok(!longMask.includes("secret1234567890"));
    assert.equal(validateApiKeyFormat("ENV=sk-123").ok, false);
    assert.equal(validateApiKeyFormat('"sk-123456"').ok, false);
    assert.equal(validateApiKeyFormat("'sk-123456'").ok, false);
    assert.equal(validateApiKeyFormat("sk-bad key").ok, false);

    const tmp = await mkdtemp(path.join(makeTmpBase(), "an-sb-lock-"));
    const agentnetHome = path.join(tmp, "agentnet");
    const dshHome = path.join(tmp, "dsh-home");
    const daemon = await createDaemonServer({ agentnetHome, dshHome, port: 0, noUi: true });
    t.after(async () => {
      await daemon.close();
      await rm(tmp, { recursive: true, force: true });
    });

    const token = daemon.adminToken;

    // Auth guard: unauthenticated rejected (401), tenant token rejected (403)
    const unauth = await apiJson(`${daemon.url}/api/settings/switchboard`);
    assert.equal(unauth.status, 401);
    const tenRes = await apiJson(`${daemon.url}/api/router/tenants`, {
      method: "POST",
      token,
      body: { tenant_id: "sb-tenant", credits: 10 },
    });
    const tenBlocked = await apiJson(`${daemon.url}/api/settings/switchboard`, { token: tenRes.data.token });
    assert.equal(tenBlocked.status, 403);
    assert.equal(tenBlocked.data.code, "TenantScopeForbidden");

    // Reject bad keys without echoing secret
    for (const badKey of ["OPENAI_API_KEY=sk-secret999", '"sk-secret999"', "'sk-secret999'", "sk-中文999", "sk-has space"]) {
      const badRes = await apiJson(`${daemon.url}/api/settings/providers/bad-p`, {
        method: "PUT",
        token,
        body: { preset: "openai-chat-relay", baseURL: "http://127.0.0.1:9000/v1", apiKey: badKey },
      });
      assert.equal(badRes.status, 400);
      assert.equal(badRes.data.code, "InvalidApiKey");
      assert.ok(!badRes.raw.includes("sk-secret999"));
    }

    // Reject openai-codex-responses on API relay
    const badProto = await apiJson(`${daemon.url}/api/settings/providers/bad-proto`, {
      method: "PUT",
      token,
      body: { api: "openai-codex-responses", baseURL: "http://127.0.0.1:9000/v1", models: [{ id: "m1" }] },
    });
    assert.equal(badProto.status, 400);
    assert.equal(badProto.data.code, "InvalidProviderProfile");

    // Save deepseek-official (shared DEEPSEEK_API_KEY) + custom relay
    const dsPut = await apiJson(`${daemon.url}/api/settings/providers/ds-main`, {
      method: "PUT",
      token,
      body: { preset: "deepseek-official", apiKey: "sk-ds-shared-1234567890" },
    });
    assert.equal(dsPut.status, 200);
    const relayPut = await apiJson(`${daemon.url}/api/settings/providers/relay-one`, {
      method: "PUT",
      token,
      body: { preset: "codex-relay", baseURL: "http://127.0.0.1:9001/v1", apiKey: "sk-relay-one-1234567890" },
    });
    assert.equal(relayPut.status, 200);
    const rev = relayPut.data.revision;

    // Optimistic expectedRevision mismatch -> 409 RevisionConflict
    const stalePut = await apiJson(`${daemon.url}/api/settings/providers/relay-one`, {
      method: "PUT",
      token,
      body: { displayName: "Stale", expectedRevision: rev - 1 },
    });
    assert.equal(stalePut.status, 409);
    assert.equal(stalePut.data.code, "RevisionConflict");

    // Bind relay-one to lead role -> deletion blocked with 409 ProviderInUse
    const roleBind = await apiJson(`${daemon.url}/api/settings/roles`, {
      method: "PUT",
      token,
      body: { lead: { provider: "relay-one", model: "gpt-6.3-astra", reasoningEffort: "high" }, expectedRevision: rev },
    });
    assert.equal(roleBind.status, 200);
    const delLocked = await apiJson(`${daemon.url}/api/settings/providers/relay-one`, { method: "DELETE", token });
    assert.equal(delLocked.status, 409);
    assert.equal(delLocked.data.code, "ProviderInUse");

    // Unbind lead -> delete relay-one removes AGENTNET_PROVIDER_RELAY_ONE_API_KEY
    const unbind = await apiJson(`${daemon.url}/api/settings/roles`, {
      method: "PUT",
      token,
      body: { lead: { provider: "openai-codex", model: "gpt-6.3-astra", reasoningEffort: "high" } },
    });
    assert.equal(unbind.status, 200);
    const delRelay = await apiJson(`${daemon.url}/api/settings/providers/relay-one`, { method: "DELETE", token });
    assert.equal(delRelay.status, 200);
    assert.equal(delRelay.data.credentialRemoved, true);

    // Delete ds-main must NEVER remove shared DEEPSEEK_API_KEY
    const delDs = await apiJson(`${daemon.url}/api/settings/providers/ds-main`, { method: "DELETE", token });
    assert.equal(delDs.status, 200);
    assert.equal(delDs.data.credentialRemoved, false);
    const credsAfter = await readFile(path.join(dshHome, ".credentials.yaml"), "utf8");
    assert.ok(!credsAfter.includes("AGENTNET_PROVIDER_RELAY_ONE_API_KEY"));
    assert.match(credsAfter, /DEEPSEEK_API_KEY:\s*sk-ds-shared-1234567890/);
  });

  it("runs real 16-token streaming protocol probes across all 4 protocols, handles 401/404/HTML & unsaved drafts", async (t) => {
    const tmp = await mkdtemp(path.join(makeTmpBase(), "an-sb-probe-"));
    const upstream = await startMockUpstream(async (req, res, body) => {
      if (req.url === "/v1/responses") {
        if (req.headers.authorization !== "Bearer sk-valid-1234567890") {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "bad key" } }));
          return;
        }
        assert.equal(body.max_output_tokens, 16);
        assert.equal(body.stream, true);
        assert.equal(body.store, false);
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write('data: {"type":"response.output_text.delta","delta":"ok"}\n\n');
        res.end("data: [DONE]\n\n");
        return;
      }
      if (req.url === "/v1/chat/completions") {
        assert.equal(body.max_tokens, 16);
        assert.equal(body.stream, true);
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
        res.end("data: [DONE]\n\n");
        return;
      }
      if (req.url === "/v1/messages") {
        assert.equal(req.headers["x-api-key"], "sk-ant-valid-123456");
        assert.equal(req.headers["anthropic-version"], "2023-06-01");
        assert.equal(body.max_tokens, 16);
        assert.equal(body.stream, true);
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write('data: {"type":"content_block_delta","delta":{"text":"ok"}}\n\n');
        res.end();
        return;
      }
      if (req.url.startsWith("/v1beta/models/gemini-2.5-flash:streamGenerateContent")) {
        assert.equal(req.headers["x-goog-api-key"], "goog-key-1234567890");
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write('data: {"candidates":[{"content":{"parts":[{"text":"ok"}]}}]}\n\n');
        res.end();
        return;
      }
      if (req.url === "/chat-only/v1/responses") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      if (req.url === "/html/responses") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("<html><body>Login Page</body></html>");
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const daemon = await createDaemonServer({
      agentnetHome: path.join(tmp, "agentnet"),
      dshHome: path.join(tmp, "dsh-home"),
      port: 0,
      noUi: true,
    });
    t.after(async () => {
      await daemon.close();
      await upstream.close();
      await rm(tmp, { recursive: true, force: true });
    });

    const token = daemon.adminToken;

    // 1. Unsaved draft probe: missing key -> stage auth
    const missingKey = await apiJson(`${daemon.url}/api/settings/providers/probe`, {
      method: "POST",
      token,
      body: { api: "openai-responses", baseURL: `${upstream.url}/v1`, model: "gpt-6.3-astra" },
    });
    assert.equal(missingKey.status, 200);
    assert.equal(missingKey.data.ok, false);
    assert.equal(missingKey.data.stage, "auth");

    // 2. Unsaved draft probe 200 SSE -> ok + numeric ttftMs
    const draftOk = await apiJson(`${daemon.url}/api/settings/providers/probe`, {
      method: "POST",
      token,
      body: {
        api: "openai-responses",
        baseURL: `${upstream.url}/v1`,
        model: "gpt-6.3-astra",
        apiKey: "sk-valid-1234567890",
      },
    });
    assert.equal(draftOk.data.ok, true);
    assert.equal(typeof draftOk.data.ttftMs, "number");

    // 3. 401 -> ok: false (never fake green light)
    const draft401 = await apiJson(`${daemon.url}/api/settings/providers/probe`, {
      method: "POST",
      token,
      body: {
        api: "openai-responses",
        baseURL: `${upstream.url}/v1`,
        model: "gpt-6.3-astra",
        apiKey: "sk-wrong-1234567890",
      },
    });
    assert.equal(draft401.data.ok, false);
    assert.equal(draft401.data.stage, "auth");
    assert.equal(draft401.data.status, 401);

    // 4. 404 on /responses -> suggestedApi openai-completions
    const draft404 = await apiJson(`${daemon.url}/api/settings/providers/probe`, {
      method: "POST",
      token,
      body: {
        api: "openai-responses",
        baseURL: `${upstream.url}/chat-only/v1`,
        model: "gpt-4o",
        apiKey: "sk-valid-1234567890",
      },
    });
    assert.equal(draft404.data.ok, false);
    assert.equal(draft404.data.suggestedApi, "openai-completions");
    assert.match(draft404.data.errorHint, /openai-completions/);

    // 5. HTML 200 -> ok: false (stage protocol)
    const draftHtml = await apiJson(`${daemon.url}/api/settings/providers/probe`, {
      method: "POST",
      token,
      body: {
        api: "openai-responses",
        baseURL: `${upstream.url}/html`,
        model: "gpt-6.3-astra",
        apiKey: "sk-valid-1234567890",
      },
    });
    assert.equal(draftHtml.data.ok, false);
    assert.equal(draftHtml.data.stage, "protocol");

    // 6. Saved provider probes: openai-completions, anthropic-messages (both /v1 and bare), google-generative-ai
    await apiJson(`${daemon.url}/api/settings/providers/chat-p`, {
      method: "PUT",
      token,
      body: { preset: "openai-chat-relay", baseURL: `${upstream.url}/v1`, apiKey: "sk-valid-1234567890" },
    });
    const chatProbe = await apiJson(`${daemon.url}/api/settings/providers/chat-p/probe`, { method: "POST", token, body: {} });
    assert.equal(chatProbe.data.ok, true);

    await apiJson(`${daemon.url}/api/settings/providers/ant-v1`, {
      method: "PUT",
      token,
      body: { preset: "anthropic-relay", baseURL: `${upstream.url}/v1`, apiKey: "sk-ant-valid-123456" },
    });
    await apiJson(`${daemon.url}/api/settings/providers/ant-bare`, {
      method: "PUT",
      token,
      body: { preset: "anthropic-relay", baseURL: upstream.url, apiKey: "sk-ant-valid-123456" },
    });
    assert.equal((await apiJson(`${daemon.url}/api/settings/providers/ant-v1/probe`, { method: "POST", token, body: {} })).data.ok, true);
    assert.equal((await apiJson(`${daemon.url}/api/settings/providers/ant-bare/probe`, { method: "POST", token, body: {} })).data.ok, true);
    assert.equal(upstream.requests.some((r) => r.url.includes("/v1/v1")), false);

    await apiJson(`${daemon.url}/api/settings/providers/gem-p`, {
      method: "PUT",
      token,
      body: {
        api: "google-generative-ai",
        baseURL: `${upstream.url}/v1beta`,
        apiKey: "goog-key-1234567890",
        models: [{ id: "gemini-2.5-flash" }],
      },
    });
    assert.equal((await apiJson(`${daemon.url}/api/settings/providers/gem-p/probe`, { method: "POST", token, body: {} })).data.ok, true);
  });

  it("updates role slots, respects applyToRunningWorkers false vs true, injects --patch & runs CLI switchboard", async (t) => {
    const tmp = await mkdtemp(path.join(makeTmpBase(), "an-sb-roles-"));
    const agentnetHome = path.join(tmp, "agentnet");
    const dshHome = path.join(tmp, "dsh-home");
    const daemon = await createDaemonServer({ agentnetHome, dshHome, port: 0, noUi: true });
    t.after(async () => {
      await daemon.close();
      await rm(tmp, { recursive: true, force: true });
    });

    const token = daemon.adminToken;
    await apiJson(`${daemon.url}/api/settings/providers/lead-relay`, {
      method: "PUT",
      token,
      body: { preset: "codex-relay", baseURL: "http://127.0.0.1:9100/v1", apiKey: "sk-lead-1234567890" },
    });
    await apiJson(`${daemon.url}/api/settings/providers/partner-relay`, {
      method: "PUT",
      token,
      body: { preset: "openai-chat-relay", baseURL: "http://127.0.0.1:9101/v1", apiKey: "sk-partner-1234567890", models: [{ id: "coder-fast" }] },
    });

    // Seed two running DSH sessions (architect=lead, coder=partner)
    const archSess = await daemon.agentRouter.dshKernel.createSession({
      agentId: "architect",
      preset: "architect",
      modelRoute: "anthropic/claude-sonnet-4-6",
      intent: "Plan architecture",
    });
    const coderSess = await daemon.agentRouter.dshKernel.createSession({
      agentId: "coder",
      preset: "coder",
      modelRoute: "openai-codex/gpt-5.3-codex",
      intent: "Implement module",
    });

    // Update roles with applyToRunningWorkers=false -> preserves running session KV cache
    const roleKeep = await apiJson(`${daemon.url}/api/settings/roles`, {
      method: "PUT",
      token,
      body: {
        lead: { provider: "lead-relay", model: "gpt-6.3-astra", reasoningEffort: "xhigh" },
        partner: { provider: "partner-relay", model: "coder-fast", reasoningEffort: "medium" },
        watchdog: { provider: "deepseek", model: "deepseek-flash", reasoningEffort: "low" },
        applyToRunningWorkers: false,
      },
    });
    assert.equal(roleKeep.status, 200);
    assert.equal(roleKeep.data.applyToRunningWorkers, false);
    assert.deepEqual(daemon.agentRouter.dshKernel.getRoleSelection("lead"), {
      provider: "lead-relay",
      model: "gpt-6.3-astra",
      reasoningEffort: "xhigh",
    });
    assert.equal(daemon.agentRouter.dshKernel.getSession(archSess.wid).model_route, "anthropic/claude-sonnet-4-6");
    assert.equal(daemon.agentRouter.dshKernel.getSession(coderSess.wid).model_route, "openai-codex/gpt-5.3-codex");

    // Update roles with applyToRunningWorkers=true -> hot-switches running sessions
    const roleApply = await apiJson(`${daemon.url}/api/settings/roles`, {
      method: "PUT",
      token,
      body: {
        lead: { provider: "lead-relay", model: "gpt-6.3-astra", reasoningEffort: "high" },
        partner: { provider: "partner-relay", model: "coder-fast", reasoningEffort: "low" },
        applyToRunningWorkers: true,
      },
    });
    assert.equal(roleApply.status, 200);
    assert.ok(roleApply.data.appliedWorkers.length >= 2);
    assert.equal(daemon.agentRouter.dshKernel.getSession(archSess.wid).model_route, "lead-relay/gpt-6.3-astra");
    assert.equal(daemon.agentRouter.dshKernel.getSession(coderSess.wid).model_route, "partner-relay/coder-fast");

    // Verify DSH runtime --patch resolution & CLI switchboard status
    const resolvedPatch = resolveProviderPatchPath(dshHome);
    assert.equal(resolvedPatch, path.join(dshHome, "agentnet-providers.patch.yml"));
    const sdkArgs = buildDshSdkArgs({ providerPatchPath: resolvedPatch });
    assert.ok(sdkArgs.includes(resolvedPatch));
    const headlessArgs = buildDshArgs({
      agent: { cli: { driver: "dsh" } },
      promptText: "hi",
      patchPath: "/tmp/cordis.patch.yml",
      providerPatchPath: resolvedPatch,
    });
    assert.ok(headlessArgs.includes(resolvedPatch));

    const cliOut = await runCliAsync(
      ["switchboard", "status", "--json", "--url", daemon.url, "--token", token],
      { AGENTNET_HOME: agentnetHome },
    );
    assert.equal(cliOut.status, 0, cliOut.stderr);
    const cliParsed = JSON.parse(cliOut.stdout);
    assert.equal(cliParsed.ok, true);
    assert.equal(cliParsed.roles.lead.provider, "lead-relay");
  });

  it("surfaces failed-probe errorHint/suggestedApi in HTTP & CLI, catches response.failed, and guards refs: null & prefix masking", async (t) => {
    const tmp = await mkdtemp(path.join(makeTmpBase(), "an-sb-failprobe-"));
    const agentnetHome = path.join(tmp, "agentnet");
    const dshHome = path.join(tmp, "dsh-home");
    await mkdir(dshHome, { recursive: true, mode: 0o700 });

    const credsPath = path.join(dshHome, ".credentials.yaml");
    await writeFile(
      credsPath,
      [
        "version: 1",
        "refs: null",
        "records:",
        "  deepseek-account-platform/default:",
        "    kind: grant",
        "    payload:",
        "      access: oat_keep_account_grant",
        "",
      ].join("\n"),
      { encoding: "utf8", mode: 0o600 },
    );

    const upstream = await startMockUpstream(async (req, res) => {
      if (req.url === "/chat-only/v1/responses") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "responses unsupported" } }));
        return;
      }
      if (req.url === "/sse-failed/v1/responses") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write("data: true\n\n");
        res.write('data: {"type":"response.failed","response":{"error":{"message":"quota exceeded"}}}\n\n');
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const daemon = await createDaemonServer({ agentnetHome, dshHome, port: 0, noUi: true });
    t.after(async () => {
      await daemon.close();
      await upstream.close();
      await rm(tmp, { recursive: true, force: true });
    });

    const token = daemon.adminToken;

    // 1. maskCredentialSecret bounds prefix exposure when delimiter appears late
    const lateDash = "aaaaaaaaaaaaaaaaaaaa-12345678901234567890";
    const maskedLate = maskCredentialSecret(lateDash);
    assert.ok(maskedLate.startsWith("aaaaa•••"), `Expected bounded prefix mask, got ${maskedLate}`);

    // 2. Saving a provider when .credentials.yaml has `refs: null` succeeds and preserves records
    const saveRes = await apiJson(`${daemon.url}/api/settings/providers/bad-relay`, {
      method: "PUT",
      token,
      body: {
        preset: "codex-relay",
        baseURL: `${upstream.url}/chat-only/v1`,
        apiKey: "sk-test-relay-1234567890",
      },
    });
    assert.equal(saveRes.status, 200, JSON.stringify(saveRes.data));
    const credsText = await readFile(credsPath, "utf8");
    assert.match(credsText, /AGENTNET_PROVIDER_BAD_RELAY_API_KEY:\s*sk-test-relay-1234567890/);
    assert.match(credsText, /oat_keep_account_grant/);

    // 3. Draft probe against 404 /v1/responses returns HTTP 200 { ok: false, suggestedApi, errorHint }
    const draftRes = await apiJson(`${daemon.url}/api/settings/providers/probe`, {
      method: "POST",
      token,
      body: {
        api: "openai-responses",
        baseURL: `${upstream.url}/chat-only/v1`,
        model: "gpt-6.3-astra",
        apiKey: "sk-test-relay-1234567890",
      },
    });
    assert.equal(draftRes.status, 200);
    assert.equal(draftRes.data.ok, false);
    assert.equal(draftRes.data.stage, "protocol");
    assert.equal(draftRes.data.suggestedApi, "openai-completions");
    assert.match(draftRes.data.errorHint, /openai-completions/);

    // 4. CLI `agentnet switchboard probe` in text mode prints diagnostic & suggestedApi (never "HTTP 200")
    const cliText = await runCliAsync(
      ["switchboard", "probe", "bad-relay", "--url", daemon.url, "--token", token],
      { AGENTNET_HOME: agentnetHome },
    );
    assert.equal(cliText.status, 1);
    assert.match(cliText.stdout, /Failed \(protocol\):/);
    assert.match(cliText.stdout, /openai-completions/);
    assert.doesNotMatch(`${cliText.stdout}\n${cliText.stderr}`, /HTTP 200/);

    // 5. CLI `agentnet switchboard probe --json` emits full probe payload and exits 1
    const cliJson = await runCliAsync(
      ["switchboard", "probe", "bad-relay", "--json", "--url", daemon.url, "--token", token],
      { AGENTNET_HOME: agentnetHome },
    );
    assert.equal(cliJson.status, 1);
    const parsedJson = JSON.parse(cliJson.stdout);
    assert.equal(parsedJson.ok, false);
    assert.equal(parsedJson.suggestedApi, "openai-completions");
    assert.match(parsedJson.errorHint, /openai-completions/);

    // 6. SSE `data: true` followed by `type: "response.failed"` rejects instead of fake green
    const failedSse = await apiJson(`${daemon.url}/api/settings/providers/probe`, {
      method: "POST",
      token,
      body: {
        api: "openai-responses",
        baseURL: `${upstream.url}/sse-failed/v1`,
        model: "gpt-6.3-astra",
        apiKey: "sk-test-relay-1234567890",
      },
    });
    assert.equal(failedSse.status, 200);
    assert.equal(failedSse.data.ok, false);
    assert.equal(failedSse.data.stage, "upstream");
    assert.match(failedSse.data.errorHint, /quota exceeded/);
  });

  it("propagates Switchboard role slots to SuperAgentRegistry, preserves active KV cache when applyToRunningWorkers=false, and validates unified Cordis patch with DSH", async (t) => {
    const tmp = await mkdtemp(path.join(makeTmpBase(), "an-sb-v12-"));
    const agentnetHome = path.join(tmp, "agentnet");
    const dshHome = path.join(tmp, "dsh-home");
    const repoDir = path.join(tmp, "repo");
    await mkdir(repoDir, { recursive: true });
    await writeFile(path.join(repoDir, "app.mjs"), "export const ok = true;\n", "utf8");

    const daemon = await createDaemonServer({ agentnetHome, dshHome, port: 0, noUi: true });
    t.after(async () => {
      await daemon.close();
      await rm(tmp, { recursive: true, force: true });
    });

    const token = daemon.adminToken;

    // 1. Trigger xiaoyu on existing thread -> spawns continuable Partner with default deepseek-account/deepseek-flash
    const existingTrig = await apiJson(`${daemon.url}/agents/xiaoyu/v1/triggers`, {
      method: "POST",
      token,
      body: {
        thread_id: "th_existing",
        text: "Initial setup turn",
        base_dir: repoDir,
        write_files: [{ path: "init.txt", content: "ok\n" }],
        verify_cmd: 'node -e "process.exit(0)"',
      },
    });
    assert.equal(existingTrig.status, 200, JSON.stringify(existingTrig.data));
    const existingWid = existingTrig.data.lead_result?.partner_wid;
    assert.ok(existingWid, "Expected partner_wid from initial delegation");
    assert.equal(
      daemon.agentRouter.dshKernel.getSession(existingWid)?.model_route,
      "deepseek-account/deepseek-flash",
    );

    // 2. Save lead-relay & partner-relay and update role slots (applyToRunningWorkers defaults false)
    const putLead = await apiJson(`${daemon.url}/api/settings/providers/lead-relay`, {
      method: "PUT",
      token,
      body: { preset: "codex-relay", baseURL: "http://127.0.0.1:9100/v1", apiKey: "sk-lead-1234567890" },
    });
    assert.equal(putLead.status, 200);
    const putPartner = await apiJson(`${daemon.url}/api/settings/providers/partner-relay`, {
      method: "PUT",
      token,
      body: {
        preset: "openai-chat-relay",
        baseURL: "http://127.0.0.1:9101/v1",
        apiKey: "sk-partner-1234567890",
        models: [{ id: "coder-fast", name: "Coder Fast" }],
      },
    });
    assert.equal(putPartner.status, 200);

    const roleUpdate = await apiJson(`${daemon.url}/api/settings/roles`, {
      method: "PUT",
      token,
      body: {
        lead: { provider: "lead-relay", model: "gpt-6.3-astra", reasoningEffort: "xhigh" },
        partner: { provider: "partner-relay", model: "coder-fast", reasoningEffort: "medium" },
      },
    });
    assert.equal(roleUpdate.status, 200);
    assert.equal(roleUpdate.data.applyToRunningWorkers, false);

    // 3. Existing continuable partner session preserves prior model_route (KV cache invariant)
    assert.equal(
      daemon.agentRouter.dshKernel.getSession(existingWid)?.model_route,
      "deepseek-account/deepseek-flash",
    );

    // 4. GET /node/agents reflects updated leadModel & partnerModel on xiaoyu
    const nodeList = await apiJson(`${daemon.url}/node/agents`, { token });
    assert.equal(nodeList.status, 200);
    const xiaoyu = nodeList.data.agents.find((a) => a.sa_id === "xiaoyu");
    assert.ok(xiaoyu);
    assert.equal(xiaoyu.leadModel?.provider, "lead-relay");
    assert.equal(xiaoyu.leadModel?.model, "gpt-6.3-astra");
    assert.equal(xiaoyu.partnerModel?.provider, "partner-relay");
    assert.equal(xiaoyu.partnerModel?.model, "coder-fast");

    // 5. Newly created Super Agent inherits updated Switchboard role slots
    const createdSa = await apiJson(`${daemon.url}/node/agents`, {
      method: "POST",
      token,
      body: { sa_id: "builder", displayName: "Builder" },
    });
    assert.equal(createdSa.status, 201, JSON.stringify(createdSa.data));
    assert.equal(createdSa.data.agent?.leadModel?.provider, "lead-relay");
    assert.equal(createdSa.data.agent?.leadModel?.model, "gpt-6.3-astra");
    assert.equal(createdSa.data.agent?.partnerModel?.provider, "partner-relay");
    assert.equal(createdSa.data.agent?.partnerModel?.model, "coder-fast");

    // 6. Fresh delegation on xiaoyu uses updated partner-relay/coder-fast
    const freshTrig = await apiJson(`${daemon.url}/agents/xiaoyu/v1/triggers`, {
      method: "POST",
      token,
      body: {
        thread_id: "th_after_roles",
        text: "New thread after role update",
        base_dir: repoDir,
        write_files: [{ path: "after.txt", content: "updated\n" }],
        verify_cmd: 'node -e "process.exit(0)"',
      },
    });
    assert.equal(freshTrig.status, 200, JSON.stringify(freshTrig.data));
    assert.equal(freshTrig.data.lead_result?.partner_model, "partner-relay/coder-fast");

    // 7. Real DSH --dump-config validates cordis.patch.yml + agentnet-providers.patch.yml together
    const dshBin = resolveDshBinary();
    assert.ok(dshBin, "Expected dsh binary installed");
    const patchPath = path.join(dshHome, "agentnet-providers.patch.yml");
    const dumpRes = spawnSync(
      dshBin,
      [
        "--profile",
        "sdk-preset",
        "--patch",
        path.join(REPO_ROOT, "profiles", "agentnet", "cordis.patch.yml"),
        "--patch",
        patchPath,
        "--dump-config",
      ],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 15_000, env: { ...process.env, DSH_HOME: dshHome } },
    );
    assert.equal(dumpRes.status, 0, dumpRes.stderr || dumpRes.stdout);
    const dumped = dumpRes.stdout || "";
    const selStart = dumped.indexOf("- id: subagent-model-selection-settings");
    const leadStart = dumped.indexOf("- id: preset-lead");
    assert.ok(selStart >= 0 && leadStart >= 0, "Expected both subagent-model-selection-settings and preset-lead in dump");
    const selSlice = dumped.slice(selStart, selStart + 1000);
    const leadSlice = dumped.slice(leadStart);
    assert.match(selSlice, /lead-relay/);
    assert.match(selSlice, /gpt-6\.3-astra/);
    assert.match(selSlice, /partner-relay/);
    assert.match(selSlice, /coder-fast/);
    assert.match(leadSlice, /partner-relay/);
    assert.match(leadSlice, /coder-fast/);
  });
});
