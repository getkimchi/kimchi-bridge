import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { PROXY_PLACEHOLDER } from "../src/proxy-auth.ts";
import {
  claudeDesktop3pData,
  claudeSettingsPath,
  disable,
  enable,
  ensureClaudeAutoMode,
  gatewayPort,
  gatewayStatePath,
  health,
  loadGatewayState,
  llmBaseFor,
  proxyRequest,
  resolveMainModel,
  rewriteClaudeDesktopConfig,
  runDaemon,
  saveGatewayState,
  setupClaudeDesktop,
  setupSharedClaude,
  sharedClaudeUpstream,
  status,
  stop,
  writeClaudeDesktopConfig,
  type GatewayModel,
  type GatewayState,
} from "../src/gateway.ts";
import type { OmpSnapshot } from "../src/omp.ts";
import {
  buildCodexCatalog,
  buildCodexToml,
  codexCatalogPath,
  codexConfigPath,
  hasUsableChatGPTLogin,
  mergeCodexToml,
  stripCodexToml,
} from "../src/codex.ts";
import { credentialPath, loadCredential, saveCredential } from "../src/oauth.ts";
import { object, type SignIn } from "../src/kimchi.ts";
import { tagFor } from "../src/request-tags.ts";
import { DESKTOP_OAUTH_UPSTREAM } from "../src/desktop-oauth.ts";
import type { DesktopTokenStore } from "../src/desktop-oauth-setup.ts";

const org = "22222222-2222-4222-8222-222222222222";
const user = "11111111-1111-4111-8111-111111111111";

let root: string;
let previousRoot: string | undefined;
let previousBase: string | undefined;
let previousHome: string | undefined;
let previousXdg: string | undefined;
let previousService: string | undefined;
const cleanups: (() => void)[] = [];
beforeEach(() => {
  previousRoot = process.env.KIMCHI_BRIDGE_HOME;
  previousBase = process.env.KIMCHI_BASE_URL;
  previousService = process.env.KIMCHI_BRIDGE_SERVICE;
  root = mkdtempSync(join(tmpdir(), "kimchi-bridge-gateway-"));
  // Kimchi's saved sign-in is read from HOME; never the developer's own.
  previousHome = process.env.HOME;
  process.env.HOME = join(root, "home");
  process.env.KIMCHI_BRIDGE_CONFIG_HOME = join(root, "home");
  // On Linux, Claude Desktop's profiles live under XDG_CONFIG_HOME, which CI runners set to their own.
  previousXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(root, "home", ".config");
  process.env.KIMCHI_BRIDGE_HOME = join(root, "state");
  process.env.KIMCHI_BRIDGE_SERVICE = "0";
  process.env.KIMCHI_BRIDGE_DAEMON = "0";
  process.env.KIMCHI_GATEWAY_PORT = "";
  delete process.env.KIMCHI_BASE_URL;
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  rmSync(root, { recursive: true, force: true });
  delete process.env.KIMCHI_BRIDGE_CONFIG_HOME;
  if (previousService === undefined) delete process.env.KIMCHI_BRIDGE_SERVICE;
  else process.env.KIMCHI_BRIDGE_SERVICE = previousService;
  delete process.env.KIMCHI_BRIDGE_DAEMON;
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previousXdg;
  if (previousBase === undefined) delete process.env.KIMCHI_BASE_URL;
  else process.env.KIMCHI_BASE_URL = previousBase;
  if (previousRoot === undefined) delete process.env.KIMCHI_BRIDGE_HOME;
  else process.env.KIMCHI_BRIDGE_HOME = previousRoot;
});
test("stop records its service removal in the preload's fake-tools log", () => {
  const tools = process.env.KIMCHI_TEST_SERVICE_TOOLS;
  expect(tools).toBeDefined();
  const log = join(tools!, "calls.log");
  const before = existsSync(log) ? readFileSync(log, "utf8") : "";

  stop();

  const added = readFileSync(log, "utf8").slice(before.length).split("\n").filter(Boolean);
  const removal =
    process.platform === "darwin" ? "launchctl bootout " : "systemctl --user disable --now ";
  expect(added.some((line) => line.startsWith(removal))).toBe(true);
});

function server(handler: (request: Request) => Response | Promise<Response>): string {
  const running = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  cleanups.push(() => running.stop(true));
  return running.url.href.slice(0, -1);
}

const models: GatewayModel[] = [
  {
    slug: "minimax-m3",
    display_name: "MiniMax M3",
    reasoning: true,
    input_modalities: ["text", "image"],
    is_serverless: true,
    limits: { context_window: 262144, max_output_tokens: 32768 },
  },
  {
    slug: "kimi-k2.6",
    display_name: "Kimi K2.6",
    reasoning: true,
    is_serverless: true,
    limits: { context_window: 262144, max_output_tokens: 32768 },
  },
];
/** Kimchi's saved API-key sign-in, as its global config stores it. */
function kimchiKey(apiKey: string, region = "us") {
  mkdirSync(join(root, "home", ".config", "kimchi"), { recursive: true });
  writeFileSync(
    join(root, "home", ".config", "kimchi", "config.json"),
    JSON.stringify({ apiKey, region }),
  );
}

/** A Kimchi SSO sign-in in Kimchi's own harness store: an org-bound OAuth login the bridge
 * seeds a refreshable credential from. */
function kimchiSso(bearer = "sso-access-token"): void {
  const path = join(root, "home", ".config", "kimchi", "harness", "auth.json");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({
      "kimchi-dev": {
        type: "oauth",
        region: "us",
        tokenUrl: "https://login.kimchi.dev/oauth/token",
        clientId: "c",
        audience: "https://app.kimchi.dev",
        useIdToken: false,
        access: bearer,
        refresh: "sso-refresh",
        expires: Date.now() + 3600_000,
        orgId: org,
        orgName: "Org",
      },
    }),
  );
}

function chatGPTLogin(
  value: unknown = {
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      id_token: "header.payload.signature",
      access_token: "header.payload.signature",
      refresh_token: "refresh",
      account_id: "workspace",
    },
  },
): string {
  const path = join(root, "home", ".codex", "auth.json");
  mkdirSync(dirname(path), { recursive: true });
  const text = JSON.stringify(value, null, 2) + "\n";
  writeFileSync(path, text);
  return text;
}

function catalogRoutes(routes: Record<string, string>): void {
  mkdirSync(dirname(codexCatalogPath()), { recursive: true });
  writeFileSync(
    codexCatalogPath(),
    JSON.stringify({
      models: Object.keys(routes).map((slug) => ({ slug, display_name: slug })),
      routes,
    }),
  );
}

function modelsEndpoint(listed = models): string {
  return server((request) => {
    if (new URL(request.url).pathname === "/v1/models/metadata")
      return Response.json({ models: listed });
    return new Response("not found", { status: 404 });
  });
}
function oauthCredential() {
  saveCredential({
    region: "us",
    tokenUrl: "https://login.kimchi.dev/oauth/token",
    clientId: "c",
    audience: "https://app.kimchi.dev",
    useIdToken: true,
    accessToken: "access",
    idToken: "id-token",
    refreshToken: "refresh",
    expires: Date.now() + 3600_000,
    orgId: org,
    orgName: "Org",
    actorId: user,
    actorUsername: "u",
  });
}
const oauthSignIn: SignIn = {
  apiUrl: "https://api.cast.ai",
  token: "id-token",
  organizationId: org,
};

function fakeOmpCli(hasAccounts: boolean): void {
  const names = [
    "PI_CODING_AGENT_DIR",
    "KIMCHI_OMP_CLI",
    "KIMCHI_OMP_TEST_HAS_ACCOUNTS",
    "OPENAI_CODEX_OAUTH_TOKEN",
    "PI_PROFILE",
    "OMP_PROFILE",
  ] as const;
  const before = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  const agent = join(root, "home", ".omp", "agent");
  mkdirSync(agent, { recursive: true });
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.KIMCHI_OMP_CLI = join(root, "fake-omp.mjs");
  process.env.KIMCHI_OMP_TEST_HAS_ACCOUNTS = String(hasAccounts);
  delete process.env.OPENAI_CODEX_OAUTH_TOKEN;
  delete process.env.PI_PROFILE;
  delete process.env.OMP_PROFILE;
  writeFileSync(
    process.env.KIMCHI_OMP_CLI,
    `#!${process.execPath}\nif (process.argv.includes("--version")) { console.log("omp/19.4.9"); process.exit(0); }\nif (process.argv.includes("--list")) {\n  if (process.env.KIMCHI_OMP_TEST_HAS_ACCOUNTS !== "true") { console.error('No OAuth accounts found for provider "openai-codex".'); process.exit(1); }\n  console.log("1. test-account"); process.exit(0);\n}\nprocess.exit(2);\n`,
    { mode: 0o755 },
  );
  cleanups.push(() => {
    for (const name of names) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  });
}

const ompSettings = () =>
  parseYaml(readFileSync(join(process.env.PI_CODING_AGENT_DIR!, "config.yml"), "utf8"));
const ompRows = () =>
  (
    parseYaml(readFileSync(join(process.env.PI_CODING_AGENT_DIR!, "models.yml"), "utf8")).providers[
      "openai-codex"
    ].models as unknown[]
  ).map((row) => object(row));

test("enable lists the gateway's models in OMP without disturbing other providers", async () => {
  fakeOmpCli(true);
  oauthCredential();
  const otherProvider = {
    apiKey: "key-owned-by-user",
    models: [{ id: "deepseek-v4", api: "openai-responses" }],
  };
  const path = join(process.env.PI_CODING_AGENT_DIR!, "models.yml");
  writeFileSync(
    path,
    `providers:\n  other-provider:\n    apiKey: key-owned-by-user\n    models:\n      - id: deepseek-v4\n        api: openai-responses\n`,
  );
  process.env.KIMCHI_BASE_URL = modelsEndpoint([
    ...models,
    { ...models[1], slug: "gpt-6.2-sol", display_name: "GPT 6.2 Sol", provider: "chatgpt" },
    { ...models[1], slug: "auto", display_name: "Auto", provider: "ai-enabler" },
  ]);
  const chatGPT = chatGPTLogin();
  const messages: string[] = [];
  await enable(oauthSignIn, (message) => messages.push(message), null);

  const installed = parseYaml(readFileSync(path, "utf8"));
  expect(installed.providers["other-provider"]).toEqual(otherProvider);
  expect(installed.providers["openai-codex"]).toMatchObject({
    baseUrl: "http://127.0.0.1:8766/openai/v1",
    api: "openai-codex-responses",
    auth: "oauth",
  });
  expect(installed.providers["openai-codex"].apiKey).toBeUndefined();
  expect(ompRows().map((row) => row.id)).toEqual([
    "minimax-m3",
    "kimi-k2.6",
    "gpt-6.2-sol",
    "auto",
  ]);
  expect(ompSettings().enabledModels).toEqual([
    "openai-codex/minimax-m3",
    "openai-codex/kimi-k2.6",
    "openai-codex/gpt-6.2-sol",
    "openai-codex/auto",
  ]);
  expect(loadGatewayState().previous?.omp).toBeDefined();
  expect(messages).toContain(
    "Claude Code, Codex, and OMP now send their model requests through Kimchi; their model pickers list them all.",
  );
  expect(messages.some((message) => message.includes("gateway models"))).toBe(true);
  // Both harnesses hold a login here, so the Codex catalogue also carries the chatgpt rows.
  expect(JSON.parse(readFileSync(codexCatalogPath(), "utf8")).routes["gpt-6.2-sol"]).toBe(
    "kimchi-dev/openai-codex",
  );

  const disableMessages: string[] = [];
  await disable((message) => disableMessages.push(message));
  const restored = parseYaml(readFileSync(path, "utf8"));
  expect(restored.providers["other-provider"]).toEqual(otherProvider);
  expect(restored.providers["openai-codex"]).toBeUndefined();
  expect(ompSettings().enabledModels).toBeUndefined();
  expect(readFileSync(join(root, "home", ".codex", "auth.json"), "utf8")).toBe(chatGPT);
  expect(loadGatewayState().previous?.omp).toBeUndefined();
  expect(disableMessages).toContain(
    "Gateway disabled. Claude Code, Codex, and OMP use their own providers again.",
  );
});

test("OMP without a ChatGPT account gets the ordinary models through the proxy placeholder", async () => {
  fakeOmpCli(false);
  oauthCredential();
  process.env.KIMCHI_BASE_URL = modelsEndpoint([
    ...models,
    { ...models[1], slug: "gpt-6.2-sol", display_name: "GPT 6.2 Sol", provider: "chatgpt" },
    { ...models[1], slug: "auto", display_name: "Auto", provider: "ai-enabler" },
  ]);
  await enable(oauthSignIn, undefined, null);
  const installed = parseYaml(
    readFileSync(join(process.env.PI_CODING_AGENT_DIR!, "models.yml"), "utf8"),
  );
  expect(installed.providers["openai-codex"]).toMatchObject({
    apiKey: PROXY_PLACEHOLDER,
    api: "openai-codex-responses",
  });
  expect(installed.providers["openai-codex"].auth).toBeUndefined();
  // Without a ChatGPT login on any wired client, the chatgpt-feed model stays out of the picker.
  expect(ompRows().map((row) => row.id)).toEqual(["minimax-m3", "kimi-k2.6", "auto"]);
  expect(ompSettings().enabledModels).toEqual([
    "openai-codex/minimax-m3",
    "openai-codex/kimi-k2.6",
    "openai-codex/auto",
  ]);
});

test("an OMP-only ChatGPT login lists the subscription models for OMP, not Codex CLI", async () => {
  fakeOmpCli(true);
  kimchiKey("castai_v1_key");
  // No ~/.codex/auth.json is written: only OMP holds the ChatGPT login, as in the container.
  process.env.KIMCHI_BASE_URL = modelsEndpoint([
    ...models,
    { ...models[1], slug: "gpt-6.2-sol", display_name: "GPT 6.2 Sol", provider: "chatgpt" },
    { ...models[1], slug: "auto", display_name: "Auto", provider: "ai-enabler" },
  ]);
  await enable({ apiUrl: "https://app.kimchi.dev/api", token: "castai_v1_key" }, undefined, null);
  // OMP presents its own OAuth, so its picker keeps the chatgpt rows and their auth.
  expect(ompRows().map((row) => row.id)).toEqual([
    "minimax-m3",
    "kimi-k2.6",
    "gpt-6.2-sol",
    "auto",
  ]);
  expect(ompSettings().enabledModels).toContain("openai-codex/gpt-6.2-sol");
  const installed = parseYaml(
    readFileSync(join(process.env.PI_CODING_AGENT_DIR!, "models.yml"), "utf8"),
  );
  expect(installed.providers["openai-codex"]).toMatchObject({ auth: "oauth" });
  // Codex CLI has no ChatGPT token to present: its catalogue drops the subscription row, and
  // auto rides the ordinary route, where its per-request choice adapts to the missing login.
  const catalog = JSON.parse(readFileSync(codexCatalogPath(), "utf8"));
  expect(catalog.routes["gpt-6.2-sol"]).toBeUndefined();
  expect(catalog.routes.auto).toBe("kimchi-dev");
  // The feed's subscription-routable slugs persist harness-independently for the proxy.
  expect(loadGatewayState().subscriptionModels).toContain("gpt-6.2-sol");
  // The proxy keeps a ChatGPT login for OMP's explicit chatgpt rows even though the Codex
  // catalogue — gated by the Codex CLI's own missing login — carries no subscription route.
  const seen: Array<{ authorization: string | null; key: string | null }> = [];
  const upstream = server(async (request) => {
    seen.push({
      authorization: request.headers.get("authorization"),
      key: request.headers.get("x-api-key"),
    });
    await request.text();
    return Response.json({ ok: true });
  });
  await proxyRequest(
    new Request("http://127.0.0.1:8766/openai/v1/codex/responses", {
      method: "POST",
      headers: { authorization: "Bearer header.payload.signature" },
      body: JSON.stringify({ model: "gpt-6.2-sol", input: "hi" }),
    }),
    upstream,
  );
  expect(seen).toEqual([
    { authorization: "Bearer header.payload.signature", key: "castai_v1_key" },
  ]);
});

test("a Codex-only ChatGPT login lists the subscription models for Codex, not OMP", async () => {
  fakeOmpCli(false);
  kimchiKey("castai_v1_key");
  chatGPTLogin();
  process.env.KIMCHI_BASE_URL = modelsEndpoint([
    ...models,
    { ...models[1], slug: "gpt-6.2-sol", display_name: "GPT 6.2 Sol", provider: "chatgpt" },
    { ...models[1], slug: "auto", display_name: "Auto", provider: "ai-enabler" },
  ]);
  await enable({ apiUrl: "https://app.kimchi.dev/api", token: "castai_v1_key" }, undefined, null);
  const catalog = JSON.parse(readFileSync(codexCatalogPath(), "utf8"));
  expect(catalog.routes["gpt-6.2-sol"]).toBe("kimchi-dev/openai-codex");
  expect(catalog.routes.auto).toBe("kimchi-dev/openai-codex");
  // OMP cannot present Codex CLI's token: its picker keeps only the rows it can authenticate,
  // through the proxy placeholder.
  expect(ompRows().map((row) => row.id)).toEqual(["minimax-m3", "kimi-k2.6", "auto"]);
  const installed = parseYaml(
    readFileSync(join(process.env.PI_CODING_AGENT_DIR!, "models.yml"), "utf8"),
  );
  expect(installed.providers["openai-codex"]).toMatchObject({ apiKey: PROXY_PLACEHOLDER });
  expect(installed.providers["openai-codex"].auth).toBeUndefined();
});

test("disable completes when OMP's config cannot be restored", async () => {
  fakeOmpCli(true);
  kimchiKey("castai_v1_key");
  process.env.KIMCHI_BASE_URL = modelsEndpoint([
    ...models,
    { ...models[1], slug: "auto", display_name: "Auto", provider: "ai-enabler" },
  ]);
  const messages: string[] = [];
  await enable(
    { apiUrl: "https://app.kimchi.dev/api", token: "castai_v1_key" },
    (message) => messages.push(message),
    null,
  );
  writeFileSync(join(process.env.PI_CODING_AGENT_DIR!, "models.yml"), "providers: [broken\n");
  await disable((message) => messages.push(message));
  expect(messages.some((message) => message.includes("OMP was not restored"))).toBe(true);
  // The final summary does not claim OMP is back on its own provider when its restore failed.
  expect(messages.at(-1)).toBe(
    "Gateway disabled. Claude Code and Codex use their own providers again.",
  );
  // The teardown still completed: the proxy mode is off and the state cleared.
  expect(loadGatewayState().enabled).toBe(false);
});

test("disable restores OMP even when the setup left cliSetup none", async () => {
  fakeOmpCli(true);
  const agent = process.env.PI_CODING_AGENT_DIR!;
  const modelsPath = join(agent, "models.yml");
  const settingsPath = join(agent, "config.yml");
  writeFileSync(
    modelsPath,
    `providers:\n  openai-codex:\n    baseUrl: http://127.0.0.1:8766/openai/v1\n    api: openai-codex-responses\n    apiKey: ${PROXY_PLACEHOLDER}\n    models:\n      - id: auto\n        name: Auto\n        api: openai-codex-responses\n`,
  );
  writeFileSync(settingsPath, "enabledModels:\n  - openai-codex/auto\n");
  saveGatewayState({
    enabled: true,
    mode: "proxy",
    cliSetup: "none",
    previous: {
      omp: {
        path: modelsPath,
        settingsPath,
        baseUrl: "http://127.0.0.1:8766/openai/v1",
        chatGPTAvailable: false,
        models: [{ id: "auto", name: "Auto", api: "openai-codex-responses" }],
        enabledModels: { wrote: ["openai-codex/auto"], previous: null },
      },
    },
  });
  const messages: string[] = [];
  await disable((message) => messages.push(message));
  const restored = parseYaml(readFileSync(modelsPath, "utf8"));
  expect(restored?.providers?.["openai-codex"]).toBeUndefined();
  expect(parseYaml(readFileSync(settingsPath, "utf8"))?.enabledModels).toBeUndefined();
  expect(messages).toContain(
    "Gateway disabled. Claude Code, Codex, and OMP use their own providers again.",
  );
});

