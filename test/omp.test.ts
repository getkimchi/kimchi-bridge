import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { parse as parseYaml, parseDocument, YAMLMap, YAMLSeq } from "yaml";
import {
  installOmpExtension,
  OmpInstallation,
  ompAgentDir,
  removeOmpExtension,
  type OmpCommandRunner,
  type OmpSnapshot,
} from "../src/omp.ts";
import type { GatewayModel } from "../src/gateway.ts";
import { object } from "../src/kimchi.ts";
import { PROXY_PLACEHOLDER } from "../src/proxy-auth.ts";

let root: string;
let env: Record<string, string | undefined>;
const baseUrl = "http://127.0.0.1:8766/openai/v1";
const feed: GatewayModel[] = [
  {
    slug: "auto",
    display_name: "Auto",
    provider: "ai-enabler",
    reasoning: true,
    limits: { context_window: 1048576, max_output_tokens: 131072 },
  },
  {
    slug: "gpt-6.2-sol",
    display_name: "GPT 6.2 Sol",
    provider: "chatgpt",
    reasoning: true,
    limits: { context_window: 922000, max_output_tokens: 128000 },
  },
  {
    slug: "deepseek-v4.1-flash-1017",
    display_name: "DeepSeek Flash",
    provider: "ai-enabler",
    limits: { context_window: 262144, max_output_tokens: 32768 },
  },
];
const enabled = [
  "openai-codex/auto",
  "openai-codex/gpt-6.2-sol",
  "openai-codex/deepseek-v4.1-flash-1017",
];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "kimchi-bridge-omp-"));
  env = { KIMCHI_BRIDGE_CONFIG_HOME: root, PI_CODING_AGENT_DIR: join(root, "agent") };
  mkdirSync(env.PI_CODING_AGENT_DIR!, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function runner(): OmpCommandRunner {
  return async (args) =>
    args[1] === "--version"
      ? { code: 0, stdout: "omp/19.4.9\n", stderr: "" }
      : { code: 0, stdout: "1. test-account\n", stderr: "" };
}

function provider(path: string): Record<string, unknown> {
  return object(object(parseYaml(readFileSync(path, "utf8")).providers)["openai-codex"]);
}

function settings(): Record<string, unknown> {
  return parseYaml(readFileSync(join(env.PI_CODING_AGENT_DIR!, "config.yml"), "utf8"));
}

async function apply(
  chatGPTAvailable = true,
  models: readonly GatewayModel[] = feed,
): Promise<OmpSnapshot> {
  const snapshot = await new OmpInstallation(env, runner()).apply({
    baseUrl,
    models,
    chatGPTAvailable,
  });
  expect(snapshot).toBeDefined();
  return snapshot!;
}

test("declares every feed model under openai-codex and restricts the picker to them", async () => {
  const snapshot = await apply(true);
  const installed = provider(snapshot.path);
  expect(installed).toMatchObject({ baseUrl, api: "openai-codex-responses", auth: "oauth" });
  expect(installed.apiKey).toBeUndefined();
  const rows = (installed.models as unknown[]).map((row) => object(row));
  expect(rows.map((row) => row.id)).toEqual(["auto", "gpt-6.2-sol", "deepseek-v4.1-flash-1017"]);
  expect(rows[1]).toMatchObject({
    id: "gpt-6.2-sol",
    name: "GPT 6.2 Sol",
    api: "openai-codex-responses",
    reasoning: true,
    contextWindow: 922000,
    maxTokens: 128000,
  });
  expect(settings().enabledModels).toEqual(enabled);
  expect(snapshot.models).toHaveLength(3);
  expect(snapshot.enabledModels?.wrote).toEqual(enabled);
  expect(snapshot.enabledModels?.previous).toBeNull();
});

test("an image-capable feed model keeps image input, and older OMP is refused", async () => {
  const snapshot = await apply(true, [
    ...feed,
    {
      slug: "vision-model",
      display_name: "Vision",
      provider: "ai-enabler",
      input_modalities: ["text", "image"],
      limits: { context_window: 262144, max_output_tokens: 32768 },
    },
  ]);
  const rows = (provider(snapshot.path).models as unknown[]).map((row) => object(row));
  expect(rows.find((row) => row.id === "vision-model")).toMatchObject({
    input: ["text", "image"],
  });

  await expect(
    new OmpInstallation(env, async () => ({
      code: 0,
      stdout: "omp/19.4.8\n",
      stderr: "",
    })).apply({ baseUrl, models: feed, chatGPTAvailable: false }),
  ).rejects.toThrow("requires OMP 19.4.9");
});

test("a field the feed adds to a managed row updates in place and still restores", async () => {
  const omp = new OmpInstallation(env, runner());
  const first = await omp.apply({ baseUrl, models: feed, chatGPTAvailable: true });
  // The feed gains image input: applyModel appends the new key after the row's existing keys
  // while the snapshot's model keeps its own order, which must never read as a user edit.
  const visionFeed = feed.map((model) =>
    model.slug === "auto" ? { ...model, input_modalities: ["text", "image"] } : model,
  );
  const gained = await omp.apply({
    baseUrl,
    models: visionFeed,
    previous: first,
    chatGPTAvailable: true,
  });
  expect(gained?.models.find((model) => model.id === "auto")?.input).toEqual(["text", "image"]);
  const third = await omp.apply({
    baseUrl,
    models: visionFeed,
    previous: gained,
    chatGPTAvailable: true,
  });
  expect(third).toBeDefined();
  omp.restore(third!);
  expect((provider(third!.path).models as unknown[] | undefined) ?? []).toEqual([]);
});

test("restore leaves a repointed provider's transport and auth alone", async () => {
  const omp = new OmpInstallation(env, runner());
  const snapshot = await omp.apply({ baseUrl, models: feed, chatGPTAvailable: true });
  const path = join(env.PI_CODING_AGENT_DIR!, "models.yml");
  const doc = parseDocument(readFileSync(path, "utf8"));
  const repointed = (doc.get("providers") as YAMLMap).get("openai-codex") as YAMLMap;
  repointed.set("baseUrl", "https://elsewhere.example/v1");
  writeFileSync(path, String(doc));

  omp.restore(snapshot!);

  // The person's replacement provider keeps the transport and auth values it reused; only
  // the bridge's own rows are gone.
  const after = parseYaml(readFileSync(path, "utf8")) as {
    providers: { "openai-codex"?: Record<string, unknown> };
  };
  expect(after.providers["openai-codex"]).toMatchObject({
    baseUrl: "https://elsewhere.example/v1",
    api: "openai-codex-responses",
    auth: "oauth",
  });
  expect((after.providers["openai-codex"]?.models as unknown[] | undefined) ?? []).toEqual([]);
});

test("a nonempty environment Codex bearer is preserved without requiring a JWT shape", async () => {
  const installation = new OmpInstallation(
    { ...env, OPENAI_CODEX_OAUTH_TOKEN: "opaque-codex-bearer" },
    async (args) =>
      args[1] === "--version"
        ? { code: 0, stdout: "omp/19.4.9\n", stderr: "" }
        : Promise.reject(new Error("token lookup must not run for an environment bearer")),
  );
  const snapshot = await installation.apply({ baseUrl, models: feed });
  expect(snapshot).toBeDefined();
  expect(provider(snapshot!.path)).toMatchObject({ baseUrl, auth: "oauth" });
  expect(provider(snapshot!.path).apiKey).toBeUndefined();
});

test("without a ChatGPT login the generated config uses the proxy placeholder", async () => {
  const snapshot = await apply(false);
  expect(provider(snapshot.path)).toMatchObject({ apiKey: PROXY_PLACEHOLDER });
  expect(provider(snapshot.path).auth).toBeUndefined();
});

test("a repeated apply refreshes rows and the allow-list while keeping the person's models", async () => {
  const previous = await apply(true);
  const installation = new OmpInstallation(env, runner());
  const updated = parseDocument(readFileSync(previous.path, "utf8"), { keepSourceTokens: true });
  const providerMap = updated.getIn(["providers", "openai-codex"]) as YAMLMap;
  (providerMap.get("models") as YAMLSeq).add({
    id: "gpt-user-owned",
    api: "openai-codex-responses",
  });
  writeFileSync(previous.path, String(updated));

  const moved = await installation.apply({
    baseUrl: "http://127.0.0.1:8767/openai/v1",
    // deepseek dropped, gpt limits changed
    models: [feed[0], { ...feed[1], limits: { context_window: 65536, max_output_tokens: 4096 } }],
    previous,
  });
  expect(moved).toBeDefined();
  const rows = (provider(previous.path).models as unknown[]).map((row) => object(row));
  expect(rows.map((row) => row.id)).toEqual(["auto", "gpt-6.2-sol", "gpt-user-owned"]);
  expect(rows[1]).toMatchObject({ contextWindow: 65536, maxTokens: 4096 });
  expect(settings().enabledModels).toEqual(["openai-codex/auto", "openai-codex/gpt-6.2-sol"]);

  installation.restore(moved!);
  // The person's row stays, and it needs the provider's endpoint: the block is left whole.
  const restored = provider(previous.path);
  expect(restored).toMatchObject({
    baseUrl: "http://127.0.0.1:8767/openai/v1",
    api: "openai-codex-responses",
    auth: "oauth",
    models: [{ id: "gpt-user-owned", api: "openai-codex-responses" }],
  });
  expect(settings().enabledModels).toBeUndefined();
});

test("disable leaves a deliberately edited row alone and a later apply refuses to reset it", async () => {
  const snapshot = await apply(false);
  const installation = new OmpInstallation(env, runner());
  writeFileSync(
    snapshot.path,
    readFileSync(snapshot.path, "utf8").replace("name: Auto", "name: User Auto"),
  );
  // The edited row is the person's now: re-applying refuses to touch it.
  await expect(installation.apply({ baseUrl, models: feed, previous: snapshot })).rejects.toThrow(
    "changed outside Kimchi gateway setup",
  );
  installation.restore(snapshot);
  const rows = (provider(snapshot.path).models as unknown[]).map((row) => object(row));
  expect(rows.find((row) => row.id === "auto")).toMatchObject({ id: "auto", name: "User Auto" });
  // The edited row needs the endpoint, so the provider stays whole and valid.
  expect(provider(snapshot.path)).toMatchObject({ baseUrl, api: "openai-codex-responses" });
});

test("enable re-owns a provider a broken disable left without a baseUrl", async () => {
  writeFileSync(
    join(env.PI_CODING_AGENT_DIR!, "models.yml"),
    "providers:\n  openai-codex:\n    api: openai-codex-responses\n    auth: oauth\n    models:\n      - id: auto\n        api: openai-codex-responses\n",
  );
  const snapshot = await apply(true);
  const installed = provider(snapshot.path);
  expect(installed).toMatchObject({ baseUrl, api: "openai-codex-responses", auth: "oauth" });
  expect((installed.models as unknown[]).map((row) => object(row).id)).toEqual([
    "auto",
    "gpt-6.2-sol",
    "deepseek-v4.1-flash-1017",
  ]);
  expect(settings().enabledModels).toEqual(enabled);
});

test("an existing user-owned Codex override is never silently replaced", async () => {
  const path = join(env.PI_CODING_AGENT_DIR!, "models.yml");
  const existing = "providers:\n  openai-codex:\n    baseUrl: https://chatgpt.example.invalid/v1\n";
  writeFileSync(path, existing);
  await expect(apply()).rejects.toThrow("already has an openai-codex override");
  expect(readFileSync(path, "utf8")).toBe(existing);
});

test("a personal enabledModels allow-list is left untouched with a warning", async () => {
  writeFileSync(
    join(env.PI_CODING_AGENT_DIR!, "config.yml"),
    "enabledModels:\n  - anthropic/claude-x\n",
  );
  const notes: string[] = [];
  const snapshot = await new OmpInstallation(env, runner()).apply({
    baseUrl,
    models: feed,
    notify: (message) => notes.push(message),
  });
  expect(snapshot).toBeDefined();
  expect(settings().enabledModels).toEqual(["anthropic/claude-x"]);
  expect(snapshot!.enabledModels).toBeUndefined();
  expect(notes.some((message) => message.includes("own enabledModels allow-list"))).toBe(true);
});

test("repoint rewrites the endpoint and touches nothing else", async () => {
  const snapshot = await apply(true);
  const updated = parseDocument(readFileSync(snapshot.path, "utf8"), { keepSourceTokens: true });
  const providerMap = updated.getIn(["providers", "openai-codex"]) as YAMLMap;
  (providerMap.get("models") as YAMLSeq).add({
    id: "gpt-user-owned",
    api: "openai-codex-responses",
  });
  writeFileSync(snapshot.path, String(updated));

  const moved = new OmpInstallation(env, runner()).repoint(
    snapshot,
    "http://127.0.0.1:8768/openai/v1",
  );
  expect(moved.baseUrl).toBe("http://127.0.0.1:8768/openai/v1");
  const rows = (provider(snapshot.path).models as unknown[]).map((row) => object(row));
  expect(rows.map((row) => row.id)).toEqual([
    "auto",
    "gpt-6.2-sol",
    "deepseek-v4.1-flash-1017",
    "gpt-user-owned",
  ]);
  expect(settings().enabledModels).toEqual(enabled);
});

test("agent directory honors explicit paths, config roots, and named-profile refusal", () => {
  expect(ompAgentDir({ PI_CODING_AGENT_DIR: "/tmp/custom-agent" })).toBe("/tmp/custom-agent");
  // A relative override resolves against the working directory, so a later disable from
  // another directory still finds the managed models.yml.
  expect(ompAgentDir({ PI_CODING_AGENT_DIR: "relative/agent" })).toBe(resolve("relative/agent"));
  expect(isAbsolute(ompAgentDir({ PI_CODING_AGENT_DIR: "relative/agent" }))).toBe(true);
  expect(ompAgentDir({ KIMCHI_BRIDGE_CONFIG_HOME: "/tmp/home" })).toBe("/tmp/home/.omp/agent");
  expect(() => ompAgentDir({ PI_PROFILE: "work" })).toThrow("named OMP profiles");
  expect(() => ompAgentDir({ OMP_PROFILE: "work" })).toThrow("named OMP profiles");
});

test("auth-listing errors never provide a fallback that would mask stored OAuth", async () => {
  const installation = new OmpInstallation(env, async (args) =>
    args[1] === "--version"
      ? { code: 0, stdout: "omp/19.4.9", stderr: "" }
      : { code: 1, stdout: "", stderr: "account store unavailable" },
  );
  const path = join(env.PI_CODING_AGENT_DIR!, "models.yml");
  await expect(installation.apply({ baseUrl, models: feed })).rejects.toThrow(
    "login state is unavailable",
  );
  expect(() => readFileSync(path)).toThrow();
});

test("an unsupported OMP reports the version requirement before its login state", async () => {
  const installation = new OmpInstallation(env, async (args) =>
    args[1] === "--version"
      ? { code: 0, stdout: "omp/18.0.0", stderr: "" }
      : { code: 1, stdout: "", stderr: "account store unavailable" },
  );
  await expect(installation.apply({ baseUrl, models: feed })).rejects.toThrow(
    "Kimchi gateway support requires OMP 19.4.9",
  );
});

test("named profiles are rejected before any configuration is written", () => {
  const file = join(env.PI_CODING_AGENT_DIR!, "missing", "models.yml");
  expect(() => new OmpInstallation({ ...env, PI_PROFILE: "work" }, runner())).toThrow(
    "named OMP profiles",
  );
  expect(readFileSafe(file)).toBeUndefined();
});

test("the omp extension installs, replaces and removes in omp's extensions directory", () => {
  const source = join(root, "payload");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "index.js"), "export default function hook() {}\n");
  installOmpExtension(source, env);
  const target = join(env.PI_CODING_AGENT_DIR!, "extensions", "kimchi-work");
  expect(readFileSync(join(target, "index.js"), "utf8")).toBe(
    "export default function hook() {}\n",
  );
  writeFileSync(join(source, "index.js"), "export default function next() {}\n");
  installOmpExtension(source, env);
  expect(readFileSync(join(target, "index.js"), "utf8")).toBe(
    "export default function next() {}\n",
  );
  expect(removeOmpExtension(env)).toBe(true);
  expect(existsSync(target)).toBe(false);
  expect(removeOmpExtension(env)).toBe(false);
});

test("the omp extension installs into a fresh agent directory and rejects a bad payload", () => {
  const fresh = { KIMCHI_BRIDGE_CONFIG_HOME: root };
  const source = join(root, "payload");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "index.js"), "export default function hook() {}\n");
  installOmpExtension(source, fresh);
  expect(existsSync(join(root, ".omp/agent/extensions/kimchi-work/index.js"))).toBe(true);
  expect(() => installOmpExtension(join(root, "missing"), fresh)).toThrow("index.js");
});

function readFileSafe(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}
