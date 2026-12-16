// The OMP half of the gateway wiring: `enable` installs the organization's gateway models
// under OMP's built-in `openai-codex` provider (models.yml) and scopes OMP's `enabledModels`
// allow-list to them, so the picker offers exactly what the gateway serves. Ownership is strict:
// the bridge refreshes only rows it wrote, leaves the person's rows and any personal allow-list
// alone, and restores what was there on disable. ChatGPT login state is read through OMP's own
// account listing and never copied into the bridge's files or logs (CAST AI, Apache-2.0:
// src/integrations/claude-code.ts, codex.ts).
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { isMap, isSeq, parseDocument, YAMLMap, YAMLSeq } from "yaml";
import type { GatewayModel } from "./gateway.ts";
import { compareVersions, validVersion } from "./install.ts";
import { writeFileAtomic } from "./platform.ts";
import { PROXY_PLACEHOLDER } from "./proxy-auth.ts";

const CODEX_API = "openai-codex-responses";
const ENABLED_MODELS_KEY = "enabledModels";

export interface OmpModel {
  id: string;
  name: string;
  api: "openai-codex-responses";
  reasoning?: boolean;
  input?: ("text" | "image")[];
  contextWindow?: number;
  maxTokens?: number;
}

/** What `enable` wrote into OMP's `enabledModels` allow-list, and what was there before it. */
export interface OmpEnabledModels {
  wrote: string[];
  previous: string[] | null;
}

export interface OmpSnapshot {
  path: string;
  settingsPath: string;
  baseUrl: string;
  chatGPTAvailable: boolean;
  models: OmpModel[];
  enabledModels?: OmpEnabledModels;
}

export interface OmpCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type OmpCommandRunner = (args: readonly string[]) => Promise<OmpCommandResult>;