test("a Kimchi SSO sign-in lists and serves the subscription models beside the ChatGPT login", async () => {
  fakeOmpCli(true);
  kimchiSso();
  chatGPTLogin();
  process.env.KIMCHI_BASE_URL = modelsEndpoint([
    ...models,
    { ...models[1], slug: "gpt-6.2-sol", display_name: "GPT 6.2 Sol", provider: "chatgpt" },
    { ...models[1], slug: "auto", display_name: "Auto", provider: "ai-enabler" },
  ]);
  await enable(
    { apiUrl: "https://app.kimchi.dev/api", token: "sso-access-token" },
    undefined,
    null,
  );
  // The listing gates open for SSO: the org-bound sign-in serves the subscription route.
  expect(JSON.parse(readFileSync(codexCatalogPath(), "utf8")).routes["gpt-6.2-sol"]).toBe(
    "kimchi-dev/openai-codex",
  );
  expect(ompRows().map((row) => row.id)).toContain("gpt-6.2-sol");
  expect(loadGatewayState().subscriptionModels).toContain("gpt-6.2-sol");
  // The proxy carries the fresh SSO credential in X-Kimchi-Authorization beside the harness's
  // ChatGPT login; an ordinary model rides the saved SSO sign-in alone.
  const seen: Array<Record<string, string | null>> = [];
  const upstream = server(async (request) => {
    await request.text();
    seen.push({
      authorization: request.headers.get("authorization"),
      kimchi: request.headers.get("x-kimchi-authorization"),
      kimchiOrg: request.headers.get("x-kimchi-organization-id"),
      castOrg: request.headers.get("x-castai-organization-id"),
      key: request.headers.get("x-api-key"),
    });
    return Response.json({ ok: true });
  });
  for (const model of ["gpt-6.2-sol", "minimax-m3"])
    await proxyRequest(
      new Request("http://127.0.0.1:8766/openai/v1/codex/responses", {
        method: "POST",
        headers: { authorization: "Bearer header.payload.signature" },
        body: JSON.stringify({ model, input: "hi" }),
      }),
      upstream,
    );
  expect(seen).toEqual([
    {
      authorization: "Bearer header.payload.signature",
      kimchi: "Bearer sso-access-token",
      kimchiOrg: org,
      castOrg: null,
      key: null,
    },
    {
      authorization: "Bearer sso-access-token",
      kimchi: null,
      kimchiOrg: null,
      castOrg: org,
      key: null,
    },
  ]);
});

test("an SSO sign-in that cannot be resolved keeps the subscription models out of the pickers", async () => {
  fakeOmpCli(true);
  chatGPTLogin();
  // Org-bound, but expired with a dead refresh endpoint: no fresh bearer can be resolved.
  const path = join(root, "home", ".config", "kimchi", "harness", "auth.json");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({
      "kimchi-dev": {
        type: "oauth",
        region: "us",
        tokenUrl: "http://127.0.0.1:9/oauth/token",
        clientId: "c",
        audience: "https://app.kimchi.dev",
        useIdToken: false,
        access: "stale-sso-token",
        refresh: "sso-refresh",
        expires: Date.now() - 60_000,
        orgId: org,
        orgName: "Org",
      },
    }),
  );
  process.env.KIMCHI_BASE_URL = modelsEndpoint([
    ...models,
    { ...models[1], slug: "gpt-6.2-sol", display_name: "GPT 6.2 Sol", provider: "chatgpt" },
    { ...models[1], slug: "auto", display_name: "Auto", provider: "ai-enabler" },
  ]);
  const messages: string[] = [];
  await enable(
    { apiUrl: "https://app.kimchi.dev/api", token: "stale-sso-token" },
    (message) => messages.push(message),
    null,
  );
  // The listing stays consistent with what the proxy can serve: ordinary models and auto only.
  expect(
    JSON.parse(readFileSync(codexCatalogPath(), "utf8")).routes["gpt-6.2-sol"],
  ).toBeUndefined();
  expect(ompRows().map((row) => row.id)).toEqual(["minimax-m3", "kimi-k2.6", "auto"]);
  expect(messages.some((message) => message.includes("could not be used for subscription"))).toBe(
    true,
  );
  // A subscription call anyway is refused with guidance, never a stale token.
  const refused = await proxyRequest(
    new Request("http://127.0.0.1:8766/openai/v1/responses", {
      method: "POST",
      headers: { authorization: "Bearer header.payload.signature" },
      body: JSON.stringify({ model: "gpt-6.2-sol", input: "hi" }),
    }),
    "http://127.0.0.1:1",
  );
  expect(refused.status).toBe(401);
  expect(await refused.text()).toContain("kimchi bridge setup");
});

test("an existing Codex override warns and leaves OMP config untouched while other clients are enabled", async () => {
  fakeOmpCli(true);
  oauthCredential();
  const path = join(process.env.PI_CODING_AGENT_DIR!, "models.yml");
  const before = "providers:\n  openai-codex:\n    baseUrl: https://chatgpt.example.invalid/v1\n";
  writeFileSync(path, before);
  process.env.KIMCHI_BASE_URL = modelsEndpoint([
    ...models,
    { ...models[1], slug: "auto", display_name: "Auto", provider: "ai-enabler" },
  ]);
  const messages: string[] = [];
  await enable(oauthSignIn, (message) => messages.push(message), null);
  expect(readFileSync(path, "utf8")).toBe(before);
  expect(messages.some((message) => message.includes("already has an openai-codex override"))).toBe(
    true,
  );
  expect(loadGatewayState().enabled).toBe(true);
});

test("buildCodexCatalog falls back to the slug when display_name is empty (blank picker rows)", () => {
  const catalog = buildCodexCatalog([
    {
      slug: "claude-opus-5",
      display_name: "",
      is_serverless: true,
      limits: { context_window: 262144, max_output_tokens: 32768 },
    },
    {
      slug: "glm-5.3-flash",
      display_name: "GLM 5.3 Flash",
      is_serverless: true,
      limits: { context_window: 262144, max_output_tokens: 32768 },
    },
  ] as unknown as GatewayModel[]);
  expect(catalog.models[0].display_name).toBe("claude-opus-5");
  expect(catalog.models[1].display_name).toBe("GLM 5.3 Flash");
});

test("buildCodexToml emits the provider block and top-level keys", () => {
  const out = buildCodexToml(
    "http://127.0.0.1:8766/openai/v1",
    "bearer-x",
    "kimi-k2.6",
    "/cat.json",
  );
  expect(out).toContain('model_provider = "kimchi"');
  expect(out).toContain('model = "kimi-k2.6"');
  expect(out).toContain('model_catalog_json = "/cat.json"');
  expect(out).toContain("[model_providers.kimchi]");
  expect(out).toContain('name = "Kimchi Gateway"');
  expect(out).toContain('base_url = "http://127.0.0.1:8766/openai/v1"');
  expect(out).toContain('http_headers = { Authorization = "Bearer bearer-x" }');
  expect(out).toContain('wire_api = "responses"');
  expect(out).not.toContain("supports_standalone_web_search");
  expect(out).not.toContain("web_search");
  expect(out).not.toContain("[features]");
});

test("buildCodexToml enables ChatGPT auth only for usable subscription rows", () => {
  const ordinary = buildCodexToml("http://l/v1", "placeholder", "m", "/c.json");
  expect(ordinary).not.toContain("requires_openai_auth");
  const subscription = buildCodexToml("http://l/v1", "placeholder", "m", "/c.json", true);
  expect(subscription).toContain("requires_openai_auth = true");
  expect(subscription).not.toContain("KIMCHI_API_KEY");
  expect(subscription).not.toContain("env_key");
  expect(subscription).not.toContain("env_http_headers");
});

test("ChatGPT login detection accepts Codex token auth and rejects other credentials", () => {
  expect(hasUsableChatGPTLogin()).toBe(false);
  chatGPTLogin();
  expect(hasUsableChatGPTLogin()).toBe(true);
  chatGPTLogin({
    auth_mode: "chatgptAuthTokens",
    tokens: { access_token: "header.payload.signature" },
  });
  expect(hasUsableChatGPTLogin()).toBe(true);
  chatGPTLogin({ auth_mode: "personalAccessToken", personal_access_token: "opaque-pat" });
  expect(hasUsableChatGPTLogin()).toBe(true);
  chatGPTLogin({
    auth_mode: "apikey",
    OPENAI_API_KEY: "sk-openai",
    tokens: { access_token: "header.payload.signature" },
  });
  expect(hasUsableChatGPTLogin()).toBe(false);
  chatGPTLogin({ auth_mode: "chatgpt", tokens: { access_token: "not-a-jwt" } });
  expect(hasUsableChatGPTLogin()).toBe(false);
});

test("buildCodexCatalog maps feed providers, filters unusable rows, and deduplicates", () => {
  const ordinary = (slug: string, displayName: string): GatewayModel => ({
    slug,
    display_name: displayName,
    provider: "openai",
    is_serverless: true,
    limits: { context_window: 100, max_output_tokens: 20 },
  });
  const subscription = (slug: string, displayName: string): GatewayModel => ({
    ...ordinary(slug, displayName),
    provider: "chatgpt",
  });
  const feed = [
    ordinary("shared", "ordinary shared"),
    ordinary("plain", "plain"),
    ordinary("gpt-5.3-codex", "ordinary codex"),
    subscription("shared", "subscription shared"),
    subscription("chat-only", "chat only"),
    subscription("gpt-6.1-sol", "native Sol"),
    subscription("gpt-5.3-codex", "unsupported subscription codex"),
    ordinary("plain", "duplicate plain"),
  ];
  const available = buildCodexCatalog(feed, true);
  expect(available.routes).toEqual({
    shared: "kimchi-dev/openai-codex",
    plain: "kimchi-dev",
    "gpt-5.3-codex": "kimchi-dev",
    "chat-only": "kimchi-dev/openai-codex",
    "gpt-6.1-sol": "kimchi-dev/openai-codex",
  });
  expect(available.models.map((model) => model.slug)).toEqual([
    "shared",
    "plain",
    "gpt-5.3-codex",
    "chat-only",
    "gpt-6.1-sol",
  ]);
  expect(available.models.find((model) => model.slug === "shared")?.display_name).toBe(
    "subscription shared",
  );
  expect(available.models.find((model) => model.slug === "plain")?.display_name).toBe("plain");
  expect(new Set(available.models.map((model) => model.slug)).size).toBe(available.models.length);
  const plainEntry = available.models.find((model) => model.slug === "plain");
  expect(plainEntry).toMatchObject({ supports_search_tool: true, web_search_tool_type: "text" });
  expect(JSON.stringify(plainEntry)).not.toContain("web_search_provider");
  expect(JSON.stringify(plainEntry)).not.toContain("use_responses_lite");
  expect(JSON.stringify(plainEntry)).not.toContain("tool_mode");
  for (const slug of ["shared", "chat-only", "gpt-6.1-sol"])
    expect(available.models.find((model) => model.slug === slug)).toMatchObject({
      supports_search_tool: true,
      web_search_tool_type: "text_and_image",
    });
  for (const slug of ["shared", "chat-only", "gpt-6.1-sol"]) {
    const entry = JSON.stringify(available.models.find((model) => model.slug === slug));
    expect(entry).not.toContain("web_search_provider");
    expect(entry).not.toContain("use_responses_lite");
    expect(entry).not.toContain("tool_mode");
  }

  const unavailable = buildCodexCatalog(feed, false);
  expect(unavailable.routes).toEqual({
    shared: "kimchi-dev",
    plain: "kimchi-dev",
    "gpt-5.3-codex": "kimchi-dev",
  });
  expect(unavailable.models.find((model) => model.slug === "shared")?.display_name).toBe(
    "ordinary shared",
  );
  expect(buildCodexCatalog([subscription("chat-only", "chat")], false).models).toEqual([]);
});

test("buildCodexCatalog offers the effort levels each model supports", () => {
  const reasoningModel = (slug: string, thinkingLevels?: string[]): GatewayModel => ({
    ...models[0],
    slug,
    display_name: slug,
    ...(thinkingLevels === undefined ? {} : { thinking_levels: thinkingLevels }),
  });
  const cases: Array<{ slug: string; thinkingLevels?: string[]; efforts: string[] }> = [
    {
      slug: "all",
      thinkingLevels: ["minimal", "low", "medium", "high", "xhigh", "max"],
      efforts: ["minimal", "low", "medium", "high", "xhigh", "max"],
    },
    {
      slug: "unordered",
      thinkingLevels: ["max", "off", "low", "high", "low"],
      efforts: ["low", "high", "max"],
    },
    { slug: "empty", thinkingLevels: [], efforts: ["low", "medium", "high"] },
    { slug: "only-unknown", thinkingLevels: ["future-level"], efforts: ["low", "medium", "high"] },
    { slug: "off", thinkingLevels: ["off"], efforts: [] },
    { slug: "unknown", thinkingLevels: ["low", "future-level"], efforts: ["low"] },
    { slug: "absent", efforts: ["low", "medium", "high"] },
  ];
  const catalog = buildCodexCatalog(
    cases.map(({ slug, thinkingLevels }) => reasoningModel(slug, thinkingLevels)),
  );
  for (const { slug, efforts } of cases)
    expect(
      catalog.models
        .find((model) => model.slug === slug)
        ?.supported_reasoning_levels.map((level): string => level.effort),
    ).toEqual(efforts);
  expect(
    catalog.models.find((model) => model.slug === "all")?.supported_reasoning_levels,
  ).toContainEqual({ effort: "xhigh", description: "Extra high reasoning effort" });

  const nonReasoning = { ...reasoningModel("non-reasoning", ["low", "high"]), reasoning: false };
  expect(
    buildCodexCatalog([nonReasoning]).models[0].supported_reasoning_levels.map(
      (level) => level.effort,
    ),
  ).toEqual([]);

  const shared = buildCodexCatalog(
    [
      reasoningModel("shared", ["low"]),
      { ...reasoningModel("shared", ["max"]), provider: "chatgpt" },
    ],
    true,
  );
  expect(shared.models).toHaveLength(1);
  expect(shared.models[0].supported_reasoning_levels.map((level) => level.effort)).toEqual(["max"]);
});

test("buildCodexCatalog sends virtual auto through the subscription route only with a ChatGPT login", () => {
  const feed = [
    { ...models[0], slug: "deepseek-v4", provider: "openai" },
    { ...models[1], slug: "auto", display_name: "Auto", provider: "ai-enabler" },
    { ...models[1], slug: "gpt-6.1-terra", display_name: "GPT 6.1 Terra", provider: "chatgpt" },
  ];
  const available = buildCodexCatalog(feed, true);
  expect(available.routes).toEqual({
    "deepseek-v4": "kimchi-dev",
    auto: "kimchi-dev/openai-codex",
    "gpt-6.1-terra": "kimchi-dev/openai-codex",
  });
  const unavailable = buildCodexCatalog(feed, false);
  expect(unavailable.routes).toEqual({
    "deepseek-v4": "kimchi-dev",
    auto: "kimchi-dev",
  });
  expect(unavailable.models.map((model) => model.slug)).toEqual(["deepseek-v4", "auto"]);
});

test("strip and merge preserve user sections and replace only the kimchi block", () => {
  const existing = `model_provider = "openai"
model = "gpt-5"
model_catalog_json = "/old.json"

[model_providers.kimchi]
name = "Old"
base_url = "https://old.example/v1"

[model_providers.kimchi.deep]
nested = true

[model_providers.kimchi_chatgpt]
name = "Old ChatGPT"
requires_openai_auth = true

[model_providers.kimchi_chatgpt.deep]
nested = true

[features]
multi_agent = true

[[projects]]
name = "p"
path = "/p"
`;
  const stripped = stripCodexToml(existing);
  expect(stripped).not.toContain("model_providers.kimchi");
  expect(stripped).not.toContain("model_provider = ");
  expect(stripped).not.toContain("Old");
  expect(stripped).not.toContain("Old ChatGPT");
  expect(stripped).not.toContain('model_catalog_json = "/old.json"');
  expect(stripped).toContain("[features]");
  expect(stripped).toContain("multi_agent = true");
  expect(stripped).toContain("[[projects]]");
  const merged = mergeCodexToml(existing, buildCodexToml("http://l/v1", "k", "m", "/c.json"));
  expect(merged.startsWith('model_provider = "kimchi"')).toBe(true);
  expect(merged.split("model_provider =").length - 1).toBe(1);
  expect(merged).toContain("[features]");
  expect(merged).toContain("[[projects]]");
});

test("mergeCodexToml keeps user top-level scalars above the provider table", () => {
  // Kimchi's own codex wiring leaves a top-level openai_base_url; merging it
  // under [model_providers.kimchi] would lose it and trip codex's strict parse.
  const existing = `model_provider = "kimchi"
model = "old"
model_catalog_json = "/old.json"
openai_base_url = "https://llm.kimchi.dev/openai/v1"

[model_providers.kimchi]
name = "Old"
base_url = "https://old.example/v1"

[mcp_servers.kimchi-mcp-gateway]
url = "https://api.cast.ai/mcp"
`;
  const merged = mergeCodexToml(existing, buildCodexToml("http://l/v1", "k", "m", "/c.json"));
  expect(merged.startsWith("model_provider = ")).toBe(true);
  const scalar = merged.indexOf("openai_base_url");
  expect(scalar).toBeGreaterThan(-1);
  expect(scalar).toBeLessThan(merged.indexOf("[model_providers.kimchi]"));
  const providerBody = merged.slice(
    merged.indexOf("[model_providers.kimchi]"),
    merged.indexOf("[mcp_servers.kimchi-mcp-gateway]"),
  );
  expect(providerBody).not.toContain("openai_base_url");
  expect(merged).toContain("[mcp_servers.kimchi-mcp-gateway]");
});

test("mergeCodexToml keeps commented table headers with their tables", () => {
  const existing = `openai_base_url = "https://llm.kimchi.dev/openai/v1"

[model_providers.kimchi] # legacy
base_url = "https://old.example/v1"

[features] # wip
multi_agent = true
`;
  const merged = mergeCodexToml(existing, buildCodexToml("http://l/v1", "k", "m", "/c.json"));
  // The commented legacy provider header is stripped and replaced by ours — exactly one stays.
  expect(merged).not.toContain("legacy");
  expect(merged.split("[model_providers.kimchi]").length - 1).toBe(1);
  // A table's keys stay under their (commented) header instead of becoming top-level scalars.
  const features = merged.indexOf("[features] # wip");
  expect(features).toBeGreaterThan(-1);
  expect(merged.indexOf("multi_agent = true")).toBeGreaterThan(features);
  expect(merged.indexOf("openai_base_url")).toBeLessThan(
    merged.indexOf("[model_providers.kimchi]"),
  );
});

test("enable leaves the person's search mode and feature settings untouched", async () => {
  process.env.KIMCHI_BASE_URL = modelsEndpoint();
  kimchiKey("castai_v1_key");
  mkdirSync(dirname(codexConfigPath()), { recursive: true });
  writeFileSync(
    codexConfigPath(),
    `web_search = "cached"

[features]
standalone_web_search = true
multi_agent = true

[plugins]
local = true
`,
  );
  const messages: string[] = [];
  const signIn = { apiUrl: "https://api.cast.ai", token: "castai_v1_key" };
  await enable(signIn, (message) => messages.push(message), null);
  const first = readFileSync(codexConfigPath(), "utf8");
  await enable(signIn, undefined, null);
  expect(readFileSync(codexConfigPath(), "utf8")).toBe(first);
  expect(first).toContain('web_search = "cached"');
  expect(first).not.toContain('web_search = "live"');
  expect(first.split("[features]").length - 1).toBe(1);
  expect(first).toContain("[features]\nstandalone_web_search = true\nmulti_agent = true");
  expect(first).toContain("[plugins]\nlocal = true");
  expect(messages.some((message) => message.includes("web_search"))).toBe(false);
  expect(messages.some((message) => message.includes("standalone_web_search"))).toBe(false);
  await disable();
  const restored = readFileSync(codexConfigPath(), "utf8");
  expect(restored).toContain('web_search = "cached"');
  expect(restored).toContain("standalone_web_search = true");
  expect(restored).toContain("multi_agent = true");
  expect(restored).toContain("[plugins]\nlocal = true");
});

test("llmBaseFor treats a scheme-less KIMCHI_BASE_URL as https", () => {
  // Workspace shells set values like llm.kimchi.dev without a scheme: https is implied.
  process.env.KIMCHI_BASE_URL = "llm.kimchi.dev";
  expect(llmBaseFor("https://api.cast.ai")).toBe("https://llm.kimchi.dev");
  expect(llmBaseFor("https://api.eu.cast.ai")).toBe("https://llm.kimchi.dev");
  process.env.KIMCHI_BASE_URL = "llm.kimchi.dev:8443/v2";
  expect(llmBaseFor("https://api.cast.ai")).toBe("https://llm.kimchi.dev:8443/v2");
  // A scheme is honored as given; a trailing slash is trimmed.
  process.env.KIMCHI_BASE_URL = "https://gateway.example.com/";
  expect(llmBaseFor("https://api.cast.ai")).toBe("https://gateway.example.com");
  // Plain http is honored for loopback only.
  process.env.KIMCHI_BASE_URL = "http://example.com";
  expect(llmBaseFor("https://api.cast.ai")).toBe("https://llm.kimchi.dev");
  process.env.KIMCHI_BASE_URL = "http://127.0.0.1:9999";
  expect(llmBaseFor("https://api.cast.ai")).toBe("http://127.0.0.1:9999");
  // An unparseable value falls back rather than breaking every fetch.
  process.env.KIMCHI_BASE_URL = "https://[invalid";
  expect(llmBaseFor("https://api.cast.ai")).toBe("https://llm.kimchi.dev");
  delete process.env.KIMCHI_BASE_URL;
  expect(llmBaseFor("https://app.kimchi.dev/api")).toBe("https://llm.kimchi.dev");
});

test("catalog and main-model resolution mirror Kimchi's selection", () => {
  const catalog = buildCodexCatalog(models);
  expect(catalog.models).toHaveLength(2);
  expect(catalog.models[0]).toMatchObject({
    slug: "minimax-m3",
    provider: "kimchi",
    context_window: 262144,
    supports_reasoning_summaries: true,
  });
  expect(catalog.models[0].supported_reasoning_levels.map((l) => l.effort)).toEqual([
    "low",
    "medium",
    "high",
  ]);
  expect(catalog.models[1].supports_reasoning_summaries).toBe(true);
  expect(catalog.models.every((model) => model.supports_search_tool)).toBe(true);
  expect(catalog.models.every((model) => model.web_search_tool_type === "text")).toBe(true);
  expect(resolveMainModel(models).slug).toBe("minimax-m3");
  expect(
    resolveMainModel([
      { ...models[1], is_serverless: false },
      {
        slug: "vision-model",
        display_name: "V",
        is_serverless: true,
        input_modalities: ["text", "image"],
        limits: { context_window: 10, max_output_tokens: 10 },
      },
    ]).slug,
  ).toBe("vision-model");
});