async function runOmp(
  args: readonly string[],
  env: Record<string, string | undefined> = process.env,
): Promise<OmpCommandResult> {
  // KIMCHI_OMP_CLI swaps the binary under test; production always runs `omp` from PATH.
  const child = Bun.spawn([env.KIMCHI_OMP_CLI ?? "omp", ...args.slice(1)], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env,
    signal: AbortSignal.timeout(10_000),
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

export function ompAgentDir(env: Record<string, string | undefined>): string {
  if (env.PI_PROFILE || env.OMP_PROFILE)
    throw new Error("named OMP profiles are not supported for Kimchi gateway setup");
  // Absolute, like OMP itself resolves it: a relative value would make the snapshot's
  // models.yml path depend on the working directory the disable later runs from.
  if (env.PI_CODING_AGENT_DIR) return resolve(env.PI_CODING_AGENT_DIR);
  const home = env.KIMCHI_BRIDGE_CONFIG_HOME ?? homedir();
  const config = env.PI_CONFIG_DIR || ".omp";
  return join(isAbsolute(config) ? config : join(home, config), "agent");
}

/** The bridge's omp extension: omp discovers <agentDir>/extensions/<id>/index.js on its own. */
export const OMP_EXTENSION_ID = "kimchi-work";

/**
 * Install the omp extension payload from a package directory. The copy is the whole
 * registration — omp has no marketplace — and one rename swaps a previous payload, so a
 * session that already imported it keeps the old code.
 */
export function installOmpExtension(
  source: string,
  env: Record<string, string | undefined> = process.env,
): void {
  if (!existsSync(join(source, "index.js")))
    throw new Error(`the omp extension payload is missing index.js: ${source}`);
  const extensions = join(ompAgentDir(env), "extensions");
  mkdirSync(extensions, { recursive: true, mode: 0o700 });
  const target = join(extensions, OMP_EXTENSION_ID);
  const staged = join(extensions, `.${OMP_EXTENSION_ID}.new.${process.pid}`);
  rmSync(staged, { recursive: true, force: true });
  cpSync(source, staged, { recursive: true });
  try {
    rmSync(target, { recursive: true, force: true });
    renameSync(staged, target);
  } catch (error) {
    rmSync(staged, { recursive: true, force: true });
    throw error;
  }
}

/** Remove the omp extension; true when it was installed. */
export function removeOmpExtension(env: Record<string, string | undefined> = process.env): boolean {
  const target = join(ompAgentDir(env), "extensions", OMP_EXTENSION_ID);
  const existed = existsSync(target);
  rmSync(target, { recursive: true, force: true });
  return existed;
}

export class OmpInstallation {
  constructor(
    private readonly env: Record<string, string | undefined> = process.env,
    private readonly run: OmpCommandRunner = runOmp,
  ) {
    this.agentDir = ompAgentDir(this.env);
  }

  private readonly agentDir: string;

  async apply(options: {
    baseUrl: string;
    models: readonly GatewayModel[];
    previous?: OmpSnapshot;
    chatGPTAvailable?: boolean;
    notify?: (message: string) => void;
  }): Promise<OmpSnapshot | undefined> {
    if (!existsSync(this.agentDir)) return undefined;
    let result: OmpCommandResult;
    try {
      result = await this.run(["omp", "--version"]);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    // The version gate runs before the login probe: an older OMP must report the version
    // requirement, not whatever the account listing fails with on a release without it.
    if (result.code !== 0 || !supportedVersion(result.stdout.trim()))
      throw new Error("Kimchi gateway support requires OMP 19.4.9 or newer");
    const chatGPTAvailable = options.chatGPTAvailable ?? (await this.hasChatGPTAuthorization());

    const config = this.readConfig();
    const providers = mapAt(config.document, "providers");
    const existing = providers.get("openai-codex");
    const existingProvider =
      existing === undefined ? undefined : isMap(existing) ? existing : invalid("provider");
    // OMP rejects a provider that declares models without a baseUrl, so nobody can be using one;
    // the only writer that leaves it behind is an older bridge's disable. Re-own that remnant
    // instead of refusing: nothing usable is lost.
    const remnant = existingProvider !== undefined && existingProvider.get("baseUrl") === undefined;
    if (existingProvider !== undefined && !remnant && !options.previous)
      throw new Error(
        "OMP already has an openai-codex override; merge it manually or remove it first",
      );
    const previous = remnant ? undefined : options.previous;
    const provider = existingProvider === undefined || remnant ? new YAMLMap() : existingProvider;
    if (existingProvider === undefined || remnant) providers.set("openai-codex", provider);

    if (previous) {
      if (previous.path !== config.path)
        throw new Error("OMP config directory changed; disable the old gateway setup first");
      validateOwnedProvider(provider, previous);
    }

    provider.set("baseUrl", options.baseUrl);
    provider.set("api", CODEX_API);
    if (chatGPTAvailable) {
      provider.delete("apiKey");
      provider.set("auth", "oauth");
    } else {
      provider.delete("auth");
      provider.set("apiKey", PROXY_PLACEHOLDER);
    }
    const models = ompModels(options.models);
    upsertModels(provider, models, previousModelsOf(previous));
    writeFileAtomic(config.path, String(config.document), 0o600);

    const settings = this.readSettings();
    const enabledModels = applyEnabledModels(
      settings.document,
      models,
      previous?.enabledModels,
      options.notify ?? (() => {}),
    );
    if (enabledModels) writeFileAtomic(settings.path, String(settings.document), 0o600);
    return {
      path: config.path,
      settingsPath: settings.path,
      baseUrl: options.baseUrl,
      chatGPTAvailable,
      models,
      ...(enabledModels ? { enabledModels } : {}),
    };
  }

  /** Rewrites the managed endpoint after a daemon port move, touching nothing else. */
  repoint(previous: OmpSnapshot, baseUrl: string): OmpSnapshot {
    const config = this.readConfig(previous.path);
    const providers = config.root.get("providers");
    if (!isMap(providers)) throw new Error("OMP's models config lost its providers");
    const provider = providers.get("openai-codex");
    if (!isMap(provider))
      throw new Error("OMP's openai-codex provider is gone; run kimchi bridge setup again");
    validateOwnedProvider(provider, previous);
    provider.set("baseUrl", baseUrl);
    writeFileAtomic(config.path, String(config.document), 0o600);
    return { ...previous, baseUrl };
  }

  restore(snapshot: OmpSnapshot): void {
    const config = this.readConfig(snapshot.path);
    const providers = config.root.get("providers");
    if (!isMap(providers)) return;
    const provider = providers.get("openai-codex");
    if (!isMap(provider)) return;
    removeOwnedModels(provider, previousModelsOf(snapshot));
    // Rows the bridge does not own stay, and OMP rejects custom models without a
    // baseUrl: the provider block is left whole whenever any row survives, rather
    // than half-dismantled into a config OMP refuses to load.
    const remainingModels = provider.get("models");
    // Only a provider still pointing at our endpoint is verifiably ours to dismantle: one the
    // person repointed to another baseUrl may reuse our api and auth values deliberately,
    // so its transport and auth stay even when every bridge-owned row is gone.
    if (
      (!isSeq(remainingModels) || remainingModels.items.length === 0) &&
      provider.get("baseUrl") === snapshot.baseUrl
    ) {
      provider.delete("baseUrl");
      if (provider.get("api") === CODEX_API) provider.delete("api");
      if (snapshot.chatGPTAvailable) {
        if (provider.get("auth") === "oauth") provider.delete("auth");
      } else if (provider.get("apiKey") === PROXY_PLACEHOLDER) {
        provider.delete("apiKey");
      }
      if (provider.items.length === 0) providers.delete("openai-codex");
      if (providers.items.length === 0) config.root.delete("providers");
    }
    writeFileAtomic(config.path, String(config.document), 0o600);

    if (snapshot.enabledModels && snapshot.settingsPath) {
      const settings = this.readSettings(snapshot.settingsPath);
      const current = stringSeq(settings.document.get(ENABLED_MODELS_KEY));
      if (current && JSON.stringify(current) === JSON.stringify(snapshot.enabledModels.wrote)) {
        if (snapshot.enabledModels.previous === null) settings.document.delete(ENABLED_MODELS_KEY);
        else settings.document.set(ENABLED_MODELS_KEY, snapshot.enabledModels.previous);
        writeFileAtomic(settings.path, String(settings.document), 0o600);
      }
    }
  }

  private configPath(): string {
    const yml = join(this.agentDir, "models.yml");
    if (existsSync(yml)) return yml;
    const yaml = join(this.agentDir, "models.yaml");
    return existsSync(yaml) ? yaml : yml;
  }

  private settingsPath(): string {
    const yml = join(this.agentDir, "config.yml");
    if (existsSync(yml)) return yml;
    const yaml = join(this.agentDir, "config.yaml");
    return existsSync(yaml) ? yaml : yml;
  }

  private readConfig(path = this.configPath()): {
    document: ReturnType<typeof parseDocument>;
    root: YAMLMap;
    path: string;
  } {
    const document = this.readDocument(path);
    const root = mapRoot(document.contents);
    return { document, root, path };
  }

  private readSettings(path = this.settingsPath()): {
    document: ReturnType<typeof parseDocument>;
    root: YAMLMap;
    path: string;
  } {
    const document = this.readDocument(path);
    const root = mapRoot(document.contents);
    return { document, root, path };
  }

  private readDocument(path: string): ReturnType<typeof parseDocument> {
    let text = "";
    try {
      const bytes = readFileSync(path);
      if (bytes.length > 1 << 20) throw new Error("OMP config file is too large");
      text = bytes.toString("utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const document = parseDocument(text || "{}", { keepSourceTokens: true });
    if (document.errors.length) throw new Error("OMP config file could not be parsed");
    return document;
  }

  private hasChatGPTAuthorization(): Promise<boolean> {
    return ompHasChatGPTAuthorization(this.env, this.run);
  }
}

/**
 * Whether OMP itself holds a ChatGPT login, asked through its own account listing. Throws when OMP is
 * absent or its state cannot be read: callers that can proceed without it catch and decide, and
 * `OmpInstallation.apply` refuses to guess. An environment Codex bearer counts as one.
 */
export async function ompHasChatGPTAuthorization(
  env: Record<string, string | undefined> = process.env,
  run: OmpCommandRunner = runOmp,
): Promise<boolean> {
  const envToken = env.OPENAI_CODEX_OAUTH_TOKEN?.trim();
  if (envToken) return true;
  const result = await run(["omp", "token", "openai-codex", "--list"]);
  if (result.code === 0) return true;
  if (result.stderr.includes('No OAuth accounts found for provider "openai-codex".')) return false;
  throw new Error(
    "OMP ChatGPT login state is unavailable; complete login or verify OMP config first",
  );
}

function supportedVersion(version: string): boolean {
  const normalized = `v${version.startsWith("omp/") ? version.slice(4) : version}`;
  return validVersion(normalized) && compareVersions(normalized, "v19.4.9") >= 0;
}

/** The rows a snapshot says the bridge wrote. */
function previousModelsOf(snapshot: OmpSnapshot | undefined): OmpModel[] {
  return snapshot?.models ?? [];
}

function ompModels(models: readonly GatewayModel[]): OmpModel[] {
  const seen = new Set<string>();
  const list: OmpModel[] = [];
  for (const model of models) {
    if (!model.slug || seen.has(model.slug)) continue;
    seen.add(model.slug);
    const positive = (value: number) => (value > 0 ? value : undefined);
    list.push({
      id: model.slug,
      name: model.display_name || model.slug,
      api: CODEX_API,
      ...(typeof model.reasoning === "boolean" ? { reasoning: model.reasoning } : {}),
      ...((model.input_modalities ?? []).includes("image") ? { input: ["text", "image"] } : {}),
      ...(positive(model.limits.context_window) !== undefined
        ? { contextWindow: positive(model.limits.context_window) }
        : {}),
      ...(positive(model.limits.max_output_tokens) !== undefined
        ? { maxTokens: positive(model.limits.max_output_tokens) }
        : {}),
    });
  }
  return list;
}

/** Refreshes the bridge's rows in place, drops rows the feed dropped, and appends new ones; the person's rows stay. */
function upsertModels(provider: YAMLMap, models: OmpModel[], previous: OmpModel[]): void {
  const modelsNode = provider.get("models");
  const items =
    modelsNode === undefined ? new YAMLSeq() : isSeq(modelsNode) ? modelsNode : invalid("models");
  provider.set("models", items);
  const previousById = new Map(previous.map((model) => [model.id, model]));
  const nextById = new Map(models.map((model) => [model.id, model]));
  const drop: number[] = [];
  for (let index = 0; index < items.items.length; index++) {
    const entry = items.items[index];
    if (!isMap(entry)) continue;
    const id = entry.get("id");
    if (typeof id !== "string") continue;
    const was = previousById.get(id);
    if (was === undefined) continue; // the person's row: never touched
    if (!sameModel(entry.toJSON(), was))
      throw new Error(`OMP's ${id} model was changed outside Kimchi gateway setup`);
    if (!nextById.has(id)) {
      drop.push(index);
      continue;
    }
    applyModel(entry, nextById.get(id)!);
  }
  for (const index of drop.reverse()) items.delete(index);
  for (const model of models) {
    if (items.items.some((entry) => isMap(entry) && entry.get("id") === model.id)) continue;
    if (previousById.has(model.id))
      throw new Error(
        `OMP's ${model.id} model was removed after gateway setup; restore it manually first`,
      );
    items.add(model);
  }
  if (items.items.length === 0) provider.delete("models");
}

function applyModel(entry: YAMLMap, model: OmpModel): void {
  entry.set("name", model.name);
  entry.set("api", model.api);
  for (const key of ["reasoning", "input", "contextWindow", "maxTokens"] as const) {
    if (model[key] === undefined) entry.delete(key);
    else entry.set(key, model[key]);
  }
}

/**
 * Structural equality that ignores key order: applyModel appends a newly applicable field
 * (a model gaining image input, say) at the end of its YAML row, while the snapshot's model
 * keeps the literal's order — the bridge's own row must never read back as user-edited.
 */
function sameModel(current: unknown, recorded: OmpModel): boolean {
  const sameValue = (a: unknown, b: unknown): boolean => {
    if (a === b) return true;
    if (Array.isArray(a) && Array.isArray(b))
      return a.length === b.length && a.every((item, index) => sameValue(item, b[index]));
    if (a && b && typeof a === "object" && typeof b === "object") {
      const keys = Object.keys(a);
      return (
        keys.length === Object.keys(b).length &&
        keys.every(
          (key) =>
            key in (b as Record<string, unknown>) &&
            sameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
        )
      );
    }
    return false;
  };
  return sameValue(current, recorded);
}

/** Restricts OMP's picker to the bridge's models; a personal allow-list is left untouched with a warning. */
function applyEnabledModels(
  document: ReturnType<typeof parseDocument>,
  models: OmpModel[],
  previous: OmpEnabledModels | undefined,
  notify: (message: string) => void,
): OmpEnabledModels | undefined {
  const selectors = models.map((model) => `openai-codex/${model.id}`);
  const node = document.get(ENABLED_MODELS_KEY);
  if (node !== undefined && node !== null) {
    const current = stringSeq(node);
    if (current === undefined) {
      notify(
        "OMP's enabledModels is not a plain model list; leaving it untouched, so models the gateway does not serve may still appear in the picker.",
      );
      return undefined;
    }
    if (current.length > 0) {
      if (previous && JSON.stringify(current) === JSON.stringify(previous.wrote)) {
        document.set(ENABLED_MODELS_KEY, selectors);
        return { wrote: selectors, previous: previous.previous };
      }
      notify(
        "OMP has its own enabledModels allow-list; leaving it untouched, so models the gateway does not serve may still appear in the picker.",
      );
      return undefined;
    }
  }
  document.set(ENABLED_MODELS_KEY, selectors);
  const current = node === undefined || node === null ? null : stringSeq(node);
  return { wrote: selectors, previous: current ?? null };
}

function validateOwnedProvider(provider: YAMLMap, snapshot: OmpSnapshot): void {
  if (provider.get("baseUrl") !== snapshot.baseUrl || provider.get("api") !== CODEX_API)
    throw new Error("OMP's Codex endpoint changed after gateway setup; leaving it untouched");
  if (snapshot.chatGPTAvailable) {
    if (provider.get("auth") !== "oauth" || provider.get("apiKey") !== undefined)
      throw new Error("OMP's Codex auth changed after gateway setup; leaving it untouched");
  } else {
    if (provider.get("auth") !== undefined || provider.get("apiKey") !== PROXY_PLACEHOLDER)
      throw new Error("OMP's Codex auth changed after gateway setup; leaving it untouched");
  }
}

function removeOwnedModels(provider: YAMLMap, models: OmpModel[]): void {
  const modelsNode = provider.get("models");
  if (!isSeq(modelsNode)) return;
  const drop: number[] = [];
  for (let index = 0; index < modelsNode.items.length; index++) {
    const entry = modelsNode.items[index];
    if (!isMap(entry)) continue;
    const id = entry.get("id");
    if (typeof id !== "string") continue;
    const was = models.find((model) => model.id === id);
    if (was && sameModel(entry.toJSON(), was)) drop.push(index);
  }
  for (const index of drop.reverse()) modelsNode.delete(index);
  if (modelsNode.items.length === 0) provider.delete("models");
}

function stringSeq(value: unknown): string[] | undefined {
  if (!isSeq(value)) return undefined;
  const json = value.toJSON();
  if (!Array.isArray(json) || !json.every((item) => typeof item === "string")) return undefined;
  return json as string[];
}

function mapRoot(value: unknown): YAMLMap {
  return isMap(value) ? value : invalid("root");
}

function mapAt(
  parent: { get(key: unknown): unknown; set(key: unknown, value: unknown): void },
  key: string,
): YAMLMap {
  const value = parent.get(key);
  if (value === undefined) {
    const created = new YAMLMap();
    parent.set(key, created);
    return created;
  }
  return isMap(value) ? value : invalid(key);
}

function invalid(part: string): never {
  throw new Error(`OMP models config has an invalid ${part}`);
}