test("enable in proxy mode writes proxy URLs and never a real credential into the CLI configs", async () => {
  const llm = modelsEndpoint();
  process.env.KIMCHI_BASE_URL = llm;
  oauthCredential();
  const messages: string[] = [];
  await enable(oauthSignIn, (m) => messages.push(m));
  const claude = JSON.parse(readFileSync(claudeSettingsPath(), "utf8"));
  expect(claude.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:8766/anthropic");
  expect(claude.env.ANTHROPIC_API_KEY).toBe("");
  expect(claude.env.ANTHROPIC_AUTH_TOKEN).toBe("kimchi-gateway");
  // The beta kill-switch is deliberately not written: the telemetry collector
  // that feeds PR-cost usage attribution is beta-gated.
  expect(claude.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBeUndefined();
  // No model behind the gateway runs auto mode's server-side checks, so Claude Code makes its own classifier calls.
  expect(claude.env.CLAUDE_CODE_AUTO_MODE_SERVER).toBe("0");
  const codex = readFileSync(codexConfigPath(), "utf8");
  expect(codex).toContain('base_url = "http://127.0.0.1:8766/openai/v1"');
  expect(codex).not.toContain("id-token");
  expect(codex).not.toContain("refresh");
  expect(codex).not.toContain("requires_openai_auth");
  const catalog = JSON.parse(readFileSync(codexCatalogPath(), "utf8"));
  expect(catalog.models).toHaveLength(2);
  const state = loadGatewayState();
  expect(state.enabled).toBe(true);
  expect(state.mode).toBe("proxy");
  expect(state.port).toBe(8766);
  expect(messages.some((m) => m.includes("Gateway enabled"))).toBe(true);
});

/** Marks Claude Desktop installed: its main profile holds a config.json. Returns that profile's folder. */
function desktopInstalled(): string {
  const main = join(dirname(claudeDesktop3pData()), "Claude");
  mkdirSync(main, { recursive: true });
  writeFileSync(join(main, "config.json"), "{}");
  return main;
}
/** The configLibrary entry the app applies. */
function desktopEntry(): Record<string, unknown> {
  const library = join(claudeDesktop3pData(), "configLibrary");
  const meta = JSON.parse(readFileSync(join(library, "_meta.json"), "utf8"));
  return JSON.parse(readFileSync(join(library, `${meta.appliedId}.json`), "utf8"));
}
/** A Claude model: without one, enable leaves Claude Desktop as it is. */
const sonnet: GatewayModel[] = [
  { ...models[0]!, slug: "claude-sonnet-4-6", display_name: "Claude Sonnet 4.6" },
];
/** Serves the models with a Claude one and stores an OAuth sign-in, so enable wires Claude Desktop. */
function serveClaudeModels() {
  process.env.KIMCHI_BASE_URL = server((request) =>
    new URL(request.url).pathname === "/v1/models/metadata"
      ? Response.json({ models: [...models, ...sonnet] })
      : new Response("not found", { status: 404 }),
  );
  oauthCredential();
}

test("enable gives Claude Desktop only the Claude models, which it takes without a warning", async () => {
  desktopInstalled();
  const claude: GatewayModel[] = [
    { ...models[0]!, slug: "claude-sonnet-4-6", display_name: "Claude Sonnet 4.6" },
    { ...models[0]!, slug: "anthropic/claude-opus-4-6", display_name: "Claude Opus 4.6" },
  ];
  process.env.KIMCHI_BASE_URL = server((request) =>
    new URL(request.url).pathname === "/v1/models/metadata"
      ? Response.json({ models: [...models, ...claude] })
      : new Response("not found", { status: 404 }),
  );
  oauthCredential();
  await enable(oauthSignIn, () => {});
  expect(desktopEntry().inferenceModels).toEqual([
    { name: "claude-sonnet-4-6" },
    { name: "anthropic/claude-opus-4-6" },
  ]);
});

test.each(["api-key", "sso"])(
  "gateway setup with %s enrolls Desktop once, refreshes the pinned catalog, renews and rolls back",
  async (kind) => {
    const main = desktopInstalled();
    const key = "castai_v1_desktop-fixture";
    const sso = kind === "sso";
    const bearer = "desktop-sso-bearer";
    const signIn: SignIn = { apiUrl: "https://app.kimchi.dev/api", token: sso ? bearer : key };
    if (sso) {
      signIn.organizationId = org;
      const path = join(root, "home", ".config", "kimchi", "harness", "auth.json");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(
        path,
        JSON.stringify({
          "kimchi-dev": {
            type: "oauth",
            region: "us",
            tokenUrl: "https://login.kimchi.dev/oauth/token",
            clientId: "c",
            audience: "https://app.kimchi.dev",
            useIdToken: false,
            access: bearer,
            refresh: "desktop-sso-refresh",
            expires: Date.now() + 3600_000,
            orgId: org,
            orgName: "Org",
          },
        }),
      );
    } else {
      kimchiKey(key);
    }
    const auth = new Map<string, string>();
    const store: DesktopTokenStore = {
      get: async (id) => auth.get(id),
      save: async (id, token) => void auth.set(id, token),
      remove: async (id) => void auth.delete(id),
    };
    let acquired = 0;
    const setup = {
      renew: false,
      store,
      acquire: async () => `sk-ant-oat01-fixture-${++acquired}`,
    };
    let catalog = ["claude-sonnet-4-6", "claude-opus-5"];
    const attempts: Request[] = [];
    const normalFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.origin !== DESKTOP_OAUTH_UPSTREAM) return normalFetch(input, init);
        if (url.pathname === "/v1/models/metadata")
          return Response.json({ models: [...models, ...sonnet] });
        if (url.pathname === "/v1/models") {
          expect(request.headers.get("x-provider-name")).toBe("teams-test");
          expect(request.headers.get("x-api-key")).toBe(sso ? null : key);
          expect(request.headers.get("authorization")).toBe(sso ? `Bearer ${bearer}` : null);
          expect(request.headers.get("x-kimchi-organization-id")).toBe(sso ? org : null);
          expect(request.headers.has("x-kimchi-authorization")).toBe(false);
          return Response.json({
            data: catalog.map((id) => ({ id, provider_name: "teams-test", provider: "anthropic" })),
          });
        }
        attempts.push(request);
        return Response.json({}, { status: 401 });
      },
      { preconnect: normalFetch.preconnect },
    );
    const library = join(claudeDesktop3pData(), "configLibrary");
    const profile = () => {
      const meta = JSON.parse(readFileSync(join(library, "_meta.json"), "utf8"));
      return JSON.parse(readFileSync(join(library, `${meta.appliedId}.json`), "utf8"));
    };
    let daemon: Promise<void> | undefined;
    cleanups.push(() => {
      globalThis.fetch = normalFetch;
      delete process.env.KIMCHI_BRIDGE_DISABLE_POLL_MS;
    });
    try {
      // Upgrade an existing regular Desktop setup without losing the original rollback snapshot.
      await enable(signIn, undefined, null);
      await enable(signIn, undefined, null, setup);
      const first = loadGatewayState().desktopSubscription!;
      expect(acquired).toBe(1);
      expect(profile().inferenceModels.map(({ name }: { name: string }) => name)).toEqual(catalog);
      expect(profile().inferenceGatewayBaseUrl).toContain("/desktop-subscription/anthropic");
      for (const path of [gatewayStatePath(), join(library, "_meta.json")])
        expect(readFileSync(path, "utf8")).not.toContain(auth.get(first.credentialId)!);
      expect(JSON.stringify(profile())).not.toContain(auth.get(first.credentialId)!);

      catalog = ["claude-sonnet-4-6", "claude-haiku-4-5"];
      await enable(signIn, undefined, null, setup);
      expect(acquired).toBe(1);
      expect(profile().inferenceModels.map(({ name }: { name: string }) => name)).toEqual(catalog);
      const cliPaths = [claudeSettingsPath(), codexConfigPath(), codexCatalogPath()];
      const cliContents = cliPaths.map((path) => readFileSync(path, "utf8"));
      await setupClaudeDesktop({ ...setup, renew: true });
      expect(cliPaths.map((path) => readFileSync(path, "utf8"))).toEqual(cliContents);
      const refreshed = loadGatewayState().desktopSubscription!;
      expect(acquired).toBe(2);
      expect(refreshed.localKey).toBe(first.localKey);
      expect(auth.has(first.credentialId)).toBe(false);
      await expect(
        setupClaudeDesktop({
          ...setup,
          renew: true,
          acquire: async () => {
            throw new Error("authorization canceled");
          },
        }),
      ).rejects.toThrow("authorization canceled");
      expect(loadGatewayState().desktopSubscription).toEqual(refreshed);
      expect(attempts).toHaveLength(0);

      await using placeholder = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => new Response(),
      });
      const preferred = placeholder.port!;
      process.env.KIMCHI_GATEWAY_PORT = String(preferred);
      placeholder.stop(true);
      process.env.KIMCHI_BRIDGE_DISABLE_POLL_MS = "20";
      daemon = runDaemon(store);
      for (let i = 0; i < 100 && !(await health(preferred)).ok; i++) await Bun.sleep(10);
      const port = loadGatewayState().port!;
      expect(await health(port)).toMatchObject({ desktopSubscription: true, desktopSso: true });
      expect(loadCredential()).toBeUndefined();
      const base = `http://127.0.0.1:${port}/desktop-subscription/anthropic`;
      const headers = { authorization: `Bearer ${refreshed.localKey}` };
      const listed = await fetch(`${base}/v1/models`, { headers });
      expect(profile().inferenceGatewayBaseUrl).toBe(base);
      expect(cliPaths.map((path) => readFileSync(path, "utf8"))).toEqual(cliContents);
      expect((await listed.json()).data.map(({ id }: { id: string }) => id)).toEqual(catalog);
      const request = await fetch(`${base}/v1/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: catalog[1] }),
      });
      expect(request.status).toBe(401);
      expect(attempts).toHaveLength(1);
      expect(attempts[0].headers.get("authorization")).toBe(
        `Bearer ${auth.get(refreshed.credentialId)}`,
      );
      expect(attempts[0].headers.get("x-provider-name")).toBe("teams-test");
      expect(attempts[0].headers.get("x-routing-enabled")).toBe("false");
      expect(attempts[0].headers.get("x-api-key")).toBe(sso ? null : key);
      expect(attempts[0].headers.get("x-kimchi-authorization")).toBe(
        sso ? `Bearer ${bearer}` : null,
      );
      expect(attempts[0].headers.get("x-kimchi-organization-id")).toBe(sso ? org : null);
      expect((await attempts[0].json()).provider).toEqual({ allow_fallbacks: false });
    } finally {
      if (daemon) {
        saveGatewayState({ ...loadGatewayState(), enabled: false, pid: undefined });
        await daemon;
      }
      await disable(undefined, store);
    }
    expect(auth.size).toBe(0);
    expect(existsSync(join(root, "state", "desktop-kimchi-sso.json"))).toBe(false);
    expect(
      JSON.parse(readFileSync(join(main, "claude_desktop_config.json"), "utf8")).deploymentMode,
    ).toBeUndefined();
  },
);

test("Desktop-only setup works with just the subscription catalog and preserves CLI files on rollback", async () => {
  desktopInstalled();
  kimchiKey("castai_v1_desktop-fixture");
  const cliPaths = [claudeSettingsPath(), codexConfigPath(), codexCatalogPath()];
  const cliContents = [
    JSON.stringify({
      env: { ANTHROPIC_AUTH_TOKEN: "kimchi-gateway", ANTHROPIC_MODEL: "personal" },
    }),
    'model_provider = "personal"\n',
    JSON.stringify({ models: [{ slug: "personal" }] }),
  ];
  for (const [index, path] of cliPaths.entries()) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, cliContents[index]);
  }
  const auth = new Map<string, string>();
  const store: DesktopTokenStore = {
    get: async (id) => auth.get(id),
    save: async (id, token) => void auth.set(id, token),
    remove: async (id) => void auth.delete(id),
  };
  const loadModels = async () => [
    { type: "model" as const, id: sonnet[0].slug, display_name: "Sonnet" },
  ];
  let acquired = 0;
  const setup = {
    renew: false,
    store,
    loadModels,
    acquire: async () => {
      acquired++;
      return "sk-ant-oat01-desktop-only-fixture";
    },
  };
  // The targeted path must not fetch the shared model feed or rewrite an existing CLI configuration.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname !== "127.0.0.1") throw new Error("unexpected upstream fetch");
      return originalFetch(input, init);
    },
    { preconnect: originalFetch.preconnect },
  );
  try {
    await expect(setupClaudeDesktop({ ...setup, loadModels: async () => [] })).rejects.toThrow(
      "access to the subscription catalog",
    );
    expect(loadGatewayState().enabled).toBeUndefined();
    await setupClaudeDesktop(setup);
    await setupClaudeDesktop(setup);
    expect(acquired).toBe(1);
    expect(loadGatewayState().cliSetup).toBe("none");
    ensureClaudeAutoMode();
    expect(cliPaths.map((path) => readFileSync(path, "utf8"))).toEqual(cliContents);
    await disable(undefined, store);
    expect(auth.size).toBe(0);
    expect(cliPaths.map((path) => readFileSync(path, "utf8"))).toEqual(cliContents);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("without a Claude model enable leaves Claude Desktop as it was", async () => {
  const main = desktopInstalled();
  process.env.KIMCHI_BASE_URL = modelsEndpoint();
  oauthCredential();
  await enable(oauthSignIn, () => {});
  expect(existsSync(join(claudeDesktop3pData(), "configLibrary"))).toBe(false);
  expect(existsSync(join(main, "claude_desktop_config.json"))).toBe(false);
});

test("the proxy's rewrite drops the models an older bridge gave Claude Desktop", () => {
  desktopInstalled();
  const library = join(claudeDesktop3pData(), "configLibrary"),
    id = "11111111-2222-4333-8444-555555555555";
  mkdirSync(library, { recursive: true });
  writeFileSync(
    join(library, "_meta.json"),
    JSON.stringify({ appliedId: id, entries: [{ id, name: "Kimchi Gateway" }] }),
  );
  writeFileSync(
    join(library, `${id}.json`),
    JSON.stringify({
      inferenceProvider: "gateway",
      inferenceGatewayBaseUrl: "http://127.0.0.1:8766/anthropic",
      inferenceModels: [{ name: "glm-5.3" }, { name: "claude-sonnet-4-6" }, { name: "kimi-k3" }],
    }),
  );
  rewriteClaudeDesktopConfig("http://127.0.0.1:8767/anthropic");
  expect(desktopEntry()).toMatchObject({
    inferenceGatewayBaseUrl: "http://127.0.0.1:8767/anthropic",
    inferenceModels: [{ name: "claude-sonnet-4-6" }],
  });
});

test("enable twice, then disable, restores Claude Desktop's own configuration", async () => {
  const main = desktopInstalled();
  serveClaudeModels();
  await enable(oauthSignIn, () => {});
  await enable(oauthSignIn, () => {}); // e.g. a second sign-in runs enable again
  // The re-enable keeps the first enable's snapshot: the recomputed one would
  // record the bridge's own 3P mode and entry as the person's.
  const snapshot = loadGatewayState().previous?.claudeDesktop;
  expect(snapshot?.mode).toBeNull();
  expect(snapshot?.appliedId).toBeNull();
  await disable(() => {});
  const config = JSON.parse(readFileSync(join(main, "claude_desktop_config.json"), "utf8"));
  expect(config.deploymentMode).toBeUndefined();
  const library = join(claudeDesktop3pData(), "configLibrary");
  const meta = JSON.parse(readFileSync(join(library, "_meta.json"), "utf8"));
  expect(meta.appliedId).toBeUndefined();
  expect(meta.entries).toEqual([]);
  expect(readdirSync(library)).toEqual(["_meta.json"]);
});

test("disable repairs a snapshot an older bridge saved after two enables", async () => {
  const main = desktopInstalled();
  // The older bridge's second enable recomputed the snapshot after its own
  // first one, so it recorded the bridge's entry as the applied one.
  writeClaudeDesktopConfig("http://127.0.0.1:8766/anthropic", sonnet);
  const damaged = writeClaudeDesktopConfig("http://127.0.0.1:8766/anthropic", sonnet);
  if (!damaged) throw new Error("the desktop writer returned no snapshot");
  expect(damaged.appliedId).toBe(damaged.entryId);
  saveGatewayState({
    enabled: true,
    mode: "proxy",
    port: 8766,
    previous: { claudeDesktop: damaged },
  });
  await disable(() => {});
  // The person's own setup is unrecoverable from such a snapshot, so the
  // disable restores the app default.
  const config = JSON.parse(readFileSync(join(main, "claude_desktop_config.json"), "utf8"));
  expect(config.deploymentMode).toBeUndefined();
  const library = join(claudeDesktop3pData(), "configLibrary");
  const meta = JSON.parse(readFileSync(join(library, "_meta.json"), "utf8"));
  expect(meta.appliedId).toBeUndefined();
  expect(meta.entries).toEqual([]);
  expect(readdirSync(library)).toEqual(["_meta.json"]);
});

test("enable twice, then disable, applies the person's own Claude Desktop entry again", async () => {
  const main = desktopInstalled();
  const library = join(claudeDesktop3pData(), "configLibrary"),
    work = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  mkdirSync(library, { recursive: true });
  writeFileSync(
    join(library, "_meta.json"),
    JSON.stringify({ appliedId: work, entries: [{ id: work, name: "Work" }] }),
  );
  writeFileSync(
    join(library, `${work}.json`),
    JSON.stringify({
      inferenceProvider: "gateway",
      inferenceGatewayBaseUrl: "https://work.example.invalid/anthropic",
    }),
  );
  writeFileSync(join(main, "claude_desktop_config.json"), JSON.stringify({ deploymentMode: "3p" }));
  serveClaudeModels();
  await enable(oauthSignIn, () => {});
  await enable(oauthSignIn, () => {});
  await disable(() => {});
  const config = JSON.parse(readFileSync(join(main, "claude_desktop_config.json"), "utf8"));
  expect(config.deploymentMode).toBe("3p");
  const meta = JSON.parse(readFileSync(join(library, "_meta.json"), "utf8"));
  expect(meta.appliedId).toBe(work);
  expect(meta.entries).toEqual([{ id: work, name: "Work" }]);
});

test("disable gives back a Kimchi Gateway entry the person applied before enabling", async () => {
  const main = desktopInstalled();
  const library = join(claudeDesktop3pData(), "configLibrary"),
    id = "11111111-2222-4333-8444-555555555555";
  mkdirSync(library, { recursive: true });
  // The person's own entry under the bridge's entry name, with their own gateway and key.
  const own = JSON.stringify({
    inferenceProvider: "gateway",
    inferenceGatewayBaseUrl: "https://llm.example.invalid/anthropic",
    inferenceGatewayApiKey: "the-person's-own-key",
  });
  writeFileSync(
    join(library, "_meta.json"),
    JSON.stringify({ appliedId: id, entries: [{ id, name: "Kimchi Gateway" }] }),
  );
  writeFileSync(join(library, `${id}.json`), own);
  writeFileSync(join(main, "claude_desktop_config.json"), JSON.stringify({ deploymentMode: "3p" }));
  serveClaudeModels();
  await enable(oauthSignIn, () => {});
  await disable(() => {});
  const config = JSON.parse(readFileSync(join(main, "claude_desktop_config.json"), "utf8"));
  expect(config.deploymentMode).toBe("3p");
  expect(existsSync(join(library, `${id}.json`))).toBe(true);
  expect(readFileSync(join(library, `${id}.json`), "utf8")).toBe(own);
  expect(JSON.parse(readFileSync(join(library, "_meta.json"), "utf8")).appliedId).toBe(id);
});

test("repairing an older bridge's snapshot keeps an entry the person applied since", async () => {
  desktopInstalled();
  writeClaudeDesktopConfig("http://127.0.0.1:8766/anthropic", sonnet);
  const damaged = writeClaudeDesktopConfig("http://127.0.0.1:8766/anthropic", sonnet);
  if (!damaged) throw new Error("the desktop writer returned no snapshot");
  saveGatewayState({
    enabled: true,
    mode: "proxy",
    port: 8766,
    previous: { claudeDesktop: damaged },
  });
  // Since that enable, the person has switched Claude Desktop to an entry of their own.
  const library = join(claudeDesktop3pData(), "configLibrary"),
    work = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const meta = JSON.parse(readFileSync(join(library, "_meta.json"), "utf8"));
  meta.entries.push({ id: work, name: "Work" });
  meta.appliedId = work;
  writeFileSync(join(library, "_meta.json"), JSON.stringify(meta));
  writeFileSync(join(library, `${work}.json`), "{}");
  await disable(() => {});
  const after = JSON.parse(readFileSync(join(library, "_meta.json"), "utf8"));
  expect(after.appliedId).toBe(work);
  expect(after.entries).toEqual([{ id: work, name: "Work" }]);
});

test("enable with an API key routes through the local proxy and keeps the key out of the CLI configs", async () => {
  const llm = modelsEndpoint();
  process.env.KIMCHI_BASE_URL = llm;
  kimchiKey("castai_v1_key");
  await enable({ apiUrl: "https://api.cast.ai", token: "castai_v1_key" }, undefined, null);
  const claude = JSON.parse(readFileSync(claudeSettingsPath(), "utf8"));
  expect(claude.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:8766/anthropic");
  expect(claude.env.ANTHROPIC_AUTH_TOKEN).not.toBe("castai_v1_key");
  const codex = readFileSync(codexConfigPath(), "utf8");
  expect(codex).toContain('base_url = "http://127.0.0.1:8766/openai/v1"');
  expect(codex).not.toContain("castai_v1_key");
  expect(loadGatewayState().mode).toBe("proxy");
  expect(existsSync(credentialPath())).toBe(false);
});

test("enable accepts ChatGPT subscription rows with org-bound CAST AI SSO", async () => {
  process.env.KIMCHI_BASE_URL = modelsEndpoint([
    ...models,
    { ...models[1], slug: "auto", display_name: "Auto", provider: "ai-enabler" },
    { ...models[1], slug: "gpt-5.5", display_name: "GPT 5.5", provider: "chatgpt" },
  ]);
  oauthCredential();
  const authBefore = chatGPTLogin();
  await enable(oauthSignIn);
  const codex = readFileSync(codexConfigPath(), "utf8");
  expect(codex).toContain("requires_openai_auth = true");
  expect(codex).not.toContain("id-token");
  expect(codex).not.toContain("access");
  const catalog = JSON.parse(readFileSync(codexCatalogPath(), "utf8"));
  expect(catalog.routes).toEqual({
    "minimax-m3": "kimchi-dev",
    "kimi-k2.6": "kimchi-dev",
    auto: "kimchi-dev/openai-codex",
    "gpt-5.5": "kimchi-dev/openai-codex",
  });
  expect(readFileSync(join(root, "home", ".codex", "auth.json"), "utf8")).toBe(authBefore);
});

test("setup with both credentials is idempotent and migrates old Codex providers", async () => {
  const feed = [
    { ...models[0], provider: "openai" },
    { ...models[1], slug: "gpt-5.4", display_name: "GPT 5.4", provider: "chatgpt" },
  ];
  process.env.KIMCHI_BASE_URL = modelsEndpoint(feed);
  kimchiKey("castai_v1_key");
  const authBefore = chatGPTLogin();
  mkdirSync(dirname(codexConfigPath()), { recursive: true });
  writeFileSync(
    codexConfigPath(),
    `model_provider = "kimchi_chatgpt"
model = "old"
model_catalog_json = "/old.json"
custom_scalar = "keep"
multiline = """
first
[not_a_header]
"""

[model_providers.kimchi]
base_url = "https://old.example/v1"

[model_providers.kimchi_chatgpt]
base_url = "https://old.example/v1"
requires_openai_auth = true

[model_providers.unrelated]
base_url = "https://elsewhere.example/v1"
custom_nested = "keep"

[[projects]]
name = "p"
path = "/p"

[plugins]
enabled = true

[features]
multi_agent = true

[marketplaces]
local = true
`,
  );
  const signIn = { apiUrl: "https://api.cast.ai", token: "castai_v1_key" };
  await enable(signIn, undefined, null);
  const firstToml = readFileSync(codexConfigPath(), "utf8");
  const firstCatalog = readFileSync(codexCatalogPath(), "utf8");
  await enable(signIn, undefined, null);
  expect(readFileSync(codexConfigPath(), "utf8")).toBe(firstToml);
  expect(readFileSync(codexCatalogPath(), "utf8")).toBe(firstCatalog);
  expect(firstToml).toContain('http_headers = { Authorization = "Bearer kimchi-gateway" }');
  expect(firstToml).toContain("requires_openai_auth = true");
  expect(firstToml).not.toContain("web_search");
  expect(firstToml).toContain("[features]\nmulti_agent = true");
  expect(firstToml).not.toContain("standalone_web_search");
  expect(firstToml).not.toContain("castai_v1_key");
  expect(firstToml).not.toContain("KIMCHI_API_KEY");
  expect(firstToml).not.toContain("env_key");
  expect(firstToml).not.toContain("env_http_headers");
  expect(firstToml).not.toContain("model_providers.kimchi_chatgpt");
  expect(firstToml.split("[model_providers.kimchi]").length - 1).toBe(1);
  for (const kept of [
    'custom_scalar = "keep"',
    "first\n[not_a_header]",
    "[model_providers.unrelated]",
    'custom_nested = "keep"',
    "[[projects]]",
    "[plugins]",
    "[features]",
    "[marketplaces]",
  ])
    expect(firstToml).toContain(kept);
  const catalog = JSON.parse(firstCatalog);
  expect(catalog.routes).toEqual({
    "minimax-m3": "kimchi-dev",
    "gpt-5.4": "kimchi-dev/openai-codex",
  });
  expect(catalog.models.every((model: { provider: string }) => model.provider === "kimchi")).toBe(
    true,
  );
  expect(readFileSync(join(root, "home", ".codex", "auth.json"), "utf8")).toBe(authBefore);
  await disable();
  const restored = readFileSync(codexConfigPath(), "utf8");
  expect(restored).not.toContain("model_provider =");
  expect(restored).not.toContain("model_providers.kimchi");
  expect(restored).not.toContain("model_providers.kimchi_chatgpt");
  expect(restored).toContain("[model_providers.unrelated]");
  expect(restored).toContain("[[projects]]");
  expect(restored).toContain("[plugins]");
  expect(restored).toContain("[features]");
  expect(restored).toContain("multi_agent = true");
  expect(restored).not.toContain("standalone_web_search");
  expect(restored).toContain("[marketplaces]");
  expect(restored).toContain("first\n[not_a_header]");
  expect(existsSync(codexCatalogPath())).toBe(false);
  expect(readFileSync(join(root, "home", ".codex", "auth.json"), "utf8")).toBe(authBefore);
});

test("enable refreshes catalogue rows, metadata, and route mappings from the feed", async () => {
  let feed = [
    { ...models[0], provider: "openai" },
    { ...models[1], slug: "old-chat", display_name: "Old Chat", provider: "chatgpt" },
  ];
  process.env.KIMCHI_BASE_URL = server((request) =>
    new URL(request.url).pathname === "/v1/models/metadata"
      ? Response.json({ models: feed })
      : new Response("not found", { status: 404 }),
  );
  kimchiKey("castai_v1_key");
  chatGPTLogin();
  const signIn = { apiUrl: "https://api.cast.ai", token: "castai_v1_key" };
  await enable(signIn, undefined, null);
  feed = [
    { ...models[0], display_name: "MiniMax changed", provider: "openai" },
    { ...models[1], slug: "new-chat", display_name: "New Chat", provider: "chatgpt" },
  ];
  await enable(signIn, undefined, null);
  const catalog = JSON.parse(readFileSync(codexCatalogPath(), "utf8"));
  expect(catalog.models.map((model: { slug: string }) => model.slug)).toEqual([
    "minimax-m3",
    "new-chat",
  ]);
  expect(catalog.models[0].display_name).toBe("MiniMax changed");
  expect(catalog.routes).toEqual({
    "minimax-m3": "kimchi-dev",
    "new-chat": "kimchi-dev/openai-codex",
  });
});

test("an API-key sign-in's region picks the gateway behind the proxy (no KIMCHI_BASE_URL)", async () => {
  delete process.env.KIMCHI_BASE_URL;
  const original = globalThis.fetch;
  const fetched: string[] = [];
  const stub = (async (input: any) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.href : String(input);
    fetched.push(url);
    if (url.includes("/v1/models/metadata"))
      return Response.json({
        models: [
          {
            slug: "minimax-m3",
            is_serverless: true,
            limits: { context_window: 262144, max_output_tokens: 32768 },
          },
        ],
      });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  globalThis.fetch = stub;
  try {
    kimchiKey("castai_v1_key", "us");
    await enable({ apiUrl: "https://app.kimchi.dev/api", token: "castai_v1_key" }, undefined, null);
    expect(fetched.some((url) => url.startsWith("https://llm.kimchi.dev/"))).toBe(true);
    expect(loadGatewayState().mode).toBe("proxy");
    await disable();
    kimchiKey("castai_v1_key", "eu");
    await enable(
      { apiUrl: "https://app.eu.kimchi.dev/api", token: "castai_v1_key" },
      undefined,
      null,
    );
    expect(fetched.some((url) => url.startsWith("https://llm.eu.kimchi.dev/"))).toBe(true);
  } finally {
    globalThis.fetch = original;
  }
});

test("enable refuses a key that only KIMCHI_API_KEY holds, which the proxy daemon never sees", async () => {
  process.env.KIMCHI_BASE_URL = modelsEndpoint();
  await expect(
    enable({ apiUrl: "https://app.kimchi.dev/api", token: "castai_v1_key" }, undefined, null),
  ).rejects.toThrow("the gateway proxy needs a saved sign-in");
  expect(existsSync(claudeSettingsPath())).toBe(false);
  expect(existsSync(codexConfigPath())).toBe(false);
});

test("enable without a sign-in leaves nothing written", async () => {
  await expect(enable({ apiUrl: "", token: "" }, undefined, null)).rejects.toThrow(
    "run kimchi-bridge login before enabling the gateway",
  );
  expect(existsSync(claudeSettingsPath())).toBe(false);
  expect(existsSync(codexConfigPath())).toBe(false);
});

test("disable restores pre-existing values, removes the catalog, and stops the proxy mode", async () => {
  const llm = modelsEndpoint();
  process.env.KIMCHI_BASE_URL = llm;
  mkdirSync(join(root, "home", ".claude"), { recursive: true });
  mkdirSync(join(root, "home", ".codex"), { recursive: true });
  writeFileSync(
    claudeSettingsPath(),
    JSON.stringify({
      env: { ANTHROPIC_BASE_URL: "https://old-gateway.example", ANTHROPIC_CUSTOM: "keep" },
      other: true,
    }),
  );
  writeFileSync(
    codexConfigPath(),
    `model = "gpt-5"\nmodel_reasoning_effort = "high"\n\n[features]\nmulti_agent = true\n`,
  );
  const authBefore = chatGPTLogin();
  oauthCredential();
  await enable(oauthSignIn);
  await disable();
  const claude = JSON.parse(readFileSync(claudeSettingsPath(), "utf8"));
  expect(claude.env.ANTHROPIC_BASE_URL).toBe("https://old-gateway.example");
  expect(claude.env.ANTHROPIC_CUSTOM).toBe("keep");
  expect(claude.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
  expect(claude.env.CLAUDE_CODE_AUTO_MODE_SERVER).toBeUndefined();
  expect(claude.other).toBe(true);
  const codex = readFileSync(codexConfigPath(), "utf8");
  expect(codex).toContain('model = "gpt-5"');
  expect(codex).not.toContain("model_providers.kimchi");
  expect(codex).toContain("[features]");
  expect(existsSync(codexCatalogPath())).toBe(false);
  expect(readFileSync(join(root, "home", ".codex", "auth.json"), "utf8")).toBe(authBefore);
  expect(loadGatewayState().enabled).toBe(false);
});

test("a gateway enabled before the auto-mode setting gets it once, and disable removes it again", async () => {
  process.env.KIMCHI_BASE_URL = modelsEndpoint();
  oauthCredential();
  await enable(oauthSignIn);
  // As an older bridge left it: no auto-mode setting and no earlier value recorded for it.
  const settings = JSON.parse(readFileSync(claudeSettingsPath(), "utf8"));
  delete settings.env.CLAUDE_CODE_AUTO_MODE_SERVER;
  writeFileSync(claudeSettingsPath(), JSON.stringify(settings));
  const state = loadGatewayState();
  delete state.previous?.claude?.CLAUDE_CODE_AUTO_MODE_SERVER;
  saveGatewayState(state);
  ensureClaudeAutoMode();
  ensureClaudeAutoMode();
  expect(
    JSON.parse(readFileSync(claudeSettingsPath(), "utf8")).env.CLAUDE_CODE_AUTO_MODE_SERVER,
  ).toBe("0");
  await disable();
  const after = JSON.parse(readFileSync(claudeSettingsPath(), "utf8"));
  expect(after.env.CLAUDE_CODE_AUTO_MODE_SERVER).toBeUndefined();
  expect(after.env.ANTHROPIC_BASE_URL).toBeUndefined();
});

test("the auto-mode setting is added only through the proxy, and a person's own value stays", () => {
  mkdirSync(join(root, "home", ".claude"), { recursive: true });
  writeFileSync(claudeSettingsPath(), JSON.stringify({ env: {} }));
  ensureClaudeAutoMode();
  expect(
    JSON.parse(readFileSync(claudeSettingsPath(), "utf8")).env.CLAUDE_CODE_AUTO_MODE_SERVER,
  ).toBeUndefined();
  saveGatewayState({ enabled: true, mode: "proxy", port: 8766 });
  writeFileSync(
    claudeSettingsPath(),
    JSON.stringify({ env: { CLAUDE_CODE_AUTO_MODE_SERVER: "1" } }),
  );
  ensureClaudeAutoMode();
  expect(
    JSON.parse(readFileSync(claudeSettingsPath(), "utf8")).env.CLAUDE_CODE_AUTO_MODE_SERVER,
  ).toBe("1");
});

test("an organization without Claude routes gets Claude Code the models it has, until disable", async () => {
  process.env.KIMCHI_BASE_URL = modelsEndpoint([
    ...models,
    { ...models[1], slug: "deepseek-v4-flash-0731", is_serverless: false },
  ]);
  oauthCredential();
  await enable(oauthSignIn);
  const env = () => JSON.parse(readFileSync(claudeSettingsPath(), "utf8")).env;
  expect(env().ANTHROPIC_MODEL).toBe("minimax-m3");
  expect(env().ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("deepseek-v4-flash-0731");
  expect(env().CLAUDE_CODE_AUTO_MODE_MODEL).toBe("deepseek-v4-flash-0731");
  await disable();
  expect(env().ANTHROPIC_MODEL).toBeUndefined();
  expect(env().ANTHROPIC_DEFAULT_HAIKU_MODEL).toBeUndefined();
  expect(env().CLAUDE_CODE_AUTO_MODE_MODEL).toBeUndefined();
});

test("Claude routes keep Claude Code's own models, and a person's model stays", async () => {
  process.env.KIMCHI_BASE_URL = modelsEndpoint([
    ...models,
    { ...models[1], slug: "claude-sonnet-5", is_serverless: false },
  ]);
  oauthCredential();
  await enable(oauthSignIn);
  const env = () => JSON.parse(readFileSync(claudeSettingsPath(), "utf8")).env;
  expect(env().ANTHROPIC_MODEL).toBeUndefined();
  expect(env().CLAUDE_CODE_AUTO_MODE_MODEL).toBeUndefined();
  await disable();

  process.env.KIMCHI_BASE_URL = modelsEndpoint();
  writeFileSync(claudeSettingsPath(), JSON.stringify({ env: { ANTHROPIC_MODEL: "glm-5.3" } }));
  await enable(oauthSignIn);
  expect(env().ANTHROPIC_MODEL).toBe("glm-5.3");
  await disable();
  expect(env().ANTHROPIC_MODEL).toBe("glm-5.3");
});

test("re-enable after the org gains Claude routes removes the bridge's model choice", async () => {
  process.env.KIMCHI_BASE_URL = modelsEndpoint([
    ...models,
    { ...models[1], slug: "deepseek-v4-flash-0731", is_serverless: false },
  ]);
  oauthCredential();
  await enable(oauthSignIn);
  const env = () => JSON.parse(readFileSync(claudeSettingsPath(), "utf8")).env;
  expect(env().ANTHROPIC_MODEL).toBe("minimax-m3");
  // The organization adds Claude routes; a second sign-in runs enable again.
  process.env.KIMCHI_BASE_URL = modelsEndpoint([
    ...models,
    { ...models[1], slug: "claude-sonnet-5", is_serverless: false },
  ]);
  await enable(oauthSignIn);
  expect(env().ANTHROPIC_MODEL).toBeUndefined();
  expect(env().ANTHROPIC_DEFAULT_HAIKU_MODEL).toBeUndefined();
  expect(env().CLAUDE_CODE_AUTO_MODE_MODEL).toBeUndefined();
  expect(env().ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:8766/anthropic");
  expect(loadGatewayState().wrote?.claude).toEqual({});
  await disable();
  expect(env().ANTHROPIC_BASE_URL).toBeUndefined();
  expect(loadGatewayState().wrote).toBeUndefined();
});

test("re-enable after the model list changes updates the bridge's choice, not the person's", async () => {
  process.env.KIMCHI_BASE_URL = modelsEndpoint([
    ...models,
    { ...models[1], slug: "deepseek-v4-flash-0731", is_serverless: false },
  ]);
  oauthCredential();
  await enable(oauthSignIn);
  // The person makes the background model their own while the gateway runs.
  const settings = JSON.parse(readFileSync(claudeSettingsPath(), "utf8"));
  settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = "glm-4.7-flash";
  writeFileSync(claudeSettingsPath(), JSON.stringify(settings));
  // The main model and the small model both change.
  process.env.KIMCHI_BASE_URL = modelsEndpoint([
    models[1],
    { ...models[1], slug: "deepseek-v4.1-flash-1017", is_serverless: false },
  ]);
  await enable(oauthSignIn);
  const env = () => JSON.parse(readFileSync(claudeSettingsPath(), "utf8")).env;
  expect(env().ANTHROPIC_MODEL).toBe("kimi-k2.6");
  expect(env().CLAUDE_CODE_AUTO_MODE_MODEL).toBe("deepseek-v4.1-flash-1017");
  expect(env().ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("glm-4.7-flash");
  expect(loadGatewayState().wrote?.claude).toEqual({
    ANTHROPIC_MODEL: "kimi-k2.6",
    CLAUDE_CODE_AUTO_MODE_MODEL: "deepseek-v4.1-flash-1017",
  });
});

test("the small model is one known to answer directly, never just any model that does not reason", async () => {
  // Like the gateway's embedding models: marked as not reasoning, and answering no chat request.
  const embedding = {
    ...models[1],
    slug: "bge-m3",
    reasoning: false,
    limits: { context_window: 8192, max_output_tokens: 0 },
  };
  const known = (slug: string) => ({ ...models[1], slug, is_serverless: false });
  process.env.KIMCHI_BASE_URL = modelsEndpoint([
    ...models,
    embedding,
    known("deepseek-v4.1-flash-1017"),
    known("deepseek-v4-flash-0731"),
  ]);
  oauthCredential();
  await enable(oauthSignIn);
  const env = () => JSON.parse(readFileSync(claudeSettingsPath(), "utf8")).env;
  // The bridge's order decides, not the list's.
  expect(env().CLAUDE_CODE_AUTO_MODE_MODEL).toBe("deepseek-v4-flash-0731");
  // Kimchi's own small model leaves the list: the second known one takes over.
  process.env.KIMCHI_BASE_URL = modelsEndpoint([
    ...models,
    embedding,
    known("deepseek-v4.1-flash-1017"),
  ]);
  await enable(oauthSignIn);
  expect(env().ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("deepseek-v4.1-flash-1017");
  expect(env().CLAUDE_CODE_AUTO_MODE_MODEL).toBe("deepseek-v4.1-flash-1017");
  // Neither is listed: no model goes on the background checks.
  process.env.KIMCHI_BASE_URL = modelsEndpoint([...models, embedding]);
  await enable(oauthSignIn);
  expect(env().ANTHROPIC_MODEL).toBe("minimax-m3");
  expect(env().ANTHROPIC_DEFAULT_HAIKU_MODEL).toBeUndefined();
  expect(env().CLAUDE_CODE_AUTO_MODE_MODEL).toBeUndefined();
});

const claudeEnv = () => JSON.parse(readFileSync(claudeSettingsPath(), "utf8")).env ?? {};
/**
 * Starts the daemon over CLI settings an older bridge wired to its proxy, with no model choice, and
 * waits until it writes a main model. `stopDaemon` stops it and drops its pid: it ran in this test's
 * process, which a separate daemon that exited would not leave for disable to signal.
 */
async function daemonOverOlderWiring(previous?: GatewayState["previous"]) {
  process.env.KIMCHI_BASE_URL = modelsEndpoint([
    ...models,
    { ...models[1], slug: "deepseek-v4-flash-0731", is_serverless: false },
  ]);
  oauthCredential();
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("x") });
  const port = probe.port;
  probe.stop(true);
  process.env.KIMCHI_GATEWAY_PORT = String(port);
  process.env.KIMCHI_BRIDGE_DISABLE_POLL_MS = "20";
  cleanups.push(() => {
    process.env.KIMCHI_GATEWAY_PORT = "";
    delete process.env.KIMCHI_BRIDGE_DISABLE_POLL_MS;
  });
  saveGatewayState({ enabled: true, mode: "proxy", port, ...(previous ? { previous } : {}) });
  mkdirSync(join(root, "home", ".claude"), { recursive: true });
  writeFileSync(
    claudeSettingsPath(),
    JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}/anthropic`,
        ANTHROPIC_API_KEY: "",
        ANTHROPIC_AUTH_TOKEN: "kimchi-gateway",
        CLAUDE_CODE_AUTO_MODE_SERVER: "0",
      },
    }),
  );
  const run = runDaemon();
  for (let i = 0; i < 500 && claudeEnv().ANTHROPIC_MODEL === undefined; i++) await Bun.sleep(10);
  const stopDaemon = async () => {
    saveGatewayState({ ...loadGatewayState(), enabled: false });
    await run;
    saveGatewayState({ ...loadGatewayState(), pid: undefined });
  };
  return { stopDaemon };
}
// The snapshot an rc.19 or older bridge's enable took, plus the auto-mode key a later upgrade added:
// it has no model keys, so disable restores none of them.
const rc19Snapshot = {
  ANTHROPIC_BASE_URL: null,
  ANTHROPIC_API_KEY: null,
  ANTHROPIC_AUTH_TOKEN: null,
  CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: null,
  CLAUDE_CODE_AUTO_MODE_SERVER: null,
};

test("an existing proxy user gets the models when the daemon starts", async () => {
  // As an older bridge left the gateway: wired to a proxy, but with no model choice and no record of one.
  const { stopDaemon } = await daemonOverOlderWiring();
  expect(claudeEnv().ANTHROPIC_MODEL).toBe("minimax-m3");
  expect(claudeEnv().ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("deepseek-v4-flash-0731");
  expect(claudeEnv().CLAUDE_CODE_AUTO_MODE_MODEL).toBe("deepseek-v4-flash-0731");
  expect(loadGatewayState().wrote?.claude).toEqual({
    ANTHROPIC_MODEL: "minimax-m3",
    ANTHROPIC_DEFAULT_HAIKU_MODEL: "deepseek-v4-flash-0731",
    CLAUDE_CODE_AUTO_MODE_MODEL: "deepseek-v4-flash-0731",
  });
  await stopDaemon();
});

test("disable removes the models the daemon gave a gateway an rc.19 bridge enabled", async () => {
  const { stopDaemon } = await daemonOverOlderWiring({ claude: rc19Snapshot });
  expect(claudeEnv().ANTHROPIC_MODEL).toBe("minimax-m3");
  await stopDaemon();
  await disable();
  // Claude Code is back on the person's own provider: no Kimchi model may be left behind.
  expect(claudeEnv()).toEqual({});
});

test("re-enable removes the models an rc.21 bridge wrote once the org gains Claude routes", async () => {
  oauthCredential();
  // rc.21 snapshotted the model keys as absent, wrote them, and kept no record of writing them.
  saveGatewayState({
    enabled: true,
    mode: "proxy",
    port: 8766,
    previous: {
      claude: {
        ...rc19Snapshot,
        CLAUDE_CODE_AUTO_MODE_MODEL: null,
        ANTHROPIC_MODEL: null,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: null,
      },
    },
  });
  mkdirSync(join(root, "home", ".claude"), { recursive: true });
  writeFileSync(
    claudeSettingsPath(),
    JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: "http://127.0.0.1:8766/anthropic",
        ANTHROPIC_API_KEY: "",
        ANTHROPIC_AUTH_TOKEN: "kimchi-gateway",
        CLAUDE_CODE_AUTO_MODE_SERVER: "0",
        ANTHROPIC_MODEL: "minimax-m3",
        ANTHROPIC_DEFAULT_HAIKU_MODEL: "deepseek-v4-flash-0731",
        CLAUDE_CODE_AUTO_MODE_MODEL: "deepseek-v4-flash-0731",
      },
    }),
  );
  process.env.KIMCHI_BASE_URL = modelsEndpoint([
    ...models,
    { ...models[1], slug: "claude-sonnet-5", is_serverless: false },
  ]);
  await enable(oauthSignIn);
  expect(claudeEnv().ANTHROPIC_MODEL).toBeUndefined();
  expect(claudeEnv().ANTHROPIC_DEFAULT_HAIKU_MODEL).toBeUndefined();
  expect(claudeEnv().CLAUDE_CODE_AUTO_MODE_MODEL).toBeUndefined();
  expect(claudeEnv().ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:8766/anthropic");
});

test("the launchd and systemd services wait while another daemon holds the port instead of exiting into a restart", async () => {
  process.env.KIMCHI_BASE_URL = modelsEndpoint();
  oauthCredential();
  const fake = server((request) =>
    new URL(request.url).pathname === "/healthz"
      ? Response.json({ ok: true, service: "kimchi-bridge-gateway", pid: 42 })
      : new Response("no", { status: 404 }),
  );
  saveGatewayState({ enabled: true, mode: "proxy", port: Number(new URL(fake).port) });
  // A daemon started any other way, such as from a hook, leaves at once.
  await runDaemon();
  const previousEnvironment = {
    XPC_SERVICE_NAME: process.env.XPC_SERVICE_NAME,
    KIMCHI_BRIDGE_RUN_AS_SERVICE: process.env.KIMCHI_BRIDGE_RUN_AS_SERVICE,
    KIMCHI_BRIDGE_SERVICE_WAIT_MS: process.env.KIMCHI_BRIDGE_SERVICE_WAIT_MS,
  };
  cleanups.push(() => {
    for (const [key, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.KIMCHI_BRIDGE_SERVICE_WAIT_MS = "20";
  for (const variable of ["XPC_SERVICE_NAME", "KIMCHI_BRIDGE_RUN_AS_SERVICE"] as const) {
    delete process.env.XPC_SERVICE_NAME;
    delete process.env.KIMCHI_BRIDGE_RUN_AS_SERVICE;
    process.env[variable] = variable === "XPC_SERVICE_NAME" ? "dev.kimchi.bridge.gateway" : "1";
    saveGatewayState({ ...loadGatewayState(), enabled: true });
    let settled = false;
    const run = runDaemon().then(() => {
      settled = true;
    });
    await Bun.sleep(200);
    expect(settled).toBe(false);
    saveGatewayState({ ...loadGatewayState(), enabled: false });
    await run;
    expect(settled).toBe(true);
  }
});

test("proxyRequest injects the fresh bearer and org header, passes the body, and retries once on 401", async () => {
  // A local token endpoint so the forced rotation after 401 stays hermetic.
  let refreshes = 0;
  const tokenEndpoint = server(async (request) => {
    const body = new URLSearchParams(await request.text());
    if (body.get("grant_type") === "refresh_token") {
      refreshes++;
      return Response.json({
        access_token: "access-2",
        id_token: "id-token-2",
        refresh_token: "refresh-2",
        expires_in: 3600,
      });
    }
    return Response.json({ error: "unsupported" }, { status: 400 });
  });
  saveCredential({
    region: "us",
    tokenUrl: `${tokenEndpoint}/oauth/token`,
    clientId: "c",
    useIdToken: true,
    accessToken: "access",
    idToken: "id-token",
    refreshToken: "refresh",
    expires: Date.now() + 3600_000,
    orgId: org,
    orgName: "Org",
  });
  let hits = 0;
  const upstream = server(async (request) => {
    hits++;
    const auth = request.headers.get("authorization") ?? "";
    const orgHeader = request.headers.get("x-castai-organization-id");
    const body = await request.text();
    if (hits === 1)
      return new Response("expired", { status: 401, headers: { "content-type": "text/plain" } });
    return Response.json({
      auth,
      orgHeader,
      bodyBytes: body.length,
      type: request.headers.get("content-type"),
    });
  });
  const request = new Request("http://127.0.0.1:8766/anthropic/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer placeholder",
      "x-api-key": "client",
    },
    body: JSON.stringify({ model: "m", messages: [] }),
  });
  const response = await proxyRequest(request, upstream);
  expect(response.status).toBe(200);
  const seen = await response.json();
  expect(hits).toBe(2);
  expect(refreshes).toBe(1);
  expect(seen.auth).toBe("Bearer id-token-2");
  expect(seen.orgHeader).toBe(org);
  expect(seen.bodyBytes).toBeGreaterThan(10);
  expect(seen.type).toBe("application/json");
});

test("proxyRequest forwards ChatGPT OAuth and a Kimchi API key together on the responses path", async () => {
  kimchiKey("castai_v1_key");
  catalogRoutes({ "gpt-5.4": "kimchi-dev/openai-codex" });
  let seen: {
    path: string;
    authorization: string | null;
    key: string | null;
    custom: string | null;
  };
  const upstream = server(async (request) => {
    seen = {
      path: new URL(request.url).pathname,
      authorization: request.headers.get("authorization"),
      key: request.headers.get("x-api-key"),
      custom: request.headers.get("x-custom"),
    };
    await request.text();
    return Response.json({ ok: true });
  });
  const response = await proxyRequest(
    new Request("http://127.0.0.1:8766/openai/v1/responses", {
      method: "POST",
      headers: {
        authorization: "Bearer header.payload.signature",
        "x-api-key": "client-placeholder",
        "x-custom": "preserved",
      },
      body: JSON.stringify({ model: "gpt-5.4", input: "hi" }),
    }),
    upstream,
  );
  expect(response.status).toBe(200);
  expect(seen!).toEqual({
    path: "/openai/v1/responses",
    authorization: "Bearer header.payload.signature",
    key: "castai_v1_key",
    custom: "preserved",
  });
});

test("proxyRequest normalizes OMP Responses and tags auto with both credentials", async () => {
  kimchiKey("castai_v1_key");
  catalogRoutes({ auto: "kimchi-dev/openai-codex" });
  let seen: {
    path: string;
    authorization: string | null;
    key: string | null;
    model: unknown;
    tags: string | null;
  };
  const upstream = server(async (request) => {
    const body = (await request.json()) as { model?: unknown };
    seen = {
      path: new URL(request.url).pathname,
      authorization: request.headers.get("authorization"),
      key: request.headers.get("x-api-key"),
      model: body.model,
      tags: request.headers.get("x-tags"),
    };
    return Response.json({ id: "resp_omp", object: "response" });
  });
  const response = await proxyRequest(
    new Request("http://127.0.0.1:8766/openai/v1/codex/responses?client=omp", {
      method: "POST",
      headers: { authorization: "Bearer header.payload.signature" },
      body: JSON.stringify({ model: "auto", input: "hi" }),
    }),
    upstream,
  );
  expect(response.status).toBe(200);
  expect(seen!).toEqual({
    path: "/openai/v1/responses",
    authorization: "Bearer header.payload.signature",
    key: "castai_v1_key",
    model: "auto",
    tags: `kimchi-request:${response.headers.get("request-id")}`,
  });
  expect(await recorded("resp_omp")).toBe(seen!.tags!.slice("kimchi-request:".length));
});

test("proxyRequest refreshes SSO and carries it in X-Kimchi-Authorization for a subscription", async () => {
  catalogRoutes({ "gpt-5.4": "kimchi-dev/openai-codex" });
  let refreshes = 0;
  const tokenEndpoint = server(async () => {
    refreshes++;
    return Response.json({
      access_token: "access-refreshed",
      id_token: "id-refreshed-not-selected",
      refresh_token: "refresh-2",
      expires_in: 3600,
    });
  });
  saveCredential({
    region: "us",
    tokenUrl: `${tokenEndpoint}/oauth/token`,
    clientId: "c",
    useIdToken: false,
    accessToken: "access-expired",
    idToken: "id-expired",
    refreshToken: "refresh",
    expires: Date.now() - 1000,
    orgId: org,
    orgName: "Org",
  });
  let seen: {
    path: string;
    authorization: string | null;
    kimchiAuthorization: string | null;
    kimchiOrganization: string | null;
  };
  const upstream = server(async (request) => {
    seen = {
      path: new URL(request.url).pathname,
      authorization: request.headers.get("authorization"),
      kimchiAuthorization: request.headers.get("x-kimchi-authorization"),
      kimchiOrganization: request.headers.get("x-kimchi-organization-id"),
    };
    await request.text();
    return Response.json({ ok: true });
  });
  const response = await proxyRequest(
    new Request("http://127.0.0.1:8766/openai/v1/responses", {
      method: "POST",
      headers: { authorization: "Bearer header.payload.signature" },
      body: JSON.stringify({ model: "gpt-5.4", input: "hi" }),
    }),
    upstream,
  );
  expect(response.status).toBe(200);
  expect(refreshes).toBe(1);
  expect(seen!).toEqual({
    path: "/openai/v1/responses",
    authorization: "Bearer header.payload.signature",
    kimchiAuthorization: "Bearer access-refreshed",
    kimchiOrganization: org,
  });
});

test("proxyRequest keeps a ChatGPT login for subscription routes and drops it for the rest", async () => {
  kimchiKey("castai_v1_key");
  catalogRoutes({ deepseek: "kimchi-dev", "gpt-5.4": "kimchi-dev/openai-codex" });
  const seen: Array<{ path: string; authorization: string | null; key: string | null }> = [];
  const upstream = server(async (request) => {
    seen.push({
      path: new URL(request.url).pathname,
      authorization: request.headers.get("authorization"),
      key: request.headers.get("x-api-key"),
    });
    await request.text();
    return Response.json({ ok: true });
  });
  for (const [model, path] of [
    ["deepseek", "/openai/v1/responses"],
    ["not-in-the-snapshot", "/openai/v1/responses"],
    ["gpt-5.4", "/openai/v1/responses"],
    ["gpt-5.4", "/anthropic/v1/messages"],
  ])
    await proxyRequest(
      new Request(`http://127.0.0.1:8766${path}`, {
        method: "POST",
        headers: { authorization: "Bearer header.payload.signature" },
        body: JSON.stringify({ model, input: "hi" }),
      }),
      upstream,
    );
  expect(seen).toEqual([
    { path: "/openai/v1/responses", authorization: "Bearer castai_v1_key", key: null },
    { path: "/openai/v1/responses", authorization: "Bearer castai_v1_key", key: null },
    {
      path: "/openai/v1/responses",
      authorization: "Bearer header.payload.signature",
      key: "castai_v1_key",
    },
    { path: "/anthropic/v1/messages", authorization: "Bearer castai_v1_key", key: null },
  ]);
});

test("the proxy classifies subscription routes from the persisted feed, not the codex catalogue", async () => {
  kimchiKey("castai_v1_key");
  saveGatewayState({ subscriptionModels: ["gpt-5.4"] });
  const seen: Array<{ authorization: string | null; key: string | null }> = [];
  const upstream = server(async (request) => {
    seen.push({
      authorization: request.headers.get("authorization"),
      key: request.headers.get("x-api-key"),
    });
    await request.text();
    return Response.json({ ok: true });
  });
  for (const model of ["gpt-5.4", "deepseek"])
    await proxyRequest(
      new Request("http://127.0.0.1:8766/openai/v1/responses", {
        method: "POST",
        headers: { authorization: "Bearer header.payload.signature" },
        body: JSON.stringify({ model, input: "hi" }),
      }),
      upstream,
    );
  expect(seen).toEqual([
    { authorization: "Bearer header.payload.signature", key: "castai_v1_key" },
    { authorization: "Bearer castai_v1_key", key: null },
  ]);
});

test("the proxy's credential matrix across both harnesses' requests", async () => {
  kimchiKey("castai_v1_key");
  saveGatewayState({ subscriptionModels: ["gpt-6.2-sol"] });
  const forwarded: Array<{ authorization: string | null; key: string | null }> = [];
  const upstream = server(async (request) => {
    await request.text();
    forwarded.push({
      authorization: request.headers.get("authorization"),
      key: request.headers.get("x-api-key"),
    });
    return Response.json({ ok: true });
  });
  // One pool, one rule: auto and the chatgpt-provider row carry the presenting harness's
  // ChatGPT login beside the Kimchi key; the ordinary row carries the key alone; a
  // subscription row without a presented login is refused with setup guidance. The harness
  // only decides which Responses path it posts to — the credential plan is the same fact
  // about the model either way.
  const dual = { authorization: "Bearer header.payload.signature", key: "castai_v1_key" };
  const keyOnly = { authorization: "Bearer castai_v1_key", key: null };
  const cells: Array<{
    model: string;
    login: boolean;
    want: { authorization: string | null; key: string | null } | "refused";
  }> = [
    { model: "auto", login: true, want: dual },
    { model: "auto", login: false, want: keyOnly },
    { model: "gpt-6.2-sol", login: true, want: dual },
    { model: "gpt-6.2-sol", login: false, want: "refused" },
    { model: "minimax-m3", login: true, want: keyOnly },
    { model: "minimax-m3", login: false, want: keyOnly },
  ];
  for (const path of ["/openai/v1/responses", "/openai/v1/codex/responses"]) {
    for (const cell of cells) {
      const before = forwarded.length;
      const response = await proxyRequest(
        new Request(`http://127.0.0.1:8766${path}`, {
          method: "POST",
          headers: {
            authorization: cell.login ? "Bearer header.payload.signature" : "Bearer kimchi-gateway",
          },
          body: JSON.stringify({ model: cell.model, input: "hi" }),
        }),
        upstream,
      );
      if (cell.want === "refused") {
        expect(response.status).toBe(401);
        expect(forwarded.length).toBe(before);
      } else {
        expect(response.status).toBe(200);
        expect(forwarded.slice(-1)[0]).toEqual(cell.want);
      }
    }
  }
});

test("proxyRequest refuses subscription routes without both usable credentials", async () => {
  catalogRoutes({ "gpt-5.4": "kimchi-dev/openai-codex" });
  let hits = 0;
  const upstream = server(() => {
    hits++;
    return Response.json({ ok: true });
  });
  kimchiKey("castai_v1_key");
  const noLogin = await proxyRequest(
    new Request("http://127.0.0.1:8766/openai/v1/responses", {
      method: "POST",
      headers: { authorization: "Bearer kimchi-gateway" },
      body: JSON.stringify({ model: "gpt-5.4", input: "hi" }),
    }),
    upstream,
  );
  expect(noLogin.status).toBe(401);
  expect(hits).toBe(0);

  rmSync(join(root, "home", ".config", "kimchi", "config.json"));
  oauthCredential();
  saveCredential({ ...loadCredential()!, idToken: undefined });
  const noCompatibleKey = await proxyRequest(
    new Request("http://127.0.0.1:8766/openai/v1/responses", {
      method: "POST",
      headers: { authorization: "Bearer header.payload.signature" },
      body: JSON.stringify({ model: "gpt-5.4", input: "hi" }),
    }),
    upstream,
  );
  expect(noCompatibleKey.status).toBe(401);
  expect(hits).toBe(0);
});

test("proxyRequest preserves Anthropic tools and upstream validation errors", async () => {
  oauthCredential();
  const tools = [
    { type: "web_search", external_web_access: false },
    { type: "web_search_preview", search_context_size: "high" },
    { type: "web_search_20250305", name: "web_search", max_uses: 2 },
  ];
  let seen: { path: string; tools: unknown };
  const upstream = server(async (request) => {
    seen = {
      path: new URL(request.url).pathname,
      tools: (await request.json()) as unknown,
    };
    return new Response("upstream rejected these tool definitions", { status: 503 });
  });
  const response = await proxyRequest(
    new Request("http://127.0.0.1:8766/anthropic/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [], tools }),
    }),
    upstream,
  );
  expect(response.status).toBe(503);
  expect(await response.text()).toBe("upstream rejected these tool definitions");
  expect(seen!.path).toBe("/anthropic/v1/messages");
  expect(seen!.tools).toEqual({ model: "m", messages: [], tools });
});

test("proxyRequest streams the upstream body through untouched", async () => {
  oauthCredential();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const encoder = new TextEncoder();
      for (const chunk of ["data: one\n\n", "data: two\n\n", "data: [DONE]\n\n"]) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  const upstream = server(
    () => new Response(stream, { headers: { "content-type": "text/event-stream" } }),
  );
  const request = new Request("http://127.0.0.1:8766/anthropic/v1/messages", {
    method: "POST",
    body: "{}",
  });
  const response = await proxyRequest(request, upstream);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  expect(await response.text()).toBe("data: one\n\ndata: two\n\ndata: [DONE]\n\n");
});

test("Codex >= 0.169 runs ordinary inference without advertising search", async () => {
  const codex = Bun.which("codex");
  if (!codex) {
    console.warn("SKIP actual backend search execution: codex is unavailable");
    return;
  }
  const version = Bun.spawnSync([codex, "--version"]).stdout.toString();
  const minor = Number.parseInt(version.trim().split(" ").at(-1)?.split(".")[1] ?? "", 10);
  if (!Number.isFinite(minor) || minor < 169) {
    console.warn(
      `SKIP ordinary subprocess inference: expected Codex >= 0.169, got ${version.trim()}`,
    );
    return;
  }
  const model: GatewayModel = {
    slug: "ordinary-mock",
    display_name: "Ordinary Mock",
    is_serverless: true,
    limits: { context_window: 100_000, max_output_tokens: 1_000 },
  };
  mkdirSync(dirname(codexCatalogPath()), { recursive: true });
  writeFileSync(codexCatalogPath(), JSON.stringify(buildCodexCatalog([model]), null, 2) + "\n");
  const requests: any[] = [];
  const paths: string[] = [];
  const upstream = server(async (request) => {
    const pathname = new URL(request.url).pathname;
    paths.push(pathname);
    if (pathname !== "/openai/v1/responses") return new Response("not found", { status: 404 });
    const body = await request.json();
    requests.push(body);
    const output = [
      {
        id: "msg_result",
        type: "message",
        status: "completed",
        role: "assistant",
        content: [
          {
            type: "output_text",
            text: "Synthetic ordinary inference answer",
            annotations: [],
          },
        ],
      },
    ];
    const response = {
      id: `resp_ordinary_${requests.length}`,
      object: "response",
      created_at: Math.floor(Date.now() / 1000),
      status: "completed",
      model: model.slug,
      output,
      usage: {
        input_tokens: 1,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 1,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 2,
      },
    };
    const itemEvents = output
      .flatMap((item, output_index) =>
        ["response.output_item.added", "response.output_item.done"].map(
          (type) => `event: ${type}\ndata: ${JSON.stringify({ type, output_index, item })}\n\n`,
        ),
      )
      .join("");
    return new Response(
      itemEvents +
        `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  writeFileSync(
    codexConfigPath(),
    mergeCodexToml(
      "",
      buildCodexToml(`${upstream}/openai/v1`, "kimchi-gateway", model.slug, codexCatalogPath()),
    ),
  );
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: join(root, "home"),
    CODEX_HOME: join(root, "home", ".codex"),
  };
  delete env.KIMCHI_API_KEY;
  const proc = Bun.spawn(
    [
      codex,
      "exec",
      "--strict-config",
      "--skip-git-repo-check",
      "--ephemeral",
      "--color",
      "never",
      "-C",
      join(root, "home"),
      "Reply with the synthetic ordinary inference answer and do not use tools.",
    ],
    { env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 40_000 },
  );
  const exitCode = await proc.exited;
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  expect({ exitCode, stdout, stderr }).toMatchObject({ exitCode: 0 });
  expect(paths.every((path) => path === "/openai/v1/responses" || path === "/v1/search")).toBe(
    true,
  );
  expect(paths).not.toContain("/v1/search");
  const generated = JSON.parse(readFileSync(codexCatalogPath(), "utf8"));
  expect(generated.models).toHaveLength(1);
  expect(generated.models[0]).toMatchObject({
    slug: model.slug,
    supports_search_tool: true,
    web_search_tool_type: "text",
  });
  expect(stdout + stderr).toContain("Synthetic ordinary inference answer");
}, 50_000);

test("proxyRequest keeps plain and zstd payloads, tools and streaming intact", async () => {
  kimchiKey("castai_v1_key");
  catalogRoutes({ "minimax-m3": "kimchi-dev" });
  const tools = [
    { type: "web_search", external_web_access: false },
    { type: "web_search_preview", search_context_size: "high" },
    {
      type: "namespace",
      name: "web",
      tools: [{ type: "function", name: "run", description: "private-tool-label" }],
    },
    { type: "function", name: "private-tool-label" },
  ];
  const seenBodies: unknown[] = [];
  const upstream = server(async (request) => {
    const bytes = Buffer.from(await request.arrayBuffer());
    const plain =
      request.headers.get("content-encoding") === "zstd"
        ? Buffer.from(await Bun.zstdDecompress(bytes))
        : bytes;
    seenBodies.push(JSON.parse(plain.toString("utf8")));
    const searchItem = {
      type: "response.output_item.done",
      item: {
        type: "web_search_call",
        action: { type: "search", query: "private-query-42" },
      },
    };
    const unsupported = {
      type: "response.output_item.done",
      item: {
        type: "function_call_output",
        output: "unsupported call: webrun (private-result-text)",
      },
    };
    const finalText = { type: "response.output_text.done", text: "private-result-text" };
    return new Response(
      `event: response.output_item.done\ndata: ${JSON.stringify(searchItem)}\n\n` +
        `event: response.output_item.done\ndata: ${JSON.stringify(unsupported)}\n\n` +
        `event: response.output_text.done\ndata: ${JSON.stringify(finalText)}\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const originalBodies = seenBodies;
  for (const encoding of [undefined, "zstd"] as const) {
    const plain = Buffer.from(
      JSON.stringify({ model: "minimax-m3", input: "private-prompt-42", stream: true, tools }),
    );
    const body = encoding ? Buffer.from(await Bun.zstdCompress(plain)) : plain;
    const response = await proxyRequest(
      new Request("http://127.0.0.1:8766/openai/v1/responses", {
        method: "POST",
        headers: {
          authorization: "Bearer sk-sensitive-auth",
          "content-type": "application/json",
          ...(encoding ? { "content-encoding": encoding } : {}),
        },
        body,
      }),
      upstream,
    );
    expect(response.status).toBe(200);
    const stream = await response.text();
    expect(stream).toContain("private-query-42");
    expect(stream).toContain("private-result-text");
    expect(response.headers.get("content-type")).toBe("text/event-stream");
  }
  expect(originalBodies).toHaveLength(2);
  for (const body of originalBodies)
    expect(body).toMatchObject({ model: "minimax-m3", input: "private-prompt-42", tools });
});

test("proxyRequest preserves search tools and streamed answers for plain and zstd bodies", async () => {
  kimchiKey("castai_v1_key");
  catalogRoutes({
    "minimax-m3": "kimchi-dev",
    "gpt-5.4": "kimchi-dev/openai-codex",
  });
  const tools = [
    { type: "function", name: "exec_command" },
    {
      type: "web_search",
      external_web_access: false,
      filters: { allowed_domains: ["kimchi.dev"] },
    },
    { type: "web_search_preview", search_context_size: "high", user_location: { country: "LT" } },
  ];
  const searchQueries: string[] = [];
  const search = server(async (request) => {
    if (new URL(request.url).pathname !== "/v1/search")
      return new Response("not found", { status: 404 });
    const query = ((await request.json()) as { query?: string }).query ?? "";
    searchQueries.push(query);
    return Response.json({
      results: [{ title: `Search result for ${query}`, url: "https://kimchi.dev/search" }],
    });
  });
  const seen: Array<{
    path: string;
    authorization: string | null;
    key: string | null;
    model: string;
    tools: unknown;
  }> = [];
  const upstream = server(async (request) => {
    const bytes = Buffer.from(await request.arrayBuffer());
    const plain =
      request.headers.get("content-encoding") === "zstd"
        ? Buffer.from(await Bun.zstdDecompress(bytes))
        : bytes;
    const parsed = JSON.parse(plain.toString("utf8"));
    seen.push({
      path: new URL(request.url).pathname,
      authorization: request.headers.get("authorization"),
      key: request.headers.get("x-api-key"),
      model: parsed.model,
      tools: parsed.tools,
    });
    const intercepted = parsed.model === "minimax-m3";
    let answer = "Sourced answer [1] native";
    if (intercepted) {
      const searchResponse = await fetch(`${search}/v1/search`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "Kimchi gateway" }),
      });
      const results = (await searchResponse.json()) as {
        results: Array<{ title: string; url: string }>;
      };
      answer = `Sourced answer [1] ${results.results[0]!.title} (${results.results[0]!.url})`;
    }
    const searchItem = {
      type: "response.output_item.done",
      item: intercepted
        ? {
            type: "function_call",
            name: "litellm_web_search",
            arguments: JSON.stringify({ query: "Kimchi gateway" }),
          }
        : { type: "web_search_call", action: { type: "search", query: "Kimchi gateway" } },
    };
    const finalText = { type: "response.output_text.done", text: answer };
    const completed = {
      type: "response.completed",
      response: { id: "resp_search", object: "response", output: [] },
    };
    return new Response(
      `event: response.output_item.done\ndata: ${JSON.stringify(searchItem)}\n\n` +
        `event: response.output_text.done\ndata: ${JSON.stringify(finalText)}\n\n` +
        `event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  for (const model of ["minimax-m3", "gpt-5.4"])
    for (const encoding of [undefined, "zstd"] as const) {
      const plain = Buffer.from(
        JSON.stringify({ model, stream: true, input: "Find and cite Kimchi", tools }),
      );
      const body = encoding === "zstd" ? Buffer.from(await Bun.zstdCompress(plain)) : plain;
      const response = await proxyRequest(
        new Request("http://127.0.0.1:8766/openai/v1/responses", {
          method: "POST",
          headers: {
            authorization: "Bearer header.payload.signature",
            "content-type": "application/json",
            ...(encoding ? { "content-encoding": encoding } : {}),
          },
          body,
        }),
        upstream,
      );
      expect(response.status).toBe(200);
      const stream = await response.text();
      expect(stream).toContain(
        model === "gpt-5.4" ? '"type":"web_search_call"' : "litellm_web_search",
      );
      expect(stream).toContain("Sourced answer [1]");
      expect(response.headers.get("content-type")).toBe("text/event-stream");
    }
  expect(seen).toHaveLength(4);
  expect(searchQueries).toEqual(["Kimchi gateway", "Kimchi gateway"]);
  for (const request of seen) {
    expect(request.path).toBe("/openai/v1/responses");
    expect(request.tools).toEqual(tools);
    if (request.model === "gpt-5.4") {
      expect(request.authorization).toBe("Bearer header.payload.signature");
      expect(request.key).toBe("castai_v1_key");
    } else {
      expect(request.authorization).toBe("Bearer castai_v1_key");
      expect(request.key).toBeNull();
    }
  }
});

test("proxyRequest forwards bodies without unsupported tools byte-identical, including non-JSON", async () => {
  oauthCredential();
  let raw = "";
  const upstream = server(async (request) => {
    raw = await request.text();
    return Response.json({ ok: true });
  });
  const body = JSON.stringify({
    model: "minimax-m3",
    stream: true,
    input: "hi",
    tools: [{ type: "function", name: "exec_command" }],
  });
  await proxyRequest(
    new Request("http://127.0.0.1:8766/openai/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    }),
    upstream,
  );
  expect(raw).toBe(body);
  await proxyRequest(
    new Request("http://127.0.0.1:8766/openai/v1/responses", { method: "POST", body: "not json" }),
    upstream,
  );
  expect(raw).toBe("not json");
});

test("gateway state persists, port resolution honors the environment, and health checks the marker", async () => {
  saveGatewayState({ enabled: true, mode: "proxy", port: 9123 });
  expect(loadGatewayState().port).toBe(9123);
  expect(gatewayPort()).toBe(9123);
  process.env.KIMCHI_GATEWAY_PORT = "9455";
  expect(gatewayPort()).toBe(9455);
  process.env.KIMCHI_GATEWAY_PORT = "";
  expect(gatewayPort()).toBe(9123);
  saveGatewayState({ enabled: true, mode: "proxy", port: 0 });
  expect(gatewayPort()).toBe(8766);
  const fake = server((request) => {
    if (new URL(request.url).pathname === "/healthz")
      return Response.json({ ok: true, service: "kimchi-bridge-gateway", pid: 42 });
    return new Response("no", { status: 404 });
  });
  const port = Number(new URL(fake).port);
  expect(await health(port)).toMatchObject({
    ok: true,
    service: "kimchi-bridge-gateway",
    pid: 42,
  });
  expect((await health(port + 1)).ok).toBe(false);
  expect(existsSync(gatewayStatePath())).toBe(true);
});

test("plugin surfaces ship the sign-in command and skill", () => {
  const repo = join(import.meta.dir, "..");
  expect(
    existsSync(join(repo, "plugins", "kimchi-work", "claude", "commands", "kimchi-login.md")),
  ).toBe(true);
  expect(
    existsSync(join(repo, "plugins", "kimchi-work", "codex", "skills", "kimchi-login", "SKILL.md")),
  ).toBe(true);
  const manifest = JSON.parse(
    readFileSync(
      join(repo, "plugins", "kimchi-work", "codex", ".codex-plugin", "plugin.json"),
      "utf8",
    ),
  );
  expect(manifest.skills).toBe("./skills/");
});

test("Status reports the gateway state", async () => {
  // Port 1 is never listening in practice, so the health probe stays false
  // even when a real gateway daemon runs on the default 8766 locally.
  saveGatewayState({ enabled: true, mode: "proxy", port: 1, region: "us", organizationId: org });
  const state = await status();
  expect(state).toMatchObject({ enabled: true, mode: "proxy", port: 1, running: false });
});

test("Status reports the OMP wiring", async () => {
  saveGatewayState({
    enabled: true,
    mode: "proxy",
    port: 1,
    previous: {
      omp: {
        path: join(root, "home", ".omp", "agent", "models.yml"),
        settingsPath: join(root, "home", ".omp", "agent", "config.yml"),
        baseUrl: "http://127.0.0.1:8766/openai/v1",
        chatGPTAvailable: false,
        models: [
          { id: "kimi-k2.6", name: "Kimi K2.6", api: "openai-codex-responses" },
          { id: "auto", name: "Auto", api: "openai-codex-responses" },
        ],
      },
    },
  });
  expect((await status()).omp).toEqual({
    baseUrl: "http://127.0.0.1:8766/openai/v1",
    modelCount: 2,
    chatGPTAvailable: false,
  });
});

test("Status survives an OMP snapshot without a model list", async () => {
  saveGatewayState({
    enabled: true,
    mode: "proxy",
    port: 1,
    previous: {
      omp: {
        path: join(root, "home", ".omp", "agent", "models.yml"),
        settingsPath: join(root, "home", ".omp", "agent", "config.yml"),
        baseUrl: "http://127.0.0.1:8766/openai/v1",
        chatGPTAvailable: true,
      } as unknown as OmpSnapshot,
    },
  });
  expect((await status()).omp).toEqual({
    baseUrl: "http://127.0.0.1:8766/openai/v1",
    modelCount: 0,
    chatGPTAvailable: true,
  });
});

async function recorded(responseId: string): Promise<string | undefined> {
  for (let i = 0; i < 100 && !tagFor(responseId); i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  return tagFor(responseId);
}

test("proxyRequest tags each model request as Kimchi does and records the tag for its response", async () => {
  oauthCredential();
  const seen: (string | null)[] = [];
  const upstream = server(async (request) => {
    seen.push(request.headers.get("x-tags"));
    await request.text();
    return new Response(
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_tagged"}}\n\ndata: [DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const response = await proxyRequest(
    new Request("http://127.0.0.1:8766/anthropic/v1/messages?beta=true", {
      method: "POST",
      headers: { "content-type": "application/json", "x-tags": "team:web" },
      body: JSON.stringify({ model: "m", messages: [] }),
    }),
    upstream,
  );
  expect(await response.text()).toContain("msg_tagged");
  const tags = seen[0] ?? "";
  expect(tags.startsWith("team:web,kimchi-request:")).toBe(true);
  expect(await recorded("msg_tagged")).toBe(tags.slice("team:web,kimchi-request:".length));
  // Token counts are not billed model requests.
  await proxyRequest(
    new Request("http://127.0.0.1:8766/anthropic/v1/messages/count_tokens", {
      method: "POST",
      body: "{}",
    }),
    upstream,
  );
  expect(seen[1]).toBeNull();
});

test("the proxy forwards an API-key sign-in with its key and tags its requests", async () => {
  kimchiKey("castai_v1_key");
  let auth = "";
  let tags: string | null = null;
  const upstream = server(async (request) => {
    auth = request.headers.get("authorization") ?? "";
    tags = request.headers.get("x-tags");
    await request.text();
    return Response.json({ id: "resp_key", object: "response" });
  });
  const response = await proxyRequest(
    new Request("http://127.0.0.1:8766/openai/v1/responses", {
      method: "POST",
      headers: { authorization: "Bearer kimchi-gateway" },
      body: JSON.stringify({ model: "m", input: "hi" }),
    }),
    upstream,
  );
  expect(await response.json()).toEqual({ id: "resp_key", object: "response" });
  expect(auth).toBe("Bearer castai_v1_key");
  expect(String(tags).startsWith("kimchi-request:")).toBe(true);
  expect(await recorded("resp_key")).toBe(String(tags).slice("kimchi-request:".length));
  // Claude Code reports the call under this ID, which is how a call no transcript records finds its bill.
  expect(response.headers.get("request-id")).toBe(String(tags).slice("kimchi-request:".length));
});

test("a retried request carries a fresh billing tag, as in Kimchi", async () => {
  const tokenEndpoint = server(async () =>
    Response.json({ access_token: "access-2", id_token: "id-token-2", expires_in: 3600 }),
  );
  saveCredential({
    region: "us",
    tokenUrl: `${tokenEndpoint}/oauth/token`,
    clientId: "c",
    useIdToken: true,
    accessToken: "access",
    idToken: "id-token",
    refreshToken: "refresh",
    expires: Date.now() + 3600_000,
    orgId: org,
    orgName: "Org",
  });
  const seen: (string | null)[] = [];
  const upstream = server(async (request) => {
    seen.push(request.headers.get("x-tags"));
    await request.text();
    if (seen.length === 1) return new Response("expired", { status: 401 });
    return Response.json({ id: "msg_retry" });
  });
  await proxyRequest(
    new Request("http://127.0.0.1:8766/anthropic/v1/messages", {
      method: "POST",
      body: JSON.stringify({ model: "m", messages: [] }),
    }),
    upstream,
  );
  expect(seen).toHaveLength(2);
  expect(seen[0]).not.toBe(seen[1]);
  expect(await recorded("msg_retry")).toBe(String(seen[1]).slice("kimchi-request:".length));
});

// ---------------------------------------------------------------------------
// Claude Code's curated model picker (settings.modelPicker)
// ---------------------------------------------------------------------------

function pickerBlocked(rows: unknown[], replaced = false): void {
  mkdirSync(dirname(claudeSettingsPath()), { recursive: true });
  writeFileSync(
    claudeSettingsPath(),
    JSON.stringify({ env: {}, modelPicker: { options: rows, replaceBuiltInOptions: replaced } }) +
      "\n",
  );
}
function pickerInSettings():
  | { options?: Array<Record<string, unknown>>; replaceBuiltInOptions?: boolean }
  | undefined {
  const settings = JSON.parse(readFileSync(claudeSettingsPath(), "utf8"));
  return settings.modelPicker;
}

test("enable lists every gateway model in Claude Code's /model picker", async () => {
  process.env.KIMCHI_BASE_URL = server((request) =>
    new URL(request.url).pathname === "/v1/models/metadata"
      ? Response.json({
          models: [
            {
              slug: "glm-5.3",
              display_name: "GLM 5.3",
              limits: { context_window: 200000, max_output_tokens: 64000 },
            },
            {
              slug: "kimi-k3",
              display_name: "",
              limits: { context_window: 256000, max_output_tokens: 32000 },
            },
          ],
        })
      : new Response("not found", { status: 404 }),
  );
  oauthCredential();
  await enable(oauthSignIn, () => {});
  expect(pickerInSettings()).toEqual({
    options: [
      { model: "glm-5.3", label: "GLM 5.3", description: "200k context window · Kimchi gateway" },
      { model: "kimi-k3", description: "256k context window · Kimchi gateway" },
    ],
    replaceBuiltInOptions: false,
  });
  const state = loadGatewayState();
  expect(Object.keys(state.wrote?.picker ?? {}).sort()).toEqual(["glm-5.3", "kimi-k3"]);
  expect(state.previous?.picker).toBeNull();
  await disable(() => {});
  expect(pickerInSettings()).toBeUndefined();
});

test("the person's own picker rows survive enable and disable", async () => {
  const original = {
    options: [
      { model: "glm-5.3", label: "GLM mine" },
      { model: "vendored-lm", label: "A custom endpoint" },
    ],
    replaceBuiltInOptions: false,
  };
  pickerBlocked(original.options);
  process.env.KIMCHI_BASE_URL = server((request) =>
    new URL(request.url).pathname === "/v1/models/metadata"
      ? Response.json({
          models: [
            {
              slug: "glm-5.3",
              display_name: "GLM 5.3",
              limits: { context_window: 200000, max_output_tokens: 64000 },
            },
            {
              slug: "kimi-k3",
              display_name: "Kimi K3",
              limits: { context_window: 256000, max_output_tokens: 32000 },
            },
          ],
        })
      : new Response("not found", { status: 404 }),
  );
  oauthCredential();
  await enable(oauthSignIn, () => {});
  expect(pickerInSettings()?.options).toEqual([
    { model: "glm-5.3", label: "GLM mine" }, // the person's row for the model wins
    { model: "vendored-lm", label: "A custom endpoint" },
    { model: "kimi-k3", label: "Kimi K3", description: "256k context window · Kimchi gateway" },
  ]);
  // Only the bridge's row is recorded: the person's stay unowned and unrestorable.
  expect(Object.keys(loadGatewayState().wrote?.picker ?? {})).toEqual(["kimi-k3"]);
  await disable(() => {});
  expect(pickerInSettings()).toEqual(original);
});

test("re-enable refreshes the bridge's rows and drops models the catalog dropped", async () => {
  const catalog = Response.json({
    models: [
      {
        slug: "glm-5.3",
        display_name: "GLM 5.3",
        limits: { context_window: 200000, max_output_tokens: 64000 },
      },
      {
        slug: "kimi-k3",
        display_name: "Kimi K3",
        limits: { context_window: 256000, max_output_tokens: 32000 },
      },
    ],
  });
  process.env.KIMCHI_BASE_URL = server((request) =>
    new URL(request.url).pathname === "/v1/models/metadata"
      ? catalog
      : new Response("not found", { status: 404 }),
  );
  oauthCredential();
  await enable(oauthSignIn, () => {});
  // The catalog is turned over: kimi-k3 is gone, deepseek is new.
  process.env.KIMCHI_BASE_URL = server((request) =>
    new URL(request.url).pathname === "/v1/models/metadata"
      ? Response.json({
          models: [
            {
              slug: "glm-5.3",
              display_name: "GLM 5.3",
              limits: { context_window: 200000, max_output_tokens: 64000 },
            },
            {
              slug: "deepseek-v4",
              display_name: "DeepSeek V4",
              limits: { context_window: 128000, max_output_tokens: 32000 },
            },
          ],
        })
      : new Response("not found", { status: 404 }),
  );
  await enable(oauthSignIn, () => {});
  expect(
    pickerInSettings()
      ?.options?.map((row) => row.model)
      .sort(),
  ).toEqual(["deepseek-v4", "glm-5.3"]);
  expect(Object.keys(loadGatewayState().wrote?.picker ?? {}).sort()).toEqual([
    "deepseek-v4",
    "glm-5.3",
  ]);
});

test("gateway state beyond the old 16 KiB bound still loads", () => {
  // A full picker snapshot pushed the real file past 16 KiB, and enable then failed with "gateway state is unreadable".
  const large = "x".repeat(64 * 1024);
  saveGatewayState({ enabled: true, mode: "proxy", port: 8766, previous: { picker: large } });
  const state = loadGatewayState();
  expect(state.enabled).toBe(true);
  expect(state.previous?.picker).toHaveLength(large.length);
});

test("the picker snapshot keeps fingerprints and protects an edited row whose model left", async () => {
  const feed = (slugs: string[]) =>
    server((request) =>
      new URL(request.url).pathname === "/v1/models/metadata"
        ? Response.json({
            models: slugs.map((slug) => ({
              slug,
              display_name: slug,
              limits: { context_window: 200000, max_output_tokens: 64000 },
            })),
          })
        : new Response("not found", { status: 404 }),
    );
  process.env.KIMCHI_BASE_URL = feed(["glm-5.3", "kimi-k3"]);
  oauthCredential();
  await enable(oauthSignIn, () => {});
  const owned = loadGatewayState().wrote?.picker ?? {};
  expect(Object.values(owned).every((value) => value.length <= 16)).toBe(true);

  // The person edits the row for kimi-k3, then the catalog drops that model.
  const settings = JSON.parse(readFileSync(claudeSettingsPath(), "utf8"));
  const kimi = settings.modelPicker.options.find(
    (row: { model: string }) => row.model === "kimi-k3",
  );
  kimi.label = "My Kimi";
  writeFileSync(claudeSettingsPath(), JSON.stringify(settings));

  process.env.KIMCHI_BASE_URL = feed(["glm-5.3", "deepseek-v4"]);
  await enable(oauthSignIn, () => {});
  const rows = pickerInSettings()?.options ?? [];
  expect(rows.map((row) => row.model).sort()).toEqual(["deepseek-v4", "glm-5.3", "kimi-k3"]);
  expect(rows.find((row) => row.model === "kimi-k3")?.label).toBe("My Kimi");
});

test("a lineup the person replaced with their own curated list stays untouched", async () => {
  const curated = [
    { model: "glm-5.3", label: "GLM 5.3" },
    { model: "deepseek-v4-flash-0731", label: "DeepSeek" },
  ];
  pickerBlocked(curated, true);
  process.env.KIMCHI_BASE_URL = server((request) =>
    new URL(request.url).pathname === "/v1/models/metadata"
      ? Response.json({
          models: [
            {
              slug: "glm-5.3",
              display_name: "GLM 5.3",
              limits: { context_window: 200000, max_output_tokens: 64000 },
            },
          ],
        })
      : new Response("not found", { status: 404 }),
  );
  oauthCredential();
  await enable(oauthSignIn, () => {});
  expect(pickerInSettings()).toEqual({ options: curated, replaceBuiltInOptions: true });
  expect(loadGatewayState().wrote?.picker ?? {}).toEqual({});
  await disable(() => {});
  expect(pickerInSettings()).toEqual({ options: curated, replaceBuiltInOptions: true });
});

const sharedKey = "shared-claude-test-key";
const sharedModels = [{ type: "model" as const, id: "claude-sonnet-4-6", display_name: "Sonnet" }];

async function withSharedDaemon(
  routing: NonNullable<GatewayState["claudeRouting"]>,
  callback: (url: string) => Promise<void>,
  getToken: () => Promise<string | undefined> = async () => "sk-ant-oat01-shared-fixture",
) {
  const port = Number(new URL(server(() => new Response("occupied"))).port);
  process.env.KIMCHI_BRIDGE_DISABLE_POLL_MS = "20";
  saveGatewayState({
    enabled: true,
    mode: "proxy",
    port,
    claudeRouting: routing,
  });
  if (routing.clients.code) {
    mkdirSync(dirname(claudeSettingsPath()), { recursive: true });
    writeFileSync(
      claudeSettingsPath(),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}/anthropic`,
          ANTHROPIC_AUTH_TOKEN: routing.localKey,
          ANTHROPIC_MODEL: sharedModels[0].id,
        },
      }),
    );
    mkdirSync(dirname(codexConfigPath()), { recursive: true });
    writeFileSync(
      codexConfigPath(),
      buildCodexToml(
        `http://127.0.0.1:${port}/openai/v1`,
        "kimchi-gateway",
        "kimi-k2.6",
        codexCatalogPath(),
      ),
    );
  }
  const daemon = runDaemon({
    get: getToken,
    save: async () => {},
    remove: async () => {},
  });
  try {
    for (let i = 0; i < 100 && !(await health(port + 1)).ok; i++) await Bun.sleep(10);
    expect((await health(port + 1)).ok).toBe(true);
    expect(loadGatewayState().claudeRouting).toEqual(routing);
    if (routing.clients.code) {
      expect(claudeEnv().ANTHROPIC_AUTH_TOKEN).toBe(routing.localKey);
      expect(claudeEnv().ANTHROPIC_MODEL).toBe(sharedModels[0].id);
      expect(claudeEnv().ANTHROPIC_BASE_URL).toBe(`http://127.0.0.1:${port + 1}/anthropic`);
      expect(readFileSync(codexConfigPath(), "utf8")).toContain(
        `http://127.0.0.1:${port + 1}/openai/v1`,
      );
    }
    await callback(`http://127.0.0.1:${port + 1}`);
  } finally {
    saveGatewayState({ ...loadGatewayState(), enabled: false });
    await daemon;
    delete process.env.KIMCHI_BRIDGE_DISABLE_POLL_MS;
  }
}

test.each(["plan", "usage-based"] as const)(
  "shared %s routes use persisted upstream for CLI and Desktop",
  async (mode) => {
    const key = "castai_v1_shared-api-key";
    kimchiKey(key);
    const attempts: Array<{ headers: Headers; path: string }> = [];
    const stream = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
    const upstream = server((request) => {
      attempts.push({
        headers: request.headers,
        path: new URL(request.url).pathname,
      });
      return new Response(stream, {
        headers: { "content-type": "text/event-stream" },
      });
    });
    const routing = {
      mode,
      upstream,
      localKey: sharedKey,
      models: sharedModels,
      clients: { code: true, desktop: false },
      ...(mode === "plan"
        ? {
            provider: "fixture-plan",
            credentialId: "fixture-id",
            kimchiIdentity: `api-key:${createHash("sha256").update(key).digest("hex")}`,
          }
        : {}),
    } as NonNullable<GatewayState["claudeRouting"]>;
    await withSharedDaemon(routing, async (url) => {
      const headers = { authorization: `Bearer ${sharedKey}` };
      expect((await fetch(`${url}/anthropic/api/hello`, { method: "HEAD" })).status).toBe(200);
      expect((await (await fetch(`${url}/anthropic/v1/models`, { headers })).json()).data).toEqual(
        sharedModels,
      );
      for (const prefix of ["", "/desktop-subscription"]) {
        const response = await fetch(`${url}${prefix}/anthropic/v1/messages`, {
          method: "POST",
          headers: {
            ...headers,
            "x-kimchi-authorization": "Bearer foreign",
            "x-api-key": "foreign",
          },
          body: JSON.stringify({ model: sharedModels[0].id, stream: true }),
        });
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(stream);
      }
      expect((await fetch(`${url}/desktop-subscription/anthropic/v1/models`)).status).toBe(401);
    });
    expect(attempts.map(({ path }) => path)).toEqual(Array(2).fill("/anthropic/v1/messages"));
    for (const { headers } of attempts) {
      expect(headers.get("authorization")).toBe(
        mode === "plan" ? "Bearer sk-ant-oat01-shared-fixture" : `Bearer ${key}`,
      );
      expect(headers.get("x-api-key")).toBe(mode === "plan" ? key : null);
      expect(headers.get("x-provider-name")).toBe(mode === "plan" ? "fixture-plan" : null);
      expect(headers.has("x-kimchi-authorization")).toBe(false);
    }
  },
);

test("shared Claude plan forwards a caller's fallback chain without limiting it to one provider", async () => {
  const key = "castai_v1_shared-api-key";
  kimchiKey(key);
  const chain = "glm-5.3, kimi-k2.6";
  const attempts: Array<{ headers: Headers; body: Record<string, unknown> }> = [];
  const upstream = server(async (request) => {
    attempts.push({ headers: request.headers, body: await request.json() });
    return Response.json({ content: [] }, { status: 403 });
  });
  await withSharedDaemon(
    {
      mode: "plan",
      upstream,
      localKey: sharedKey,
      models: sharedModels,
      clients: { code: true, desktop: false },
      provider: "fixture-plan",
      credentialId: "fixture-id",
      kimchiIdentity: `api-key:${createHash("sha256").update(key).digest("hex")}`,
    },
    async (url) => {
      for (const header of [chain, ""]) {
        const response = await fetch(`${url}/anthropic/v1/messages`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${sharedKey}`,
            "x-fallback-models": header,
            "x-provider-name": "caller-override",
          },
          body: JSON.stringify({
            model: sharedModels[0].id,
            models: ["body-override"],
            provider: { allow_fallbacks: header.length === 0 },
          }),
        });
        expect(response.status).toBe(403);
        await response.body?.cancel();
      }
    },
  );
  expect(attempts).toHaveLength(2);
  const [optedIn, defaultPlan] = attempts;
  expect(optedIn.headers.get("x-fallback-models")).toBe(chain);
  expect(optedIn.headers.get("x-provider-name")).toBeNull();
  expect(optedIn.headers.get("x-routing-enabled")).toBe("false");
  expect(optedIn.headers.get("authorization")).toBe("Bearer sk-ant-oat01-shared-fixture");
  expect(optedIn.headers.get("x-api-key")).toBe(key);
  expect(optedIn.body).toEqual({ model: sharedModels[0].id });
  expect(defaultPlan.headers.get("x-fallback-models")).toBe("");
  expect(defaultPlan.headers.get("x-provider-name")).toBe("fixture-plan");
  expect(defaultPlan.body).toEqual({
    model: sharedModels[0].id,
    provider: { allow_fallbacks: false },
  });
});

test("shared setup validates the override and keeps the selected region as the default", () => {
  expect(sharedClaudeUpstream("https://app.eu.kimchi.dev/api")).toBe("https://llm.eu.kimchi.dev");
  process.env.KIMCHI_BASE_URL = "http://127.0.0.1:57384";
  expect(sharedClaudeUpstream("https://app.eu.kimchi.dev/api")).toBe(process.env.KIMCHI_BASE_URL);
  process.env.KIMCHI_BASE_URL = "http://example.test";
  expect(() => sharedClaudeUpstream("https://app.eu.kimchi.dev/api")).toThrow("KIMCHI_BASE_URL");
  process.env.KIMCHI_BASE_URL = "https:/example.test";
  expect(() => sharedClaudeUpstream("https://app.eu.kimchi.dev/api")).toThrow("KIMCHI_BASE_URL");
  process.env.KIMCHI_BASE_URL = "https://identity:secret@example.test";
  expect(() => sharedClaudeUpstream("https://app.eu.kimchi.dev/api")).toThrow("KIMCHI_BASE_URL");
});

test("shared noninteractive setup defaults to usage based and enrolls both Claude clients", async () => {
  kimchiKey("castai_v1_shared-usage");
  desktopInstalled();
  process.env.KIMCHI_BASE_URL = modelsEndpoint([...sonnet, ...models]);
  await setupSharedClaude({});
  const routing = loadGatewayState().claudeRouting!;
  expect(routing.mode).toBe("usage-based");
  expect(routing.clients).toEqual({ code: true, desktop: true });
  expect(claudeEnv().ANTHROPIC_AUTH_TOKEN).toBe(routing.localKey);
  expect(desktopEntry().inferenceGatewayApiKey).toBe(routing.localKey);
  expect(desktopEntry().inferenceGatewayBaseUrl).toBe(claudeEnv().ANTHROPIC_BASE_URL);
  await setupSharedClaude({});
  expect(loadGatewayState().claudeRouting?.localKey).toBe(routing.localKey);
  await enable({ apiUrl: "https://app.kimchi.dev/api", token: "castai_v1_shared-usage" });
  expect(claudeEnv().ANTHROPIC_AUTH_TOKEN).toBe(routing.localKey);
  expect(desktopEntry().inferenceGatewayApiKey).toBe(routing.localKey);
});

test("shared setup offers discovered providers rather than guessing between them", async () => {
  kimchiKey("castai_v1_shared-usage");
  desktopInstalled();
  const provider = "provider-b";
  process.env.KIMCHI_BASE_URL = server((request) => {
    if (new URL(request.url).pathname === "/v1/models/metadata") {
      return Response.json({
        models: [
          ...[provider, "provider-a"].map((provider_name) => ({
            ...sonnet[0],
            provider: "anthropic",
            provider_name,
          })),
          ...models,
        ],
      });
    }
    expect(request.headers.get("x-provider-name")).toBe(provider);
    return Response.json({
      data: [{ id: sonnet[0].slug, provider: "anthropic", provider_name: provider }],
    });
  });
  await expect(setupSharedClaude({ mode: "usage-based" })).rejects.toThrow(
    "Multiple Anthropic providers",
  );
  await setupSharedClaude({
    mode: "usage-based",
    chooseProvider: async (providers, mode) => {
      expect(providers).toEqual(["provider-a", provider]);
      expect(mode).toBe("usage-based");
      return provider;
    },
  });
  expect(loadGatewayState().claudeRouting?.provider).toBe(provider);
});

test("Desktop picker aliases use real usage-based models over the shared Anthropic route", async () => {
  const key = "castai_v1_shared-usage";
  kimchiKey(key);
  desktopInstalled();
  const glm = { ...models[0], slug: "glm-5.3", display_name: "GLM-5.3" };
  const deprecated = {
    ...models[0],
    deprecated_at: "2026-11-17T14:00:00Z",
  };
  const translatedClaude = { ...sonnet[0], slug: "claude-retired", serving_action: "translate" };
  const calls: Array<{ path: string; model: string; auth: string | null }> = [];
  process.env.KIMCHI_BASE_URL = server(async (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/models/metadata") {
      return Response.json({
        models: [...sonnet, translatedClaude, glm, glm, models[0], deprecated],
      });
    }
    const { model } = (await request.json()) as { model: string };
    calls.push({ path, model, auth: request.headers.get("authorization") });
    if (path.endsWith("/count_tokens")) return Response.json({ input_tokens: 8 });
    return new Response(
      `event: message_start\ndata: ${JSON.stringify({ message: { model } })}\n\n`,
      {
        headers: { "content-type": "text/event-stream" },
      },
    );
  });
  await setupSharedClaude({ desktopOnly: true, mode: "usage-based" });
  const routing = loadGatewayState().claudeRouting!;
  expect(routing.mode).toBe("usage-based");
  const picker = desktopEntry().inferenceModels as {
    name: string;
    labelOverride?: string;
  }[];
  expect(picker).toEqual([
    { name: "claude-sonnet-4-6" },
    {
      name: "claude-kimchi-9691a990ed008a6a0ce0",
      labelOverride: "GLM-5.3",
    },
  ]);
  const alias = picker[1].name;
  await setupSharedClaude({ desktopOnly: true, mode: "usage-based" });
  expect(desktopEntry().inferenceModels).toEqual(picker);
  expect(existsSync(claudeSettingsPath())).toBe(false);
  expect(existsSync(codexConfigPath())).toBe(false);
  await withSharedDaemon(routing, async (url) => {
    const headers = { authorization: `Bearer ${routing.localKey}` };
    const model = await fetch(`${url}/anthropic/v1/models/${alias}`, {
      headers,
    });
    expect(await model.json()).toMatchObject({
      id: alias,
      display_name: "GLM-5.3",
    });
    const list = await fetch(`${url}/anthropic/v1/models`, { headers });
    expect((await list.json()).data.map(({ id }: { id: string }) => id)).not.toContain(alias);
    const hiddenAlias = `claude-kimchi-${createHash("sha256").update(deprecated.slug).digest("hex").slice(0, 20)}`;
    const hidden = await fetch(`${url}/anthropic/v1/models/${hiddenAlias}`, { headers });
    expect(await hidden.json()).toMatchObject({
      id: hiddenAlias,
      display_name: deprecated.display_name,
    });
    const requestBody = JSON.stringify({ model: alias, stream: true });
    const stream = await fetch(`${url}/anthropic/v1/messages`, {
      method: "POST",
      headers: { ...headers, "content-encoding": "zstd" },
      body: Uint8Array.from(Bun.zstdCompressSync(new TextEncoder().encode(requestBody))),
    });
    expect(stream.headers.get("content-type")).toBe("text/event-stream");
    expect(await stream.text()).toContain(`"model":"${glm.slug}"`);
    const count = await fetch(`${url}/anthropic/v1/messages/count_tokens`, {
      method: "POST",
      headers,
      body: requestBody,
    });
    expect(await count.json()).toEqual({ input_tokens: 8 });
    const stale = await fetch(`${url}/anthropic/v1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "claude-kimchi-00000000000000000000" }),
    });
    expect(stale.status).toBe(404);
    expect(await stale.text()).toContain("Model is no longer available through Kimchi");
  });
  expect(calls).toEqual(
    ["/anthropic/v1/messages", "/anthropic/v1/messages/count_tokens"].map((path) => ({
      path,
      model: glm.slug,
      auth: `Bearer ${key}`,
    })),
  );
});

test.each([
  ["plan", "sso"],
  ["plan", "api-key"],
  ["usage-based", "sso"],
  ["usage-based", "api-key"],
] as const)(
  "combined Claude %s with Kimchi %s routes each picker selection",
  async (mode, kind) => {
    const key = "castai_v1_combined-fixture";
    if (kind === "sso") oauthCredential();
    else kimchiKey(key);
    desktopInstalled();
    const claude = sharedModels[0].id;
    const custom = "glm-5.3";
    const alias = "claude-kimchi-9691a990ed008a6a0ce0";
    const provider = "selected-anthropic";
    const token = "sk-ant-oat01-shared-fixture";
    const calls: {
      model: string;
      path: string;
      headers: Headers;
      body: Record<string, unknown>;
    }[] = [];
    const upstream = server(async (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/v1/models/metadata")
        return Response.json({
          models: [
            { ...sonnet[0], provider: "anthropic", provider_name: provider },
            { ...sonnet[0], slug: "claude-unavailable" },
            ...[custom, "auto"].map((slug) => ({ ...models[0], slug, display_name: slug })),
            { ...models[0], deprecated_at: "2026-11-17T14:00:00Z" },
          ],
        });
      if (path === "/v1/models") {
        expect(request.headers.get("x-provider-name")).toBe(provider);
        return Response.json({
          data: [{ id: claude, provider: "anthropic", provider_name: provider }],
        });
      }
      const body = (await request.json()) as Record<string, unknown> & { model: string };
      calls.push({ model: body.model, body, path, headers: request.headers });
      return new Response('event: message_stop\ndata: {"type":"message_stop"}\n\n', {
        headers: { "content-type": "text/event-stream" },
      });
    });
    process.env.KIMCHI_BASE_URL = upstream;
    const store: DesktopTokenStore = {
      get: async () => token,
      save: async () => {},
      remove: async () => {},
    };
    await setupSharedClaude({ mode, store, acquire: async () => token });
    const routing = loadGatewayState().claudeRouting!;
    expect(pickerInSettings()?.options?.map(({ model }) => model)).toEqual([
      claude,
      custom,
      "auto",
    ]);
    expect(desktopEntry().inferenceModels).toEqual([
      { name: claude },
      { name: alias, labelOverride: custom },
      { name: "claude-kimchi-929260ad9b9ea9fe0f35", labelOverride: "auto" },
    ]);
    await expect(
      setupSharedClaude({ desktopOnly: true, mode, provider: "wrong", store }),
    ).rejects.toThrow("shared Claude provider");
    expect(loadGatewayState().claudeRouting).toEqual(routing);
    await withSharedDaemon(routing, async (url) => {
      for (const [model, suffix] of [
        [claude, ""],
        [claude, "/count_tokens"],
        [custom, ""],
        [alias, ""],
        ["auto", ""],
      ]) {
        const response = await fetch(`${url}/anthropic/v1/messages${suffix}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${routing.localKey}`,
            "x-provider-name": "caller-override",
          },
          body: JSON.stringify({ model, stream: true }),
        });
        expect(response.status).toBe(200);
        expect(await response.text()).toContain("event: message_stop");
      }
      const fallback = await fetch(`${url}/anthropic/v1/messages`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${routing.localKey}`,
          "x-fallback-models": "glm-5.3,  mini-max",
          "x-provider-name": "caller-override",
        },
        body: JSON.stringify({ model: claude, stream: true }),
      });
      expect(fallback.status).toBe(200);
      await fallback.text();
      const excluded = await fetch(`${url}/anthropic/v1/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${routing.localKey}` },
        body: JSON.stringify({ model: "claude-unavailable" }),
      });
      expect(excluded.status).toBe(404);
      await excluded.body?.cancel();
    });
    const fallbackAttempt = calls.pop()!;
    expect(fallbackAttempt.headers.get("x-fallback-models")).toBe("glm-5.3,  mini-max");
    expect(fallbackAttempt.headers.has("x-provider-name")).toBe(false);
    expect(fallbackAttempt.body.provider).toBeUndefined();
    expect(calls.map(({ model }) => model)).toEqual([claude, claude, custom, custom, "auto"]);
    for (const { model, headers } of calls) {
      const usesPlan = mode === "plan" && model === claude;
      expect(headers.get("x-provider-name")).toBe(model === claude ? provider : null);
      expect(headers.get("authorization")).toBe(
        `Bearer ${usesPlan ? token : kind === "sso" ? "id-token" : key}`,
      );
      expect(headers.get("x-kimchi-authorization")).toBe(
        usesPlan && kind === "sso" ? "Bearer id-token" : null,
      );
      expect(headers.get("x-api-key")).toBe(usesPlan && kind === "api-key" ? key : null);
    }
  },
);

test("shared plan reauthorization preserves CLI settings and rolls back a rejected token", async () => {
  kimchiKey("castai_v1_shared-plan");
  desktopInstalled();
  const records = new Map<string, string>();
  const store: DesktopTokenStore = {
    get: async (id) => records.get(id),
    save: async (id, token) => void records.set(id, token),
    remove: async (id) => void records.delete(id),
  };
  const provider = "fixture-provider";
  let responseStatus = 200;
  let testRequests = 0;
  process.env.KIMCHI_BASE_URL = server((request) => {
    const path = new URL(request.url).pathname;
    if (path === "/v1/models/metadata") return Response.json({ models: [...models, ...sonnet] });
    expect(request.headers.get("x-provider-name")).toBe(provider);
    if (path === "/v1/models")
      return Response.json({
        data: [{ id: sharedModels[0].id, provider_name: provider, provider: "anthropic" }],
      });
    testRequests++;
    return Response.json({}, { status: responseStatus });
  });
  let acquired = 0;
  const acquire = async () => `sk-ant-oat01-shared-${++acquired}`;
  const options = { mode: "plan" as const, provider, store, acquire };
  await setupSharedClaude(options);
  const first = loadGatewayState();
  expect(first.claudeRouting?.mode).toBe("plan");
  expect(first.claudeRouting?.models.map(({ id }) => id)).toEqual([
    sharedModels[0].id,
    ...models.map(({ slug }) => slug),
  ]);
  expect(testRequests).toBe(0);
  const cliPaths = [claudeSettingsPath(), codexConfigPath(), codexCatalogPath()];
  const cliBefore = cliPaths.map((path) => readFileSync(path, "utf8"));
  await setupSharedClaude(options);
  expect(acquired).toBe(1);
  const targeted = { desktopOnly: true, renew: true, store, acquire, verify: async () => true };
  await expect(
    setupSharedClaude({
      ...targeted,
      acquire: async () => {
        throw new Error("Authorization canceled");
      },
    }),
  ).rejects.toThrow("Authorization canceled");
  expect(testRequests).toBe(0);
  expect(loadGatewayState().claudeRouting).toEqual(first.claudeRouting);
  responseStatus = 403;
  await expect(setupSharedClaude(targeted)).rejects.toThrow("403");
  expect(testRequests).toBe(1);
  expect(records.size).toBe(1);
  expect(loadGatewayState().claudeRouting).toEqual(first.claudeRouting);
  responseStatus = 429;
  const messages: string[] = [];
  await setupSharedClaude(targeted, (text) => messages.push(text));
  expect(testRequests).toBe(2);
  expect(messages.some((text) => text.includes("unverified"))).toBe(true);
  expect(cliPaths.map((path) => readFileSync(path, "utf8"))).toEqual(cliBefore);
  expect(loadGatewayState().previous).toEqual(first.previous);
  expect(loadGatewayState().claudeRouting?.localKey).toBe(first.claudeRouting?.localKey);
  expect(records.size).toBe(1);
  expect([...records.values()]).toEqual(["sk-ant-oat01-shared-3"]);
  await disable(undefined, store);
  expect(records.size).toBe(0);
  expect(loadGatewayState().claudeRouting).toBeUndefined();
});

test("shared plan refuses a changed Kimchi organization and never bills a fallback", async () => {
  oauthCredential();
  let calls = 0;
  const upstream = server((request) => {
    calls++;
    expect(request.headers.get("authorization")).toBe("Bearer sk-ant-oat01-shared-fixture");
    expect(request.headers.get("x-kimchi-authorization")).toBe("Bearer id-token");
    expect(request.headers.get("x-kimchi-organization-id")).toBe(org);
    expect(request.headers.get("x-provider-name")).toBe("fixture-provider");
    expect(request.headers.get("x-routing-enabled")).toBe("false");
    return Response.json({}, { status: 403 });
  });
  await withSharedDaemon(
    {
      mode: "plan",
      upstream,
      localKey: sharedKey,
      models: sharedModels,
      provider: "fixture-provider",
      credentialId: "fixture-id",
      kimchiIdentity: `sso:us:${org}:${user}`,
      clients: { code: false, desktop: false },
    },
    async (url) => {
      const send = () =>
        fetch(`${url}/anthropic/v1/messages`, {
          method: "POST",
          headers: { authorization: `Bearer ${sharedKey}` },
          body: JSON.stringify({ model: sharedModels[0].id }),
        });
      expect((await send()).status).toBe(403);
      const credential = loadCredential()!;
      saveCredential({ ...credential, orgId: "33333333-3333-4333-8333-333333333333" });
      expect((await send()).status).toBe(401);
    },
  );
  expect(calls).toBe(1);
});

test("shared setup restores an earlier Claude settings write if Codex configuration is invalid", async () => {
  kimchiKey("castai_v1_shared-usage");
  desktopInstalled();
  mkdirSync(dirname(claudeSettingsPath()), { recursive: true });
  const original = '{"env":{"ANTHROPIC_BASE_URL":"https://api.anthropic.com"}}';
  writeFileSync(claudeSettingsPath(), original);
  mkdirSync(codexConfigPath(), { recursive: true });
  process.env.KIMCHI_BASE_URL = modelsEndpoint([...sonnet, ...models]);
  await expect(setupSharedClaude({ mode: "usage-based" })).rejects.toThrow();
  expect(readFileSync(claudeSettingsPath(), "utf8")).toBe(original);
  expect(loadGatewayState()).toEqual({});
});

test("shared setup requires a mode and renews an unbound legacy plan during migration", async () => {
  desktopInstalled();
  kimchiKey("castai_v1_migration-key");
  const legacy = { localKey: "legacy-local-key", credentialId: "saved-plan", models: sharedModels };
  saveGatewayState({ enabled: true, mode: "proxy", desktopSubscription: legacy });
  await expect(setupSharedClaude({})).rejects.toThrow("replace the split Claude configuration");
  expect(loadGatewayState().desktopSubscription).toEqual(legacy);
  const records = new Map([[legacy.credentialId, "sk-ant-oat01-existing-plan"]]);
  const store: DesktopTokenStore = {
    get: async (id) => records.get(id),
    save: async (id, token) => void records.set(id, token),
    remove: async (id) => void records.delete(id),
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.origin !== DESKTOP_OAUTH_UPSTREAM) return originalFetch(input, init);
      if (url.pathname === "/v1/models/metadata") return Response.json({ models: sonnet });
      expect(request.headers.get("x-provider-name")).toBe("teams-test");
      return Response.json({
        data: [{ id: sharedModels[0].id, provider: "anthropic", provider_name: "teams-test" }],
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  try {
    await expect(setupSharedClaude({ mode: "plan", store })).rejects.toThrow("authorize");
    await setupSharedClaude({
      mode: "plan",
      store,
      acquire: async () => "sk-ant-oat01-renewed-plan",
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
  expect(loadGatewayState().claudeRouting).toMatchObject({ mode: "plan" });
  expect(loadGatewayState().desktopSubscription).toBeUndefined();
  expect([...records.values()]).toEqual(["sk-ant-oat01-renewed-plan"]);
});

test("shared usage-based requests use Kimchi SSO without a saved API key", async () => {
  oauthCredential();
  let calls = 0;
  const upstream = server((request) => {
    calls++;
    expect(request.headers.get("authorization")).toBe("Bearer id-token");
    expect(request.headers.get("x-castai-organization-id")).toBe(org);
    expect(request.headers.has("x-api-key")).toBe(false);
    return Response.json({ content: [] });
  });
  await withSharedDaemon(
    {
      mode: "usage-based",
      upstream,
      localKey: sharedKey,
      models: sharedModels,
      clients: { code: false, desktop: false },
    },
    async (url) => {
      const response = await fetch(`${url}/anthropic/v1/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${sharedKey}` },
        body: JSON.stringify({ model: sharedModels[0].id }),
      });
      expect(response.status).toBe(200);
    },
  );
  expect(calls).toBe(1);
});
