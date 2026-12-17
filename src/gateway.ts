// Local loopback reverse proxy for the Kimchi LLM gateway, plus the Claude
// Code and Codex config writers that point the CLIs at it. Every sign-in
// routes through the proxy: OAuth keeps its bearer fresh and its SSO
// organization header, an API key rides on each request, and each model
// request carries Kimchi's billing tag so its bill can be found, as Kimchi's
// own requests do (CAST AI, Apache-2.0: src/integrations/claude-code.ts,
// codex.ts, extensions/work-attribution/request-tags.ts).
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import type { Config } from "./settings.ts";
import { stateRoot } from "./settings.ts";
import type { SignIn } from "./kimchi.ts";
import { baseUrl, kimchiSignIn } from "./kimchi.ts";
import {
  type CliEntry,
  cliEntry,
  installPrefix,
  lockSync,
  within,
  writeFileAtomic,
} from "./platform.ts";
import { OmpInstallation, ompHasChatGPTAuthorization, type OmpSnapshot } from "./omp.ts";
import {
  bearerToken,
  credentialPath,
  deleteCredential,
  endpointsForCredential,
  ensureFresh,
  gatewayHeaders,
  isInvalidGrant,
  loadCredential,
  normalizeEndpoint,
  refreshOAuth,
  saveCredential,
  seedFromKimchi,
} from "./oauth.ts";
import { billingTags, noteSideCall, readResponseId, recordTag } from "./request-tags.ts";
import { inspectRequest, requestModel } from "./request-body.ts";
import {
  keyHeaders,
  OMP_RESPONSES_PATH,
  planProxyAuth,
  PROXY_PLACEHOLDER,
  RESPONSES_PATH,
} from "./proxy-auth.ts";
import {
  type DesktopGatewayAuth,
  type DesktopOAuthModel,
  DESKTOP_OAUTH_PATH,
  DESKTOP_OAUTH_PROVIDER,
  DESKTOP_OAUTH_UPSTREAM,
  desktopOAuthHandler,
  fetchDesktopOAuthModels,
  isKimchiKey,
  isSetupToken,
} from "./desktop-oauth.ts";
import {
  type DesktopSubscription,
  type DesktopTokenStore,
  desktopTokenStore,
  prepareDesktopSubscription,
} from "./desktop-oauth-setup.ts";
import {
  buildCodexCatalog,
  CHATGPT_FEED_PROVIDER,
  chatgptFeedModelUsable,
  CODEX_ORDINARY_ROUTE,
  CODEX_SUBSCRIPTION_ROUTE,
  codexCatalogPath,
  codexConfigPath,
  CodexInstallation,
  hasUsableChatGPTLogin,
  UNSUPPORTED_SUBSCRIPTION_MODEL,
  type CodexRoute,
} from "./codex.ts";

const DEFAULT_PORT = 8766;
const PORT_SCAN_SPAN = 10;
const HEALTH_PATH = "/healthz";
const HEALTH_MARKER = "kimchi-bridge-gateway";
/** Placeholder bearer for proxy mode; the proxy replaces it per request. */
const CLAUDE_LOCAL_KEY_PREFIX = "kimchi-claude-local-";
/** Bounds the file the daemon reads on every request; the picker snapshot used to exceed the old 16 KiB limit. */
const MAX_GATEWAY_STATE_BYTES = 1 << 20;

export type GatewayMode = "proxy" | "direct";

type ClaudeRouting = {
  upstream: string;
  localKey: string;
  models: DesktopOAuthModel[];
  clients: { code: boolean; desktop: boolean };
  providerModelIds?: string[];
} & (
  | { mode: "usage-based"; provider?: string; kimchiIdentity?: string }
  | {
      mode: "plan";
      provider: string;
      credentialId: string;
      kimchiIdentity: string;
    }
);

export interface GatewayState {
  enabled?: boolean;
  mode?: GatewayMode;
  port?: number;
  pid?: number;
  region?: string;
  organizationId?: string;
  desktopSubscription?: DesktopSubscription;
  /** The feed's subscription-routable slugs at the last enable: the proxy classifies routes from
   * this, harness-independently, because each harness's own catalogue is gated by its own login. */
  subscriptionModels?: string[];
  claudeRouting?: ClaudeRouting;
  /** Targeted Desktop setup preserves CLI settings on daemon startup. "none" also skips CLI rollback. */
  cliSetup?: "none" | "preserve";
  /** Pre-existing CLI values `enable` overwrote, so `disable` can restore them. */
  previous?: {
    claude?: Record<string, string | null>;
    /** Claude Code's model picker block before the bridge wrote one: null absent, a string its JSON. */
    picker?: string | null;
    codexTopLevel?: Array<[string, string]>;
    claudeDesktop?: Desktop3pPrevious;
    omp?: OmpSnapshot;
  };
  /** The env values the bridge last wrote into the CLI configs, so later writes replace only its own. */
  wrote?: {
    claude?: Record<string, string>;
    /** The model values → row JSON the bridge last wrote into Claude Code's model picker. */
    picker?: Record<string, string>;
  };
}

// ---------------------------------------------------------------------------
// Paths and state
// ---------------------------------------------------------------------------

export function gatewayStatePath(root = stateRoot()): string {
  return join(root, "gateway.json");
}
export function gatewayLogPath(root = stateRoot()): string {
  return join(root, "gateway.log");
}
export function claudeSettingsPath(): string {
  return join(homeDir(), ".claude", "settings.json");
}
/**
 * The home the CLI configs live under. KIMCHI_BRIDGE_CONFIG_HOME isolates test
 * runs: Bun's os.homedir() does not react to a mid-process $HOME swap, so HOME
 * alone cannot keep in-process tests away from real user configs.
 */
function homeDir(): string {
  return process.env.KIMCHI_BRIDGE_CONFIG_HOME ?? homedir();
}

export function loadGatewayState(path = gatewayStatePath()): GatewayState {
  try {
    const bytes = readFileSync(path);
    if (bytes.length > MAX_GATEWAY_STATE_BYTES) throw new Error("gateway state too large");
    const value = JSON.parse(bytes.toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("invalid gateway state");
    return value as GatewayState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error("gateway state is unreadable");
  }
}

export function saveGatewayState(state: GatewayState, path = gatewayStatePath()): void {
  writeFileAtomic(path, JSON.stringify(state, null, 2) + "\n", 0o600);
}

export function gatewayPort(state: GatewayState = loadGatewayState()): number {
  const env = Number.parseInt(process.env.KIMCHI_GATEWAY_PORT ?? "", 10);
  if (Number.isFinite(env) && env > 0 && env < 65536) return env;
  if (typeof state.port === "number" && state.port > 0 && state.port < 65536) return state.port;
  return DEFAULT_PORT;
}

// ---------------------------------------------------------------------------
// Claude Code settings (~/.claude/settings.json env block)
// ---------------------------------------------------------------------------

const CLAUDE_ENV_KEYS = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS",
  "CLAUDE_CODE_AUTO_MODE_SERVER",
  "CLAUDE_CODE_AUTO_MODE_MODEL",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
] as const;

function readJsonFile(path: string): Record<string, unknown> {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("not an object");
    return value as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`${path} could not be parsed; fix or remove it first`);
  }
}

function writeJsonFile(path: string, value: Record<string, unknown>): void {
  writeFileAtomic(path, JSON.stringify(value, null, 2) + "\n", 0o644);
}

/**
 * Applies the bridge's model choice to Claude Code's env. A key the choice sets is (re)written
 * when it is absent or still holds the bridge's own recorded value, a key the bridge wrote that
 * the choice no longer sets is removed, and every other value stays, because the person set it.
 * Returns the keys the bridge now owns.
 */
const CLAUDE_MODEL_KEYS = [
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "CLAUDE_CODE_AUTO_MODE_MODEL",
];
function applyClaudeModelEnv(
  env: Record<string, unknown>,
  modelEnv: Record<string, string>,
  wrote?: Record<string, string>,
  snapshot?: Record<string, string | null>,
): Record<string, string> {
  // rc.20 and rc.21 wrote the model keys without recording it: until a record exists, a key the enable
  // snapshot says was absent is the bridge's.
  if (!wrote && snapshot) {
    wrote = {};
    for (const key of CLAUDE_MODEL_KEYS) {
      const current = env[key];
      if (snapshot[key] === null && typeof current === "string") wrote[key] = current;
    }
  }
  const written: Record<string, string> = {};
  for (const [key, value] of Object.entries(modelEnv)) {
    const current = env[key];
    if (typeof current === "string" && current !== wrote?.[key]) continue;
    env[key] = value;
    written[key] = value;
  }
  for (const [key, value] of Object.entries(wrote ?? {})) {
    const current = env[key];
    if (modelEnv[key] !== undefined || current !== value) continue;
    delete env[key];
  }
  return written;
}

function writeClaudeConfig(
  anthropicBaseUrl: string,
  authToken: string,
  modelEnv: Record<string, string> = {},
  models?: readonly GatewayModel[],
  wrote?: Record<string, string>,
  snapshot?: Record<string, string | null>,
  pickerWrote?: Record<string, string>,
): {
  previous: Record<string, string | null>;
  wrote: Record<string, string>;
  pickerPrevious?: string | null;
  pickerWrote?: Record<string, string>;
} {
  const path = claudeSettingsPath();
  const settings = readJsonFile(path);
  const env =
    settings.env && typeof settings.env === "object" && !Array.isArray(settings.env)
      ? (settings.env as Record<string, unknown>)
      : {};
  const previous: Record<string, string | null> = {};
  for (const key of CLAUDE_ENV_KEYS)
    previous[key] = typeof env[key] === "string" ? (env[key] as string) : null;
  // Empty ANTHROPIC_API_KEY keeps Claude Code on ANTHROPIC_AUTH_TOKEN.
  // No CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: the telemetry collector that
  // feeds PR-cost usage attribution is beta-gated, and the desktop app's 3P
  // Code sessions load these settings too.
  // Auto mode asks Anthropic's server to run its classifier checks inside the model requests, which no model behind
  // the Kimchi gateway does; Claude Code then holds the first checked action behind a notice. Off, it makes its own
  // classifier requests, as it always has.
  const pairs: Record<string, string> = {
    ANTHROPIC_BASE_URL: anthropicBaseUrl,
    ANTHROPIC_API_KEY: "",
    ANTHROPIC_AUTH_TOKEN: authToken,
    CLAUDE_CODE_AUTO_MODE_SERVER: "0",
  };
  for (const [key, value] of Object.entries(pairs)) env[key] = value;
  const written = applyClaudeModelEnv(env, modelEnv, wrote, snapshot);
  // A stale kill-switch from an older bridge would keep the beta-gated
  // telemetry collector off; remove what we no longer set.
  delete env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS;
  settings.env = env;
  let pickerPrevious: string | null | undefined;
  let pickerOwned: Record<string, string> | undefined;
  if (models) {
    pickerPrevious =
      settings[CLAUDE_PICKER_KEY] === undefined
        ? null
        : JSON.stringify(settings[CLAUDE_PICKER_KEY]);
    pickerOwned = applyClaudeModelPicker(settings, claudePickerRows(models), pickerWrote);
  }
  writeJsonFile(path, settings);
  return { previous, wrote: written, pickerPrevious, pickerWrote: pickerOwned };
}

/** Gives Claude Code's auto-mode setting to a gateway enabled before it existed; disable removes it again. */
export function ensureClaudeAutoMode(): void {
  const state = loadGatewayState();
  if (state.enabled !== true || state.mode !== "proxy" || state.cliSetup === "none") return;
  const path = claudeSettingsPath();
  const settings = readJsonFile(path);
  const env =
    settings.env && typeof settings.env === "object" && !Array.isArray(settings.env)
      ? (settings.env as Record<string, unknown>)
      : {};
  if (typeof env.CLAUDE_CODE_AUTO_MODE_SERVER === "string") return;
  env.CLAUDE_CODE_AUTO_MODE_SERVER = "0";
  settings.env = env;
  writeJsonFile(path, settings);
  state.previous = {
    ...state.previous,
    claude: { CLAUDE_CODE_AUTO_MODE_SERVER: null, ...state.previous?.claude },
  };
  saveGatewayState(state);
}

function restoreClaudeConfig(previous?: Record<string, string | null>): void {
  if (!previous) return;
  const path = claudeSettingsPath();
  const settings = readJsonFile(path);
  const env =
    settings.env && typeof settings.env === "object" && !Array.isArray(settings.env)
      ? (settings.env as Record<string, unknown>)
      : {};
  for (const [key, value] of Object.entries(previous)) {
    if (value === null) delete env[key];
    else env[key] = value;
  }
  settings.env = env;
  writeJsonFile(path, settings);
}

// Claude Code's curated model picker: rows in settings.modelPicker.options join the built-in
// lineup's model list, so /model can offer every model the organization's gateway has, not only
// its Anthropic defaults. The bridge owns only the rows it wrote: ones the person added, and
// rows for a model value the person set by hand first, stay.
const CLAUDE_PICKER_KEY = "modelPicker";
/** Desktop's explicit model list shares this cap. */
const PICKER_LINEUP_LIMIT = 200;

interface ClaudePickerRow {
  model: string;
  label?: string;
  description?: string;
}

function claudePickerRows(models: readonly GatewayModel[]): ClaudePickerRow[] {
  const rows: ClaudePickerRow[] = [];
  const seen = new Set<string>();
  for (const model of models) {
    if (rows.length === PICKER_LINEUP_LIMIT) break;
    if (!model.slug || seen.has(model.slug)) continue;
    seen.add(model.slug);
    const context = Math.ceil(model.limits.context_window / 1000);
    rows.push({
      model: model.slug,
      ...(model.display_name ? { label: model.display_name } : {}),
      description: context
        ? `${String(context)}k context window · Kimchi gateway`
        : "Kimchi gateway",
    });
  }
  return rows;
}

/** A settings value that arrived earlier than anyone's edits could leave it in. */
function isPickerBlock(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A picker row the settings block carries, dropped when it cannot name a model. */
function pickerRowOf(value: unknown): ClaudePickerRow | null {
  if (!isPickerBlock(value)) return null;
  const model = value.model;
  if (typeof model !== "string" || !model.length) return null;
  const row: ClaudePickerRow = { model };
  if (typeof value.label === "string") row.label = value.label;
  if (typeof value.description === "string") row.description = value.description;
  return row;
}

/**
 * Writes the gateway's catalog into Claude Code's model picker, mirroring the env rules: a row
 * whose model the person set is never replaced, ours refresh in place, one we wrote for a model
 * the catalog dropped leaves unless the person edited it after we wrote, and the whole block
 * leaves with the last of ours. Returns the model values → row fingerprints the bridge now owns.
 */
function applyClaudeModelPicker(
  settings: Record<string, unknown>,
  rows: readonly ClaudePickerRow[],
  wrote?: Record<string, string>,
): Record<string, string> {
  const block = settings[CLAUDE_PICKER_KEY];
  const existing = isPickerBlock(block) ? block : undefined;
  if (block !== undefined && existing === undefined) return {}; // the person's value is no block: leave it
  // A lineup the person replaced with their own choices predates ours: ours never wrote there.
  if (existing?.replaceBuiltInOptions === true && !Object.keys(wrote ?? {}).length) return {};
  const current: ClaudePickerRow[] = [];
  for (const value of Array.isArray(existing?.options) ? (existing.options as unknown[]) : []) {
    const row = pickerRowOf(value);
    if (row) current.push(row);
  }
  const byModel = new Map(current.map((row) => [row.model, row]));
  const ownedNext: Record<string, string> = {};
  const ownedPrevious = new Set(Object.keys(wrote ?? {}));
  const dropped = new Set<string>();
  for (const row of rows) {
    const theirs = byModel.get(row.model);
    if (theirs && !ownedPrevious.has(row.model)) continue; // the person set this model: theirs stays
    ownedNext[row.model] = rowFingerprint(row);
    if (theirs) dropped.add(row.model);
  }
  for (const [model, rowJson] of Object.entries(wrote ?? {})) {
    if (ownedNext[model]) continue; // still in the catalog, refreshed above
    const current = byModel.get(model);
    if (!current) continue;
    if (!matchesFingerprint(current, rowJson)) continue; // the person edited our row: keep theirs
    dropped.add(model);
  }
  const kept = current.filter((row) => !dropped.has(row.model));
  const ours = rows.filter((row) => ownedNext[row.model]);
  const options = [...kept, ...ours];
  if (!options.length) {
    delete settings[CLAUDE_PICKER_KEY];
    return ownedNext;
  }
  settings[CLAUDE_PICKER_KEY] = {
    ...(existing ?? {}),
    options,
    replaceBuiltInOptions: existing?.replaceBuiltInOptions === true,
  };
  return ownedNext;
}

function rowFingerprint(row: ClaudePickerRow): string {
  return createHash("sha256").update(JSON.stringify(row)).digest("hex").slice(0, 16);
}

/** Older bridges stored the whole row; both forms mean the same thing to the picker's ownership check. */
function matchesFingerprint(row: ClaudePickerRow, stored: string): boolean {
  return stored === rowFingerprint(row) || stored === JSON.stringify(row);
}

function restoreClaudePicker(previous?: string | null): void {
  if (previous === undefined) return;
  const path = claudeSettingsPath();
  const settings = readJsonFile(path);
  if (previous === null) delete settings[CLAUDE_PICKER_KEY];
  else settings[CLAUDE_PICKER_KEY] = JSON.parse(previous);
  writeJsonFile(path, settings);
}

/**
 * Brings Claude Code's model env up to date when the daemon starts, for gateways an older bridge
 * enabled or has left stale: an organization without Claude routes gets the models it has, and a
 * choice an earlier list wrote is replaced or removed as the list changes. Only the bridge's own
 * wiring is touched, as the desktop rewrite: settings without it, and values the person set, stay.
 */
async function refreshClaudeModelEnv(
  llmBase: string,
  headers: Record<string, string>,
): Promise<void> {
  const models = await fetchModels(llmBase, headers);
  const state = loadGatewayState();
  const path = claudeSettingsPath();
  const settings = readJsonFile(path);
  const env =
    settings.env && typeof settings.env === "object" && !Array.isArray(settings.env)
      ? (settings.env as Record<string, unknown>)
      : {};
  if (env.ANTHROPIC_AUTH_TOKEN !== PROXY_PLACEHOLDER) return;
  const before = JSON.stringify(settings);
  const unpicked =
    CLAUDE_PICKER_KEY in settings ? JSON.stringify(settings[CLAUDE_PICKER_KEY]) : null;
  const known = state.previous?.claude ?? {};
  const wrote = applyClaudeModelEnv(env, claudeModelEnv(models), state.wrote?.claude, known);
  const pickerOwned = applyClaudeModelPicker(
    settings,
    claudePickerRows(models),
    state.wrote?.picker,
  );
  settings.env = env;
  if (JSON.stringify(settings) !== before) writeJsonFile(path, settings);
  // Saved over the state as it is now, so a disable since the daemon started is not undone.
  const current = loadGatewayState();
  if (current.enabled === false) return;
  // A key an older bridge's enable didn't snapshot goes back to absent on disable, as ensureClaudeAutoMode's does.
  const snapshot = current.previous?.claude ?? {};
  const added = Object.keys(wrote).filter((key) => !(key in snapshot));
  const pickerUnset = current.previous?.picker === undefined;
  if (
    added.length ||
    pickerUnset ||
    JSON.stringify(wrote) !== JSON.stringify(current.wrote?.claude ?? {}) ||
    JSON.stringify(pickerOwned) !== JSON.stringify(current.wrote?.picker ?? {})
  )
    saveGatewayState({
      ...current,
      wrote: { ...current.wrote, claude: wrote, picker: pickerOwned },
      ...(added.length || pickerUnset
        ? {
            previous: {
              ...current.previous,
              claude: { ...snapshot, ...Object.fromEntries(added.map((key) => [key, null])) },
              // The block an older bridge never wrote a picker over: absent (null) or the
              // person's own, which disable puts back.
              picker: unpicked,
            },
          }
        : {}),
    });
}

function hiddenModelSlugs(
  models: readonly (Pick<GatewayModel, "slug"> &
    Partial<Pick<GatewayModel, "deprecated_at" | "serving_action">>)[],
): Set<string> {
  return new Set(
    models
      .filter(
        ({ deprecated_at, serving_action }) => deprecated_at || serving_action === "translate",
      )
      .map(({ slug }) => slug),
  );
}

export interface GatewayModel {
  slug: string;
  display_name: string;
  deprecated_at?: string;
  serving_action?: string;
  provider?: string;
  provider_name?: string;
  reasoning?: boolean;
  input_modalities?: string[];
  is_serverless?: boolean;
  limits: { context_window: number; max_output_tokens: number };
}

/** Kimchi's "main" role resolution (src/integrations/models.ts), ported. */
export function resolveMainModel(models: readonly GatewayModel[]): GatewayModel {
  const serverless = models.filter((m) => m.is_serverless);
  const preferred = serverless.find((m) => m.slug === "minimax-m3");
  if (preferred) return preferred;
  const vision = serverless.find((m) => (m.input_modalities ?? []).includes("image"));
  return vision ?? serverless[0] ?? models[0];
}

// The small models known to answer Claude Code's auto-mode check directly, in order; Kimchi's own checks use the first.
// Each replies well within the 64 tokens the check allows. The model list can't tell which models do: some that can
// switch thinking off still think first and spend the budget, and the ones marked as not reasoning are embedding and
// test models that answer no chat request. So the models are named.
const CLAUDE_SMALL_MODELS = ["deepseek-v4-flash-0731", "deepseek-v4.1-flash-1017"];

/**
 * Claude Code asks for Claude models by default, and an organization without Claude routes answers those with 400: the
 * first prompt fails, and so does every auto-mode check. Such an organization gets the models it has: the main one for
 * prompts, and for the background checks the first known small model it lists, else none.
 */
function claudeModelEnv(models: readonly GatewayModel[]): Record<string, string> {
  if (!models.length || models.some((model) => isClaudeModel(model.slug))) return {};
  const env: Record<string, string> = { ANTHROPIC_MODEL: resolveMainModel(models).slug };
  const small = CLAUDE_SMALL_MODELS.find((slug) => models.some((model) => model.slug === slug));
  if (small) {
    env.ANTHROPIC_DEFAULT_HAIKU_MODEL = small;
    env.CLAUDE_CODE_AUTO_MODE_MODEL = small;
  }
  return env;
}

export async function fetchModels(
  llmBaseUrl: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<GatewayModel[]> {
  let response: Response;
  try {
    response = await fetch(`${baseUrl(llmBaseUrl)}/v1/models/metadata?include_in_cli=true`, {
      headers: { accept: "application/json", ...headers },
      redirect: "error",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
        : AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new Error(`fetching the gateway model list failed: ${(error as Error).message}`);
  }
  if (!response.ok)
    throw new Error(`fetching the gateway model list failed (HTTP ${response.status})`);
  const body = (await response.json().catch(() => null)) as {
    models?: GatewayModel[];
  } | null;
  if (!body || !Array.isArray(body.models) || !body.models.length)
    throw new Error("the gateway model list is empty or malformed");
  return body.models.filter(
    (m) => typeof m?.slug === "string" && typeof m?.limits?.context_window === "number",
  );
}

// ---------------------------------------------------------------------------
// Claude Desktop (the app) — third-party inference mode
//
// The desktop app ignores ~/.claude/settings.json's env block: it spawns its
// bundled Claude Code with its own pinned ANTHROPIC_BASE_URL. The supported
// way to route it through the gateway is Claude Desktop's third-party (3P)
// mode: a "deploymentMode": "3p" key in the main profile's
// claude_desktop_config.json switches the app at launch, and the gateway
// credentials live in a separate Claude-3p profile's configLibrary that the
// in-app configuration window normally writes. The mode key cannot be set by
// the configLibrary itself, so both are written here.
// ---------------------------------------------------------------------------

/** The main profile's userData dir (the 1P app's), or null when Claude Desktop is not installed. */
export function claudeDesktopAppData(): string | null {
  const home = homeDir();
  const candidates =
    process.platform === "darwin"
      ? [join(home, "Library", "Application Support", "Claude")]
      : process.platform === "win32"
        ? [join(process.env.APPDATA ?? join(home, "AppData", "Roaming"), "Claude")]
        : [join(process.env.XDG_CONFIG_HOME ?? join(home, ".config"), "Claude")];
  for (const dir of candidates)
    try {
      readFileSync(join(dir, "config.json"));
      return dir;
    } catch {
      /* try the next candidate */
    }
  return null;
}

/**
 * The 3P profile's userData dir. Unlike the main dir it may not exist yet; the
 * app creates it on first launch into 3P mode. Windows keeps it under
 * %LOCALAPPDATA% while the main profile is %APPDATA%.
 */
export function claudeDesktop3pData(): string {
  const home = homeDir();
  if (process.platform === "win32")
    return join(process.env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "Claude-3p");
  const base =
    process.platform === "darwin"
      ? join(home, "Library", "Application Support")
      : (process.env.XDG_CONFIG_HOME ?? join(home, ".config"));
  return join(base, "Claude-3p");
}

const DESKTOP_CONFIG_FILE = "claude_desktop_config.json";

/**
 * Claude Desktop runs only Anthropic models: for a gateway it drops every other model name with a warning, and any
 * warning shows its "Configuration may need attention" banner. Kimchi names its Claude routes claude-* or anthropic/*.
 */
export function isClaudeModel(name: string): boolean {
  const slug = name.toLowerCase();
  return slug.startsWith("claude-") || slug.startsWith("anthropic/");
}
const DESKTOP_ALIAS_PREFIX = "claude-kimchi-";
const DESKTOP_ALIAS_DIGEST_LENGTH = 20;

function isDesktopAlias(id: string): boolean {
  if (!id.startsWith(DESKTOP_ALIAS_PREFIX)) return false;
  const digest = id.slice(DESKTOP_ALIAS_PREFIX.length);
  return (
    digest.length === DESKTOP_ALIAS_DIGEST_LENGTH &&
    [...digest].every((character) => "0123456789abcdef".includes(character))
  );
}

function desktopUsageAliases(slugs: Iterable<string>): Map<string, string> {
  const canonical = new Set(slugs);
  const aliases = new Map<string, string>();
  for (const slug of canonical) {
    if (!slug || isClaudeModel(slug)) continue;
    const digest = createHash("sha256").update(slug).digest("hex");
    const alias = `${DESKTOP_ALIAS_PREFIX}${digest.slice(0, DESKTOP_ALIAS_DIGEST_LENGTH)}`;
    if (!canonical.has(alias) && !aliases.has(alias)) aliases.set(alias, slug);
  }
  return aliases;
}

const DESKTOP_MODE_KEY = "deploymentMode";
const DESKTOP_LIBRARY_ENTRY = "Kimchi Gateway";

/** The configLibrary ids are lowercase UUIDs; the app rejects any other shape. */
function isConfigId(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 36) return false;
  for (const c of value)
    if (c !== "-" && !(c >= "0" && c <= "9") && !(c >= "a" && c <= "f")) return false;
  return true;
}

export interface Desktop3pPrevious {
  /** The deploymentMode value before enable, null when the key was absent. */
  mode: string | null;
  /** The applied config id before enable, null when none was applied. */
  appliedId: string | null;
  /** Whether our configLibrary entry was newly created (disable removes it). */
  createdEntry: boolean;
  /** The library file's id, so port rewrites and disable can find it. */
  entryId: string;
  /** A pre-existing entry's file content before enable overwrote it. */
  entryContent?: string;
}

function readDesktopConfig(dir: string): Record<string, unknown> {
  try {
    const value = JSON.parse(readFileSync(join(dir, DESKTOP_CONFIG_FILE), "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`${DESKTOP_CONFIG_FILE} could not be parsed; fix or remove it first`);
  }
}

/**
 * Switches Claude Desktop into third-party inference mode through the local
 * gateway proxy: persists the mode choice in the main profile and writes the
 * gateway credentials into the 3P profile's configLibrary. The proxy does not
 * serve Anthropic's model-list endpoint, so the fetched models are written as
 * the app's explicit model list, which also skips discovery. Returns what
 * `disable` restores, or null when the desktop app is not installed.
 */
export function writeClaudeDesktopConfig(
  anthropicBaseUrl: string,
  models: readonly (Pick<GatewayModel, "slug"> &
    Partial<Pick<GatewayModel, "display_name" | "deprecated_at" | "serving_action">>)[],
  profile = { name: DESKTOP_LIBRARY_ENTRY, apiKey: PROXY_PLACEHOLDER },
  capture?: (path: string) => void,
  includeKimchiModels = false,
): Desktop3pPrevious | null {
  const appData = claudeDesktopAppData();
  if (!appData) return null;
  const claude = models.filter(({ slug }) => isClaudeModel(slug));
  let inferenceModels: { name: string; labelOverride?: string }[] = claude.map(({ slug }) => ({
    name: slug,
  }));
  if (includeKimchiModels) {
    const catalog = new Map(models.map(({ slug, display_name }) => [slug, display_name]));
    const hidden = hiddenModelSlugs(models);
    inferenceModels = [...catalog.keys()]
      .filter((slug) => isClaudeModel(slug) && !hidden.has(slug))
      .map((name) => ({ name }));
    for (const [name, slug] of desktopUsageAliases(catalog.keys())) {
      if (!hidden.has(slug))
        inferenceModels.push({ name, labelOverride: catalog.get(slug) || slug });
    }
  }
  if (!inferenceModels.length) return null;

  const config = readDesktopConfig(appData);
  const previous: Desktop3pPrevious = {
    mode:
      typeof config[DESKTOP_MODE_KEY] === "string" ? (config[DESKTOP_MODE_KEY] as string) : null,
    appliedId: null,
    createdEntry: false,
    entryId: "",
  };
  capture?.(join(appData, DESKTOP_CONFIG_FILE));
  config[DESKTOP_MODE_KEY] = "3p";
  writeFileAtomic(
    join(appData, DESKTOP_CONFIG_FILE),
    JSON.stringify(config, null, 2) + "\n",
    0o644,
  );

  const library = join(claudeDesktop3pData(), "configLibrary");
  mkdirSync(library, { recursive: true, mode: 0o700 });
  let meta: {
    appliedId?: string;
    entries?: Array<{ id: string; name: string }>;
  } = {};
  try {
    meta = JSON.parse(readFileSync(join(library, "_meta.json"), "utf8"));
  } catch {
    /* a missing or unreadable meta starts a fresh library */
  }
  const entries = Array.isArray(meta.entries) ? meta.entries : [];
  const existing = entries.find((entry) => entry && entry.name === profile.name);
  if (isConfigId(existing?.id)) {
    previous.entryId = existing.id;
    try {
      previous.entryContent = readFileSync(join(library, `${existing.id}.json`), "utf8");
    } catch {
      /* a missing entry file is one we are about to create */
    }
  } else {
    previous.entryId = randomUUID();
    previous.createdEntry = true;
    entries.push({ id: previous.entryId, name: profile.name });
  }
  previous.appliedId = isConfigId(meta.appliedId) ? meta.appliedId : null;
  meta.appliedId = previous.entryId;
  meta.entries = entries;
  capture?.(join(library, "_meta.json"));
  capture?.(join(library, `${previous.entryId}.json`));
  writeFileAtomic(join(library, "_meta.json"), JSON.stringify(meta, null, 2) + "\n", 0o600);
  writeFileAtomic(
    join(library, `${previous.entryId}.json`),
    JSON.stringify(
      {
        inferenceProvider: "gateway",
        inferenceGatewayBaseUrl: anthropicBaseUrl,
        inferenceGatewayApiKey: profile.apiKey,
        inferenceGatewayAuthScheme: "bearer",
        inferenceCredentialKind: "static",
        // The app's connection test needs a model without discovery, which the
        // proxy does not serve; the fetched list is what Codex catalogs too.
        inferenceModels: inferenceModels.slice(0, PICKER_LINEUP_LIMIT),
      },
      null,
      2,
    ) + "\n",
    0o600,
  );
  return previous;
}

/**
 * Points desktop sessions at the live proxy after a port move, and drops the model names an older bridge wrote that
 * the app rejects.
 */
export function rewriteClaudeDesktopConfig(anthropicBaseUrl: string): void {
  const appData = claudeDesktopAppData();
  if (!appData) return;
  const library = join(claudeDesktop3pData(), "configLibrary");
  let meta: {
    appliedId?: string;
    entries?: Array<{ id: string; name: string }>;
  };
  try {
    meta = JSON.parse(readFileSync(join(library, "_meta.json"), "utf8"));
  } catch {
    return; /* the desktop app was never configured */
  }
  const ours = (meta.entries ?? []).find(
    (entry) => entry && entry.name === DESKTOP_LIBRARY_ENTRY && isConfigId(entry.id),
  );
  if (!ours || meta.appliedId !== ours.id) return;
  const path = join(library, `${ours.id}.json`);
  let config: Record<string, unknown>;
  try {
    config = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return;
  }
  const before = JSON.stringify(config, null, 2) + "\n";
  config.inferenceGatewayBaseUrl = anthropicBaseUrl;
  if (Array.isArray(config.inferenceModels))
    config.inferenceModels = config.inferenceModels.filter(
      (model) => typeof model?.name === "string" && isClaudeModel(model.name),
    );
  const after = JSON.stringify(config, null, 2) + "\n";
  if (after !== before) writeFileAtomic(path, after, 0o600);
}

/**
 * Whether a configLibrary entry's content is the bridge's own wiring: every
 * bridge version keyed its entry with the proxy placeholder. No content means
 * the entry's file was missing at enable, so nothing of the person's is left.
 */
function bridgeWiring(content: string | undefined): boolean {
  if (content === undefined) return true;
  try {
    return JSON.parse(content)?.inferenceGatewayApiKey === PROXY_PLACEHOLDER;
  } catch {
    return false;
  }
}

/** Restores the desktop app to the mode and library it had before enable. */
export function restoreClaudeDesktopConfig(saved?: Desktop3pPrevious): void {
  const appData = claudeDesktopAppData();
  if (!appData || !saved) return;
  // An older bridge's second enable saved its own wiring as the person's
  // setup: the bridge's entry, with the bridge's content, as the applied one.
  // Nothing of the person's setup is left in such a snapshot, so disable
  // restores the app default, as for an entry the bridge created. A "Kimchi
  // Gateway" entry of the person's own has other content and comes back.
  const previous: Desktop3pPrevious =
    saved.appliedId === saved.entryId && bridgeWiring(saved.entryContent)
      ? { mode: null, appliedId: null, createdEntry: true, entryId: saved.entryId }
      : saved;
  try {
    const config = readDesktopConfig(appData);
    if (config[DESKTOP_MODE_KEY] === "3p") {
      if (previous.mode === null) delete config[DESKTOP_MODE_KEY];
      else config[DESKTOP_MODE_KEY] = previous.mode;
      writeFileAtomic(
        join(appData, DESKTOP_CONFIG_FILE),
        JSON.stringify(config, null, 2) + "\n",
        0o644,
      );
    }
  } catch {
    /* the app data changed shape; leave the mode key alone */
  }
  try {
    const library = join(claudeDesktop3pData(), "configLibrary");
    if (previous.createdEntry) {
      rmSync(join(library, `${previous.entryId}.json`), { force: true });
      let meta: {
        appliedId?: string;
        entries?: Array<{ id: string; name: string }>;
      } = {};
      try {
        meta = JSON.parse(readFileSync(join(library, "_meta.json"), "utf8"));
      } catch {
        return;
      }
      meta.entries = (meta.entries ?? []).filter((entry) => entry && entry.id !== previous.entryId);
      if (previous.appliedId && meta.entries.some((entry) => entry.id === previous.appliedId))
        meta.appliedId = previous.appliedId;
      else if (meta.appliedId === previous.entryId) delete meta.appliedId;
      writeFileAtomic(join(library, "_meta.json"), JSON.stringify(meta, null, 2) + "\n", 0o600);
    } else if (previous.entryContent !== undefined) {
      // A pre-existing entry we overwrote gets its original content and the
      // library's applied pointer back.
      writeFileAtomic(join(library, `${previous.entryId}.json`), previous.entryContent, 0o600);
      try {
        const meta: {
          appliedId?: string;
          entries?: Array<{ id: string; name: string }>;
        } = JSON.parse(readFileSync(join(library, "_meta.json"), "utf8"));
        if (meta.appliedId === previous.entryId) {
          if (previous.appliedId) meta.appliedId = previous.appliedId;
          else delete meta.appliedId;
          writeFileAtomic(join(library, "_meta.json"), JSON.stringify(meta, null, 2) + "\n", 0o600);
        }
      } catch {
        /* a library we cannot rewrite back is left as the app's */
      }
    }
  } catch {
    /* the 3P profile is the app's to keep once it has run; ignore failures */
  }
}

/**
 * Whether Claude Desktop is in third-party mode with the bridge's own
 * configLibrary entry applied. Enable reads this before it rewrites the
 * desktop config: afterwards the entry is always the bridge's, so a true
 * result here means a previous enable, not the person, put the app in this
 * state.
 */
function desktopShowsOwnEntry(): boolean {
  const appData = claudeDesktopAppData();
  if (!appData) return false;
  let mode: unknown;
  try {
    mode = readDesktopConfig(appData)[DESKTOP_MODE_KEY];
  } catch {
    return false;
  }
  if (mode !== "3p") return false;
  let meta: {
    appliedId?: string;
    entries?: Array<{ id: string; name: string }>;
  };
  try {
    const library = join(claudeDesktop3pData(), "configLibrary", "_meta.json");
    meta = JSON.parse(readFileSync(library, "utf8"));
  } catch {
    return false; /* the desktop app was never configured through the library */
  }
  const ours = (meta.entries ?? []).find((entry) => entry?.name === DESKTOP_LIBRARY_ENTRY);
  return isConfigId(meta.appliedId) && meta.appliedId === ours?.id;
}

// ---------------------------------------------------------------------------
// OS-level persistence (best effort)
// ---------------------------------------------------------------------------

const SERVICE_LABEL = "dev.kimchi.bridge.gateway";

function serviceEnvOff(): boolean {
  const value = (process.env.KIMCHI_BRIDGE_SERVICE ?? "").trim().toLowerCase();
  return value === "0" || value === "false" || value === "no" || value === "off";
}

function launchAgentPath(home = homeDir()): string {
  return join(home, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`);
}
function systemdUnitPath(home = homeDir()): string {
  return join(home, ".config", "systemd", "user", "kimchi-bridge-gateway.service");
}
function serviceReloadPendingPath(): string {
  return join(dirname(gatewayStatePath()), "gateway-service.reload-pending");
}

/** The service's command: the prefix's stable links for an installed release, so an update needs no rewrite. */
export function serviceEntry(): CliEntry {
  const prefix = installPrefix();
  const entry = process.argv[1];
  const runtime = join(prefix, "runtime");
  const current = join(prefix, "current.mjs");
  const releases = join(prefix, "releases");
  // The runtime reports its entry with links resolved, so a prefix reached through a link is compared resolved too.
  let resolved = releases;
  try {
    resolved = realpathSync(releases);
  } catch {
    /* no releases folder */
  }
  if (
    entry &&
    (within(releases, entry) || within(resolved, entry)) &&
    existsSync(runtime) &&
    existsSync(current)
  )
    return cliEntry({ entry: current, execPath: runtime });
  return cliEntry();
}

function xmlEscape(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
function systemdQuote(value: string): string {
  const escaped = value
    .replaceAll("\\", "\\\\")
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")
    .replaceAll("\t", "\\t")
    .replaceAll('"', '\\"')
    .replaceAll("%", "%%")
    // In a replacement string "$$" stands for one "$", so doubling takes four.
    .replaceAll("$", "$$$$");
  return `"${escaped}"`;
}

/** Renders the managed service definition without reading or writing the machine. */
export function serviceDefinition(input: {
  platform: "darwin" | "linux";
  argv: string[];
  home: string;
  logPath: string;
}): { path: string; content: string } {
  if (input.platform === "darwin") {
    return {
      path: launchAgentPath(input.home),
      content: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xmlEscape(SERVICE_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
${input.argv.map((part) => `    <string>${xmlEscape(part)}</string>`).join("\n")}
  </array>
  <key>WorkingDirectory</key><string>${xmlEscape(input.home)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xmlEscape(input.logPath)}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(input.logPath)}</string>
</dict>
</plist>
`,
    };
  }
  return {
    path: systemdUnitPath(input.home),
    content: `[Unit]
Description=Kimchi bridge LLM gateway proxy

[Service]
ExecStart=${input.argv.map((part) => systemdQuote(part)).join(" ")}
Restart=always
RestartSec=10
Environment="KIMCHI_BRIDGE_RUN_AS_SERVICE=1"

[Install]
WantedBy=default.target
`,
  };
}

interface ServiceProcessResult {
  status?: number | null;
  error?: Error;
}

type ServiceProcess = (command: string, args: string[]) => ServiceProcessResult;

export interface InstallServiceOptions {
  platform?: NodeJS.Platform;
  run?: ServiceProcess;
  sleep?: (ms: number) => void;
}

function serviceLoaded(platform: "darwin" | "linux", run: ServiceProcess): boolean {
  if (platform === "darwin") {
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    return run("launchctl", ["print", `gui/${uid}/${SERVICE_LABEL}`]).status === 0;
  }
  return (
    run("systemctl", ["--user", "is-enabled", "--quiet", "kimchi-bridge-gateway"]).status === 0 &&
    run("systemctl", ["--user", "is-active", "--quiet", "kimchi-bridge-gateway"]).status === 0
  );
}

export function installService(
  entry: CliEntry,
  options: InstallServiceOptions = {},
): "launchd" | "systemd" | null {
  if (serviceEnvOff()) return null;
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "linux") return null;
  const run: ServiceProcess = (command, args) =>
    options.run ? options.run(command, args) : spawnSync(command, args, { stdio: "ignore" });
  const sleep = options.sleep ?? Bun.sleepSync;
  const service = platform === "darwin" ? "launchd" : "systemd";
  const definition = serviceDefinition({
    platform,
    argv: [...entry.argv, "gateway", "run"],
    home: homeDir(),
    logPath: gatewayLogPath(),
  });
  const marker = serviceReloadPendingPath();
  let current: string | undefined;
  try {
    current = readFileSync(definition.path, "utf8");
  } catch {
    /* a missing or unreadable definition is replaced below */
  }
  let pending = false;
  try {
    if (current === definition.content && serviceLoaded(platform, run) && !existsSync(marker))
      return service;
    pending = existsSync(marker);
  } catch {
    return null;
  }
  try {
    if (current !== definition.content || pending) {
      // The marker makes the next activation retry until this reload completes.
      mkdirSync(dirname(marker), { recursive: true });
      writeFileSync(marker, "");
    }
    if (current !== definition.content) writeFileAtomic(definition.path, definition.content, 0o644);
  } catch {
    return null;
  }
  if (platform === "darwin") {
    try {
      const uid = typeof process.getuid === "function" ? process.getuid() : 0;
      // kickstart -k restarts a loaded job with the definition launchd already holds and does not
      // read a changed file; bootout returns before the old job is gone, so wait for print to fail.
      run("launchctl", ["bootout", `gui/${uid}/${SERVICE_LABEL}`]);
      let unloaded = false;
      for (let attempt = 0; attempt < 50; attempt++) {
        const result = run("launchctl", ["print", `gui/${uid}/${SERVICE_LABEL}`]);
        if (result.status !== 0) {
          unloaded = true;
          break;
        }
        if (attempt < 49) sleep(100);
      }
      if (!unloaded) return null;
      for (let attempt = 0; attempt < 3; attempt++) {
        const result = run("launchctl", ["bootstrap", `gui/${uid}`, definition.path]);
        if (result.status === 0) {
          rmSync(marker, { force: true });
          return service;
        }
        if (attempt < 2) sleep(400);
      }
      return null;
    } catch {
      return null;
    }
  }
  if (platform === "linux") {
    try {
      const reload = run("systemctl", ["--user", "daemon-reload"]);
      if (reload.status !== 0) return null;
      for (const verb of ["enable", "restart"])
        if (run("systemctl", ["--user", verb, "kimchi-bridge-gateway"]).status !== 0) return null;
      rmSync(marker, { force: true });
      return service;
    } catch {
      return null;
    }
  }
  return null;
}

/** Activation repairs an enabled proxy service; a reload that did not finish is retried by the next activation. */
export function repairService(): void {
  try {
    const state = loadGatewayState();
    if (state.enabled !== true || state.mode !== "proxy" || serviceEnvOff()) return;
    const installed = installService(serviceEntry());
    const current = loadGatewayState();
    if (current.enabled !== true || current.mode !== "proxy") {
      removeService();
      return;
    }
    if (!installed) throw new Error("the service definition could not be loaded");
  } catch (error) {
    log(`gateway service repair failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function removeService(): void {
  if (process.platform === "darwin") {
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    spawnSync("launchctl", ["bootout", `gui/${uid}/${SERVICE_LABEL}`], { stdio: "ignore" });
    try {
      rmSync(launchAgentPath(), { force: true });
    } catch {
      /* best effort */
    }
  } else if (process.platform === "linux") {
    spawnSync("systemctl", ["--user", "disable", "--now", "kimchi-bridge-gateway"], {
      stdio: "ignore",
    });
    try {
      rmSync(systemdUnitPath(), { force: true });
    } catch {
      /* best effort */
    }
  }
}

// ---------------------------------------------------------------------------
// Health, daemon lifecycle
// ---------------------------------------------------------------------------

export interface HealthInfo {
  ok: boolean;
  service?: string;
  pid?: number;
  port: number;
  desktopSubscription?: boolean;
  desktopSso?: boolean;
  sharedClaude?: boolean;
}

export async function health(port: number, timeoutMs = 250): Promise<HealthInfo> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}${HEALTH_PATH}`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return { ok: false, port };
    const body = (await response.json().catch(() => null)) as {
      service?: string;
      pid?: number;
      desktopSubscription?: boolean;
      desktopSso?: boolean;
      sharedClaude?: boolean;
    } | null;
    if (body?.service !== HEALTH_MARKER) return { ok: false, port };
    return {
      ok: true,
      service: body.service,
      pid: body.pid,
      port,
      ...(body.desktopSubscription ? { desktopSubscription: true } : {}),
      ...(body.desktopSso ? { desktopSso: true } : {}),
      ...(body.sharedClaude ? { sharedClaude: true } : {}),
    };
  } catch {
    return { ok: false, port };
  }
}

function log(line: string): void {
  try {
    const path = gatewayLogPath();
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    appendFileSync(path, `${new Date().toISOString()} ${line}\n`);
  } catch {
    /* the log must never break the daemon */
  }
}

export function spawnDaemon(spawn: typeof Bun.spawn = Bun.spawn): void {
  const launch = cliEntry();
  const child = spawn([...launch.argv, "gateway", "run"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    detached: true,
    env: launch.env,
  });
  child.unref();
}

/**
 * The hook path: spawn detached when enabled and return immediately — bounded
 * well under a hook timeout, never blocking the session. Best effort only; a
 * duplicate exits on its own when the port already carries our daemon, and
 * the next tick (or the waiting ensure) completes the bring-up.
 */
export function ensureQuick(): "spawned" | "off" {
  const state = loadGatewayState();
  if (state.enabled !== true || state.mode === "direct") return "off";
  if (!state.claudeRouting && !upstream()) return "off";
  try {
    spawnDaemon();
  } catch {
    /* the next tick retries */
  }
  return "spawned";
}

/**
 * Health probe + lockfile-guarded respawn; never blocks a session on network
 * I/O beyond the bounded startup wait.
 */
export async function ensure(): Promise<
  "running" | "started" | "disabled" | "direct" | "unauthenticated"
> {
  const state = loadGatewayState();
  if (!state.enabled) return "disabled";
  if (state.mode === "direct") return "direct";
  if (!state.claudeRouting && !upstream()) return "unauthenticated";
  const port = gatewayPort(state);
  if ((await health(port)).ok) return "running";
  const guard = lockSync(join(dirname(gatewayStatePath()), "gateway-spawn.lock"));
  if (!guard) {
    // Another caller is spawning the daemon; wait for it to come up.
    for (let i = 0; i < 30; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const current = loadGatewayState();
      if (
        (await health(current.cliSetup || current.claudeRouting ? (current.port ?? port) : port)).ok
      )
        return "running";
    }
    return "started";
  }
  try {
    if ((await health(port)).ok) return "running";
    spawnDaemon();
    for (let i = 0; i < 50; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const current = loadGatewayState();
      if (
        (await health(current.cliSetup || current.claudeRouting ? (current.port ?? port) : port)).ok
      )
        return "started";
    }
    throw new Error("the gateway proxy did not come up; check gateway.log");
  } finally {
    guard.close();
  }
}

export function stop(): boolean {
  const state = loadGatewayState();
  removeService();
  const pid = state.pid;
  let stopped = false;
  if (typeof pid === "number" && pid > 1) {
    try {
      process.kill(pid, "SIGTERM");
      stopped = true;
    } catch {
      /* already gone */
    }
  }
  delete state.pid;
  saveGatewayState(state);
  return stopped;
}

// ---------------------------------------------------------------------------
// The proxy daemon
// ---------------------------------------------------------------------------

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
]);

function forwardHeaders(incoming: Headers, auth: Record<string, string>): Headers {
  const headers = new Headers();
  for (const [key, value] of incoming) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower) || lower === "authorization" || lower === "x-api-key") continue;
    headers.set(key, value);
  }
  for (const [key, value] of Object.entries(auth)) headers.set(key, value);
  return headers;
}

// The model requests the gateway bills; each carries its own billing tag.
const BILLED_PATHS = [
  "/anthropic/v1/messages",
  RESPONSES_PATH,
  OMP_RESPONSES_PATH,
  "/openai/v1/chat/completions",
];

/** The gateway for a Kimchi sign-in's region, or KIMCHI_BASE_URL for a custom gateway. */
let warnedBadEnvBase = false;
export function llmBaseFor(apiUrl: string): string | undefined {
  // KIMCHI_BASE_URL names a custom gateway; workspace shells often set it
  // scheme-less ("llm.kimchi.dev"), which means https. An unusable value falls
  // back to the region endpoints — loudly once: requests go to another gateway
  // than the one the person named, and that must not be silent.
  const env = process.env.KIMCHI_BASE_URL?.trim();
  if (env) {
    try {
      return normalizeEndpoint(env, "LLM gateway URL");
    } catch {
      if (!warnedBadEnvBase) {
        warnedBadEnvBase = true;
        log(`ignoring unusable KIMCHI_BASE_URL=${JSON.stringify(env)}; using the region's gateway`);
      }
    }
  }
  // The kimchi CLI sign-in reports the console API URL (app.kimchi.dev/api);
  // the bridge's own OAuth store reports the CAST API base.
  return regionalLlmBase(apiUrl);
}

function regionalLlmBase(apiUrl: string): string | undefined {
  const api = baseUrl(apiUrl);
  if (api === "https://api.eu.cast.ai" || api === "https://app.eu.kimchi.dev/api")
    return "https://llm.eu.kimchi.dev";
  if (api === "https://api.cast.ai" || api === "https://app.kimchi.dev/api")
    return "https://llm.kimchi.dev";
  return undefined;
}

/** Where the proxy forwards: the bridge's own OAuth sign-in, else Kimchi's API-key sign-in. */
export function upstream():
  | { llmBase: string; region?: string; organizationId?: string }
  | undefined {
  const credential = loadCredential();
  if (credential)
    return {
      llmBase: endpointsForCredential(credential).llmBaseUrl,
      region: credential.region,
      organizationId: credential.orgId,
    };
  // Kimchi's saved sign-in only: the CLI drops KIMCHI_API_KEY at start, and a detached daemon never inherits it.
  const signIn = kimchiSignIn();
  const llmBase = signIn.token ? llmBaseFor(signIn.apiUrl) : undefined;
  return llmBase ? { llmBase, organizationId: signIn.organizationId } : undefined;
}

export function sharedClaudeUpstream(apiUrl: string, previous?: string): string {
  const override = process.env.KIMCHI_BASE_URL;
  if (override !== undefined) {
    try {
      const value = override.trim();
      if (!value || value.includes("\\")) throw new Error();
      const lower = value.toLowerCase();
      for (const scheme of ["http:", "https:"]) {
        if (
          lower.startsWith(scheme) &&
          (!lower.startsWith(`${scheme}//`) || lower[scheme.length + 2] === "/")
        )
          throw new Error();
      }
      return normalizeEndpoint(value, "KIMCHI_BASE_URL");
    } catch {
      throw new Error("KIMCHI_BASE_URL must be an HTTPS URL or a loopback HTTP URL.");
    }
  }
  const target = previous ?? regionalLlmBase(apiUrl);
  if (!target) throw new Error("Set KIMCHI_BASE_URL or sign in to a Kimchi region.");
  return target;
}

const ANTHROPIC_MODELS_PATH = "/anthropic/v1/models";
const ANTHROPIC_MESSAGES_PATH = "/anthropic/v1/messages";
const ANTHROPIC_COUNT_TOKENS_PATH = `${ANTHROPIC_MESSAGES_PATH}/count_tokens`;

/**
 * The proxy's own Anthropic-style model list, from the catalog `enable` wrote
 * for Codex. The gateway upstream does not serve Anthropic's model endpoint,
 * and Claude Desktop's connection test needs it; without entries in the
 * desktop config it probes the endpoint directly.
 */
function anthropicModelsResponse(
  url: URL,
  configured?: readonly DesktopOAuthModel[],
  desktopAliases?: ReadonlyMap<string, string>,
): Response | undefined {
  if (
    url.pathname !== ANTHROPIC_MODELS_PATH &&
    !url.pathname.startsWith(`${ANTHROPIC_MODELS_PATH}/`)
  )
    return undefined;
  let models: readonly { id: string; display_name: string; type: string }[] = configured ?? [];
  if (!configured)
    try {
      const catalog: {
        models?: Array<{ slug: string; display_name?: string }>;
      } = JSON.parse(readFileSync(codexCatalogPath(), "utf8"));
      models = (catalog.models ?? []).map((m) => ({
        id: m.slug,
        display_name: m.display_name || m.slug,
        type: "model",
      }));
    } catch {
      return new Response("model catalog unavailable; run kimchi-bridge gateway enable\n", {
        status: 503,
        headers: { "content-type": "text/plain" },
      });
    }
  const requested = decodeURIComponent(url.pathname.slice(ANTHROPIC_MODELS_PATH.length + 1));
  if (requested) {
    const slug = desktopAliases?.get(requested) ?? requested;
    const model = models.find((m) => m.id === slug);
    return model
      ? Response.json({ ...model, id: requested })
      : new Response(`model: \`${requested}\` not found\n`, {
          status: 404,
          headers: { "content-type": "text/plain" },
        });
  }
  return Response.json({
    data: models,
    first_id: models[0]?.id,
    has_more: false,
    last_id: models[models.length - 1]?.id,
  });
}

/**
 * Whether a model rides the ChatGPT subscription route is a fact about the feed, not about the
 * harness presenting it: this proxy serves every harness, and each harness's own catalogue is
 * gated by its own login — the Codex catalogue drops chatgpt rows when the Codex CLI has no
 * login, and an OMP request for one of them must still carry its login. The last enable persists
 * the feed's subscription-routable slugs; an older state without them keeps the Codex
 * catalogue's answer.
 */
function proxyRouteFor(model: unknown): CodexRoute {
  if (typeof model !== "string" || !model) return CODEX_ORDINARY_ROUTE;
  try {
    const persisted = loadGatewayState().subscriptionModels;
    if (persisted)
      return persisted.includes(model) ? CODEX_SUBSCRIPTION_ROUTE : CODEX_ORDINARY_ROUTE;
  } catch {
    /* an unreadable state falls back to the catalogue below */
  }
  return new CodexInstallation().routeFor(model);
}

export async function proxyRequest(
  request: Request,
  llmBase: string,
  requestAuth?: Record<string, string>,
  rejectRedirect = false,
  desktopCatalog?: readonly DesktopOAuthModel[],
): Promise<Response> {
  const url = new URL(request.url);
  const credential = requestAuth ? undefined : loadCredential();
  const signIn = requestAuth || credential ? undefined : kimchiSignIn();
  // An org-bound SSO sign-in serves subscription calls through a fresh bearer, resolved like
  // the shared Claude route resolves its own: seeded from Kimchi's login and refreshed, then
  // carried in X-Kimchi-Authorization beside the harness's ChatGPT login.
  // Resolved lazily — only a subscription call no other credential can serve consults it — and
  // its failure is logged, so a stale SSO login stays diagnosable from gateway.log.
  const sso =
    requestAuth || credential || !signIn?.organizationId
      ? undefined
      : () =>
          sharedKimchiAuth()
            .then((auth) =>
              auth.auth.kind === "sso"
                ? { bearer: auth.auth.bearer, organizationId: auth.auth.organizationId }
                : undefined,
            )
            .catch((error) => {
              log(`Kimchi SSO credential could not be resolved: ${(error as Error).message}`);
              return undefined;
            });
  const inspectAlias = desktopCatalog && url.pathname === ANTHROPIC_COUNT_TOKENS_PATH;
  let { body, json } = await inspectRequest(
    request,
    request.method === "POST" && (BILLED_PATHS.includes(url.pathname) || Boolean(inspectAlias)),
  );
  const requested = requestModel(json);
  let rewritten = false;
  if (
    desktopCatalog &&
    (url.pathname === ANTHROPIC_MESSAGES_PATH || inspectAlias) &&
    typeof requested === "string" &&
    isDesktopAlias(requested) &&
    !desktopCatalog.some(({ id }) => id === requested)
  ) {
    const slug = desktopUsageAliases(desktopCatalog.map(({ id }) => id)).get(requested);
    if (!slug) {
      return Response.json(
        {
          type: "error",
          error: {
            type: "not_found_error",
            message:
              "Model is no longer available through Kimchi. Run kimchi bridge setup claude-desktop to refresh the picker.",
          },
        },
        { status: 404 },
      );
    }
    json = { ...(json as Record<string, unknown>), model: slug };
    body = new TextEncoder().encode(JSON.stringify(json)).buffer;
    rewritten = true;
  }
  const auth = requestAuth
    ? { kind: "authenticated" as const, headers: async () => requestAuth }
    : await planProxyAuth({
        request,
        pathname: url.pathname,
        model: requestModel(json),
        routeFor: proxyRouteFor,
        credential,
        signIn,
        sso,
      });
  if (auth.kind === "unauthenticated")
    return new Response("Kimchi sign-in required; run kimchi-bridge login\n", {
      status: 401,
      headers: { "content-type": "text/plain" },
    });
  if (auth.kind === "missing-subscription-credentials")
    return new Response(
      "this model requires a ChatGPT login and a Kimchi credential — an API key, Kimchi SSO, or CAST AI SSO; run kimchi bridge setup\n",
      { status: 401, headers: { "content-type": "text/plain" } },
    );
  const upstreamPath = url.pathname === OMP_RESPONSES_PATH ? RESPONSES_PATH : url.pathname;
  const upstream = `${baseUrl(llmBase)}${upstreamPath}${url.search}`;
  let requestId: string | undefined;
  const forward = async (): Promise<Response> => {
    const headers = forwardHeaders(request.headers, await auth.headers());
    if (rewritten) headers.delete("content-encoding");
    // Every attempt gets its own tag, so a retry's bill never joins the first attempt's.
    const id = randomUUID();
    const tags = billingTags(headers, json, id);
    if (tags) headers.set("X-Tags", tags);
    requestId = tags ? id : undefined;
    return await fetch(upstream, {
      method: request.method,
      headers,
      body: body === undefined ? undefined : Buffer.from(body),
      redirect: "manual",
      ...(requestAuth ? { signal: request.signal } : {}),
    });
  };
  let response = await forward();
  if (response.status === 401 && credential) {
    // The bearer was rejected despite being fresh: force one rotation, then retry once.
    try {
      saveCredential(await refreshOAuth(await ensureFresh()));
      log(`token rotated after 401 on ${url.pathname}`);
    } catch (error) {
      if (isInvalidGrant(error))
        return new Response("Kimchi sign-in required; run kimchi-bridge login\n", {
          status: 401,
          headers: { "content-type": "text/plain" },
        });
      log(`401 refresh failed: ${(error as Error).message}`);
    }
    await response.body?.cancel().catch(() => {});
    response = await forward();
  }
  if (rejectRedirect && response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    return new Response("Kimchi gateway returned an unexpected redirect.\n", {
      status: 502,
    });
  }
  const headers = new Headers();
  for (const [key, value] of response.headers) {
    const lower = key.toLowerCase();
    // Bun's fetch decompresses the upstream body; drop the stale encoding
    // descriptor so the client receives a consistent identity stream.
    if (HOP_BY_HOP.has(lower) || lower === "content-encoding") continue;
    headers.set(key, value);
  }
  let reply = response.body;
  const tagged = requestId;
  // Claude Code reports a call with the request ID its reply carried, and its title requests reach no transcript, so
  // the tag makes that report name the call's bill. Auto mode's checks are in neither; the proxy notes those itself.
  if (tagged) headers.set("request-id", tagged);
  if (tagged && response.ok) {
    try {
      noteSideCall(request.headers, json, tagged);
    } catch (error) {
      log(`side call not recorded: ${(error as Error).message}`);
    }
  }
  if (tagged && response.ok && reply) {
    // Transcripts name a call by its response ID, so remember which tag that response's request carried.
    const [client, copy] = reply.tee();
    reply = client;
    void readResponseId(copy)
      .then((id) => id && recordTag(id, tagged))
      .catch((error: unknown) => log(`billing tag not recorded: ${(error as Error).message}`));
  }
  return new Response(reply, { status: response.status, headers });
}

function desktopSsoPath(): string {
  return join(stateRoot(), "desktop-kimchi-sso.json");
}

async function desktopKimchiAuth(adopt = false): Promise<DesktopGatewayAuth | undefined> {
  const saved = kimchiSignIn();
  if (llmBaseFor(saved.apiUrl) !== DESKTOP_OAUTH_UPSTREAM) return;
  if (saved.token && !saved.organizationId && isKimchiKey(saved.token))
    return { kind: "api-key", key: saved.token };

  const kimchi = seedFromKimchi();
  if (!kimchi?.orgId || endpointsForCredential(kimchi).llmBaseUrl !== DESKTOP_OAUTH_UPSTREAM)
    return;
  // Keep the Desktop copy separate so enrolling this client does not change gateway auth for the CLIs.
  const path = desktopSsoPath();
  const stored = loadCredential(path);
  const sameSignIn = stored?.orgId === kimchi.orgId && stored.actorId === kimchi.actorId;
  if (adopt && (!sameSignIn || stored.expires < kimchi.expires)) saveCredential(kimchi, path);
  else if (!sameSignIn) return;
  const credential = await ensureFresh(AbortSignal.timeout(15_000), path);
  const bearer = bearerToken(credential);
  if (bearer && credential.orgId) return { kind: "sso", bearer, organizationId: credential.orgId };
}

function sharedSsoPath(): string {
  return join(stateRoot(), "claude-kimchi-sso.json");
}

async function sharedKimchiAuth(): Promise<{
  auth: DesktopGatewayAuth;
  apiUrl: string;
  identity: string;
}> {
  const saved = kimchiSignIn();
  if (saved.token && !saved.organizationId)
    return {
      auth: { kind: "api-key", key: saved.token },
      apiUrl: saved.apiUrl,
      identity: `api-key:${createHash("sha256").update(saved.token).digest("hex")}`,
    };
  const seed = seedFromKimchi();
  const path = seed ? sharedSsoPath() : undefined;
  if (seed?.orgId) {
    const stored = loadCredential(path);
    if (
      stored?.orgId !== seed.orgId ||
      stored.actorId !== seed.actorId ||
      stored.expires < seed.expires
    )
      saveCredential(seed, path);
  }
  const credential = await ensureFresh(AbortSignal.timeout(15_000), path);
  const bearer = bearerToken(credential);
  if (!bearer || !credential.orgId) throw new Error("A saved Kimchi sign-in is required.");
  return {
    auth: { kind: "sso", bearer, organizationId: credential.orgId },
    apiUrl: endpointsForCredential(credential, {}).castApiUrl,
    identity: `sso:${credential.region}:${credential.orgId}:${credential.actorId ?? ""}`,
  };
}

function sharedUsageHeaders(auth: DesktopGatewayAuth): Record<string, string> {
  return auth.kind === "api-key"
    ? keyHeaders({ apiUrl: "", token: auth.key })
    : keyHeaders({
        apiUrl: "",
        token: auth.bearer,
        organizationId: auth.organizationId,
      });
}

function matchesLocalKey(request: Request, key: string): boolean {
  const actual = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${key}`);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function desktopSubscriptionRoute(store: DesktopTokenStore) {
  let credential: { id: string; token?: Promise<string | undefined> } | undefined;
  return async (
    request: Request,
    config: DesktopSubscription,
    plan?: Extract<ClaudeRouting, { mode: "plan" }>,
  ): Promise<Response> => {
    if (credential?.id !== config.credentialId) credential = { id: config.credentialId };
    const current = credential;
    return desktopOAuthHandler(
      {
        localKey: config.localKey,
        kimchiAuth: plan
          ? async () => {
              const current = await sharedKimchiAuth().catch(() => undefined);
              return current?.identity === plan.kimchiIdentity ? current.auth : undefined;
            }
          : () => desktopKimchiAuth(),
        subscriptionToken: async () => {
          const pending = (current.token ??= store.get(current.id).catch(() => undefined));
          const value = await pending;
          if (!value && current.token === pending) current.token = undefined;
          return value;
        },
      },
      config.models,
      plan?.upstream ?? DESKTOP_OAUTH_UPSTREAM,
      undefined,
      plan?.provider,
    )(request);
  };
}

async function sharedClaudeRoute(
  request: Request,
  url: URL,
  routing: ClaudeRouting,
  subscription: ReturnType<typeof desktopSubscriptionRoute>,
): Promise<Response> {
  const desktopCatalog = routing.clients.desktop ? routing.models : undefined;
  const aliases =
    desktopCatalog && url.pathname.startsWith(`${ANTHROPIC_MODELS_PATH}/${DESKTOP_ALIAS_PREFIX}`)
      ? desktopUsageAliases(desktopCatalog.map(({ id }) => id))
      : undefined;
  const models = anthropicModelsResponse(url, routing.models, aliases);
  if (models) return models;
  const isModelRequest =
    request.method === "POST" &&
    (url.pathname === ANTHROPIC_MESSAGES_PATH || url.pathname === ANTHROPIC_COUNT_TOKENS_PATH);
  if (routing.mode === "plan" && !routing.providerModelIds)
    return subscription(request, routing, routing);
  const headers = new Headers(request.headers);
  let body: BodyInit | null = request.body;
  let provider: string | undefined;
  if (routing.provider && isModelRequest) {
    const inspected = await inspectRequest(request, true);
    body = inspected.body ?? null;
    const model = requestModel(inspected.json);
    if (typeof model === "string" && routing.providerModelIds?.includes(model)) {
      if (routing.mode === "plan") {
        return subscription(
          new Request(url, { method: request.method, headers, body, signal: request.signal }),
          routing,
          routing,
        );
      }
      const fallbackRequested =
        url.pathname === ANTHROPIC_MESSAGES_PATH &&
        Boolean(headers.get("x-fallback-models")?.trim());
      if (!fallbackRequested) provider = routing.provider;
      const payload = { ...(inspected.json as Record<string, unknown>) };
      for (const field of ["models", "fallbacks", "extra_headers", "provider"])
        delete payload[field];
      if (!fallbackRequested) payload.provider = { allow_fallbacks: false };
      body = JSON.stringify(payload);
      headers.delete("content-encoding");
      headers.set("x-routing-enabled", "false");
    } else if (
      typeof model === "string" &&
      isClaudeModel(model) &&
      (!isDesktopAlias(model) || routing.models.some(({ id }) => id === model))
    ) {
      return Response.json(
        {
          type: "error",
          error: {
            type: "not_found_error",
            message: "Model is unavailable through the selected Anthropic provider.",
          },
        },
        { status: 404 },
      );
    }
    headers.delete("x-provider-name");
    headers.delete("x-provider-type");
  }
  const signIn = await sharedKimchiAuth().catch(() => undefined);
  if (!signIn || (routing.kimchiIdentity && signIn.identity !== routing.kimchiIdentity))
    return new Response(
      "Kimchi sign-in required. Run kimchi bridge setup for the current account.\n",
      { status: 401 },
    );
  headers.delete("x-kimchi-authorization");
  headers.delete("x-kimchi-organization-id");
  headers.delete("x-castai-organization-id");
  return proxyRequest(
    new Request(url, {
      method: request.method,
      headers,
      body,
      signal: request.signal,
    }),
    routing.upstream,
    { ...sharedUsageHeaders(signIn.auth), ...(provider ? { "X-Provider-Name": provider } : {}) },
    true,
    desktopCatalog,
  );
}

function desktopBaseUrl(port: number, subscription: DesktopSubscription | undefined): string {
  return `http://127.0.0.1:${port}${subscription ? DESKTOP_OAUTH_PATH : ""}/anthropic`;
}

function rewriteSharedClaudePort(base: string, localKey: string): void {
  const path = claudeSettingsPath();
  const settings = readJsonFile(path);
  const env = settings.env as Record<string, unknown> | undefined;
  if (env?.ANTHROPIC_AUTH_TOKEN !== localKey) return;
  env.ANTHROPIC_BASE_URL = base;
  writeJsonFile(path, settings);
}

export async function runDaemon(store = desktopTokenStore): Promise<void> {
  const state = loadGatewayState();
  const target = state.claudeRouting ? undefined : upstream();
  if (!target && !state.claudeRouting)
    throw new Error("no sign-in; run kimchi-bridge login or sign in to Kimchi");
  const preferred = gatewayPort(state);
  let port = preferred;
  let server: ReturnType<typeof Bun.serve> | undefined;
  const desktop = desktopSubscriptionRoute(store);
  for (let offset = 0; offset <= PORT_SCAN_SPAN; offset++) {
    const candidate = preferred + offset;
    if (offset > 0 && state.cliSetup === "preserve" && state.claudeRouting?.clients.code)
      throw new Error(`Port ${preferred} is in use. Free the port or rerun shared Claude setup.`);
    if ((await health(candidate)).ok) {
      // Our daemon is already listening, often the one `gateway enable` starts before it registers the service.
      // Both service managers wait 10 s before restarting, so their services wait for that daemon and then take the port.
      if (
        process.env.XPC_SERVICE_NAME !== SERVICE_LABEL &&
        process.env.KIMCHI_BRIDGE_RUN_AS_SERVICE !== "1"
      ) {
        log(`daemon already running on ${candidate}`);
        return;
      }
      log(`daemon already running on ${candidate}; the service waits for it`);
      // KIMCHI_BRIDGE_SERVICE_WAIT_MS is a test seam.
      const wait = Number(process.env.KIMCHI_BRIDGE_SERVICE_WAIT_MS) || 30_000;
      while ((await health(candidate)).ok) {
        await new Promise((resolve) => setTimeout(resolve, wait));
        if (loadGatewayState().enabled === false) return;
      }
    }
    try {
      server = Bun.serve({
        hostname: "127.0.0.1",
        port: candidate,
        // Long agentic turns pause between SSE events; Bun's default idle
        // timeout (~10s) would cut those streams mid-response.
        idleTimeout: 255,
        fetch: async (request: Request): Promise<Response> => {
          const url = new URL(request.url);
          if (url.pathname === HEALTH_PATH) {
            const state = loadGatewayState();
            const current = state.claudeRouting ? undefined : upstream();
            return Response.json({
              ok: true,
              service: HEALTH_MARKER,
              pid: process.pid,
              port: server?.port ?? candidate,
              desktopSubscription: true,
              desktopSso: true,
              sharedClaude: true,
              region: current?.region,
              organizationId: current?.organizationId,
            });
          }
          const started = Date.now();
          try {
            const legacy =
              url.pathname === DESKTOP_OAUTH_PATH ||
              url.pathname.startsWith(`${DESKTOP_OAUTH_PATH}/`);
            const sharedPath = legacy
              ? url.pathname.slice(DESKTOP_OAUTH_PATH.length)
              : url.pathname;
            if (legacy || sharedPath.startsWith("/anthropic/")) {
              const state = loadGatewayState();
              const routing = state.enabled ? state.claudeRouting : undefined;
              if (routing && sharedPath.startsWith("/anthropic/")) {
                if (request.method === "HEAD" && sharedPath === "/anthropic/api/hello")
                  return new Response(null, { status: 200 });
                if (matchesLocalKey(request, routing.localKey)) {
                  url.pathname = sharedPath;
                  return await sharedClaudeRoute(request, url, routing, desktop);
                }
              }
              if (legacy) {
                if (state.enabled && state.desktopSubscription)
                  return await desktop(request, state.desktopSubscription);
                return routing
                  ? new Response("Claude gateway credential required.\n", {
                      status: 401,
                    })
                  : new Response("Desktop subscription mode is disabled.\n", {
                      status: 404,
                    });
              }
            }
            if (
              request.headers.get("authorization")?.startsWith(`Bearer ${CLAUDE_LOCAL_KEY_PREFIX}`)
            )
              return new Response("Claude gateway credential is invalid for this route.\n", {
                status: 401,
              });
            const current = upstream();
            if (!current)
              return new Response("Kimchi sign-in required; run kimchi-bridge login\n", {
                status: 401,
                headers: { "content-type": "text/plain" },
              });
            const models = anthropicModelsResponse(url);
            if (models) {
              log(
                `${request.method} ${url.pathname} -> ${models.status} (local catalog) (${Date.now() - started}ms)`,
              );
              return models;
            }
            const response = await proxyRequest(request, current.llmBase);
            log(
              `${request.method} ${url.pathname} -> ${response.status} (${Date.now() - started}ms)`,
            );
            return response;
          } catch (error) {
            const message = error instanceof Error ? error.message : "proxy failure";
            log(`${request.method} ${url.pathname} failed: ${message}`);
            return new Response(`gateway proxy error: ${message}\n`, {
              status: 502,
              headers: { "content-type": "text/plain" },
            });
          }
        },
      });
      port = candidate;
      break;
    } catch {
      // The preferred port lost the race to another of our daemons: exit
      // quietly instead of scanning onto preferred+1 and lingering as a
      // second proxy (IS-2 duplicates). Anything else (foreign listener)
      // keeps the designed port-scan behaviour.
      if (candidate === preferred && (await health(preferred)).ok) {
        log(`duplicate daemon: port ${preferred} is already served; exiting`);
        return;
      }
      continue;
    }
  }
  if (!server)
    throw new Error(
      `no free port in ${preferred}..${preferred + PORT_SCAN_SPAN} for the gateway proxy`,
    );
  saveGatewayState({
    ...state,
    enabled: true,
    mode: "proxy",
    port,
    pid: process.pid,
    region: state.claudeRouting ? state.region : target?.region,
    organizationId: state.claudeRouting ? state.organizationId : target?.organizationId,
  });
  if (
    port !== preferred &&
    !state.cliSetup &&
    (!state.claudeRouting || state.claudeRouting.clients.code)
  ) {
    // The persisted port moved; repoint the CLI configs so new sessions follow.
    try {
      const base = `http://127.0.0.1:${port}/anthropic`;
      if (state.claudeRouting) {
        rewriteSharedClaudePort(base, state.claudeRouting.localKey);
        new CodexInstallation().rewriteGatewayPort(preferred, port);
      } else {
        writeClaudeConfig(base, PROXY_PLACEHOLDER);
      }
      log(`port moved to ${port}; CLI configs rewritten`);
    } catch (error) {
      log(`port moved to ${port} but CLI config rewrite failed: ${(error as Error).message}`);
    }
  }
  try {
    rewriteClaudeDesktopConfig(
      desktopBaseUrl(
        port,
        state.claudeRouting?.clients.desktop ? undefined : state.desktopSubscription,
      ),
    );
  } catch (error) {
    log(`Claude Desktop config rewrite failed: ${(error as Error).message}`);
  }
  if (!state.cliSetup && !state.claudeRouting && target) {
    try {
      const credential = loadCredential();
      await refreshClaudeModelEnv(
        target.llmBase,
        credential ? gatewayHeaders(await ensureFresh()) : keyHeaders(kimchiSignIn()),
      );
    } catch (error) {
      log(`Claude Code model env refresh failed: ${(error as Error).message}`);
    }
  }
  if (port !== preferred && state.previous?.omp) {
    try {
      const updated = new OmpInstallation().repoint(
        state.previous.omp,
        `http://127.0.0.1:${port}/openai/v1`,
      );
      const current = loadGatewayState();
      saveGatewayState({ ...current, previous: { ...current.previous, omp: updated } });
    } catch (error) {
      log(`OMP endpoint rewrite failed: ${(error as Error).message}`);
    }
  }
  log(
    `gateway proxy listening on 127.0.0.1:${port} -> ${state.claudeRouting?.upstream ?? target?.llmBase}`,
  );
  // Poll for disable while running; SIGTERM also exits (default handler).
  // KIMCHI_BRIDGE_DISABLE_POLL_MS is a test seam.
  const poll = Number(process.env.KIMCHI_BRIDGE_DISABLE_POLL_MS) || 10_000;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, poll));
    try {
      if (loadGatewayState().enabled === false) {
        log("disabled; shutting down");
        server.stop(true);
        return;
      }
    } catch {
      /* state read failures keep the daemon alive */
    }
  }
}

// ---------------------------------------------------------------------------
// Enable / disable
// ---------------------------------------------------------------------------

export interface EnableResult {
  mode: GatewayMode;
  port?: number;
  daemon: "running" | "started" | "off";
  service: "launchd" | "systemd" | null;
}

async function configureOmpGateway(
  options: {
    baseUrl: string;
    models?: readonly GatewayModel[];
    previous?: OmpSnapshot;
    chatGPTAvailable?: boolean;
  },
  onMessage?: (message: string) => void,
): Promise<OmpSnapshot | undefined> {
  const notify = onMessage ?? log;
  if (!options.models?.length) {
    notify("OMP not configured: the gateway catalog has no models.");
    return undefined;
  }
  try {
    return await new OmpInstallation(process.env).apply({
      baseUrl: options.baseUrl,
      models: options.models,
      previous: options.previous,
      chatGPTAvailable: options.chatGPTAvailable,
      notify,
    });
  } catch (error) {
    notify(`OMP not configured: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

/**
 * A harness the gateway wires onto its Responses surface, keyed by how it presents its own
 * ChatGPT login. A chatgpt-routed row only authenticates through the harness's own login,
 * so the subscription gate is computed per harness.
 */
type ChatGPTHarness = "codex" | "omp";

type DesktopSetup = Omit<
  Parameters<typeof prepareDesktopSubscription>[0],
  "previous" | "kimchiAuth"
>;

function lockGatewaySetup(): Disposable {
  const lock = lockSync(join(stateRoot(), "gateway-setup.lock"));
  if (!lock) throw new Error("Another Kimchi gateway setup or disable is running.");
  return { [Symbol.dispose]: () => lock.close() };
}

interface DesktopChange {
  snapshot: Desktop3pPrevious;
  original: Desktop3pPrevious;
  subscription?: DesktopSubscription;
}

async function configureDesktop(
  state: GatewayState,
  port: number,
  models: readonly GatewayModel[] | undefined,
  setup?: DesktopSetup,
): Promise<DesktopChange | undefined> {
  const required = models === undefined;
  if (!claudeDesktopAppData()) {
    if (required) throw new Error("Open Claude Desktop once before setting it up with Kimchi.");
    return;
  }
  let subscription = state.desktopSubscription;
  if (setup) {
    const saved = kimchiSignIn();
    if (llmBaseFor(saved.apiUrl) === DESKTOP_OAUTH_UPSTREAM) {
      subscription = await prepareDesktopSubscription({
        ...setup,
        previous: subscription,
        kimchiAuth: await desktopKimchiAuth(true),
      });
    } else if (required) {
      throw new Error("Claude Desktop subscription setup requires llm.kimchi.dev.");
    }
  }
  if (required && !subscription)
    throw new Error(
      "Claude Desktop setup requires a saved Kimchi API key or Kimchi SSO sign-in with access to the subscription catalog.",
    );

  // Keep the first snapshot across re-enables so disable restores the original profile.
  const original = desktopShowsOwnEntry() ? state.previous?.claudeDesktop : undefined;
  try {
    const snapshot = writeClaudeDesktopConfig(
      desktopBaseUrl(port, subscription),
      subscription?.models.map(({ id }) => ({ slug: id })) ?? models ?? [],
      subscription ? { name: DESKTOP_LIBRARY_ENTRY, apiKey: subscription.localKey } : undefined,
    );
    if (snapshot) return { snapshot, original: original ?? snapshot, subscription };
    if (required || subscription) throw new Error("Claude Desktop profile could not be written.");
  } catch (error) {
    if (subscription && subscription.credentialId !== state.desktopSubscription?.credentialId)
      await setup?.store.remove(subscription.credentialId).catch(() => {});
    throw error;
  }
}

async function saveDesktopSetup(
  next: GatewayState,
  previous: GatewayState,
  change: DesktopChange | undefined,
  store: DesktopTokenStore | undefined,
  onMessage?: (message: string) => void,
): Promise<void> {
  const oldId = previous.desktopSubscription?.credentialId;
  const newId = change?.subscription?.credentialId;
  try {
    saveGatewayState(next);
  } catch (error) {
    if (change) restoreClaudeDesktopConfig(change.snapshot);
    if (newId && newId !== oldId) await store?.remove(newId).catch(() => {});
    throw error;
  }
  if (change && oldId && oldId !== newId)
    await store?.remove(oldId).catch(() => {
      onMessage?.("The previous subscription token could not be removed from macOS Keychain.");
    });
}

async function stopOldGateway(port: number): Promise<void> {
  stop();
  for (let i = 0; i < 30 && (await health(port)).ok; i++)
    await new Promise((resolve) => setTimeout(resolve, 100));
  if ((await health(port)).ok)
    throw new Error("The old gateway is still running. Stop it and rerun setup.");
}

async function startEnabledGateway(
  state: GatewayState,
): Promise<Pick<EnableResult, "daemon" | "service">> {
  const port = gatewayPort(state);
  if (process.env.KIMCHI_BRIDGE_DAEMON === "0")
    return { daemon: (await health(port)).ok ? "running" : "off", service: null };
  if (state.desktopSubscription || state.claudeRouting) {
    const current = await health(port);
    if (current.ok && (state.claudeRouting ? !current.sharedClaude : !current.desktopSso)) {
      await stopOldGateway(port);
    }
  }
  const outcome = await ensure();
  const daemon = outcome === "running" || outcome === "started" ? outcome : "off";
  if (
    (state.cliSetup || state.claudeRouting) &&
    (daemon === "off" || !(await health(loadGatewayState().port ?? port)).ok)
  )
    throw new Error("The Claude gateway did not start. Check gateway.log and rerun setup.");
  return { daemon, service: installService(serviceEntry()) };
}

function reportDesktopSetup(
  subscription: DesktopSubscription,
  onMessage?: (message: string) => void,
) {
  onMessage?.(
    `Claude Desktop is pinned to the subscription provider with ${subscription.models.length} models and fallback disabled. Quit and reopen Claude Desktop.`,
  );
}

type ClaudeMode = ClaudeRouting["mode"];

interface SharedClaudeSetup {
  desktopOnly?: boolean;
  mode?: ClaudeMode;
  provider?: string;
  renew?: boolean;
  store?: DesktopTokenStore;
  acquire?: () => Promise<string>;
  chooseMode?: (current?: ClaudeMode) => Promise<ClaudeMode>;
  chooseProvider?: (providers: readonly string[], mode: ClaudeMode) => Promise<string | undefined>;
  verify?: (mode: ClaudeMode) => Promise<boolean>;
}

function planCredentialId(state: GatewayState): string | undefined {
  return state.claudeRouting?.mode === "plan"
    ? state.claudeRouting.credentialId
    : state.desktopSubscription?.credentialId;
}

function snapshotFiles() {
  const files = new Map<string, { content: string; mode: number } | undefined>();
  return {
    capture(path: string) {
      if (files.has(path)) return;
      try {
        files.set(path, { content: readFileSync(path, "utf8"), mode: statSync(path).mode & 0o777 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        files.set(path, undefined);
      }
    },
    restore() {
      const failures: string[] = [];
      for (const [path, original] of [...files].reverse()) {
        try {
          if (original) writeFileAtomic(path, original.content, original.mode);
          else rmSync(path, { force: true });
        } catch {
          failures.push(basename(path));
        }
      }
      if (failures.length) throw new Error(`Could not restore ${failures.join(", ")}.`);
    },
  };
}

function sharedClaudeModelEnv(
  models: readonly GatewayModel[],
  mode: ClaudeMode,
): Record<string, string> {
  if (mode === "usage-based") return claudeModelEnv(models);
  const claude = models.filter(({ slug }) => isClaudeModel(slug));
  const primary = claude[0]?.slug ?? models[0].slug;
  const haiku = claude.find(({ slug }) => slug.includes("haiku"))?.slug ?? primary;
  return { ANTHROPIC_MODEL: primary, ANTHROPIC_DEFAULT_HAIKU_MODEL: haiku };
}

function toRoutingModels(models: readonly GatewayModel[]): DesktopOAuthModel[] {
  return models.map(({ slug, display_name }) => ({
    id: slug,
    display_name: display_name || slug,
    type: "model",
  }));
}

function combinedClaudeModels(
  providerModels: readonly DesktopOAuthModel[],
  catalog: readonly GatewayModel[],
): GatewayModel[] {
  const metadata = new Map(catalog.map((model) => [model.slug, model]));
  const hidden = hiddenModelSlugs(catalog);
  return [
    ...providerModels.map(({ id, display_name }) => ({
      ...metadata.get(id),
      slug: id,
      display_name: metadata.get(id)?.display_name || display_name,
      limits: metadata.get(id)?.limits ?? { context_window: 0, max_output_tokens: 0 },
      ...(hidden.has(id) ? { serving_action: "translate" } : {}),
    })),
    ...catalog.filter(({ slug }) => !isClaudeModel(slug)),
  ];
}

async function discoverClaudeProvider(
  models: readonly GatewayModel[],
  mode: ClaudeMode,
  choose?: SharedClaudeSetup["chooseProvider"],
): Promise<string | undefined> {
  const hidden = hiddenModelSlugs(models);
  const providers = [
    ...new Set(
      models.flatMap(({ provider, provider_name, slug }) =>
        provider === "anthropic" &&
        typeof provider_name === "string" &&
        provider_name.trim() &&
        isClaudeModel(slug) &&
        !hidden.has(slug)
          ? [provider_name]
          : [],
      ),
    ),
  ].sort();
  if (providers.length <= 1) return providers[0];
  if (!choose)
    throw new Error(
      "Multiple Anthropic providers are available. Run interactive setup or use --provider NAME.",
    );
  const selected = await choose(providers, mode);
  if (!selected || !providers.includes(selected))
    throw new Error("Choose an Anthropic provider from the list.");
  return selected;
}

export async function setupSharedClaude(
  setup: SharedClaudeSetup,
  onMessage?: (message: string) => void,
): Promise<EnableResult> {
  using _lock = lockGatewaySetup();
  const previous = loadGatewayState();
  const current = previous.claudeRouting;
  const legacy = previous.desktopSubscription;
  const port = gatewayPort(previous);
  const store = setup.store ?? desktopTokenStore;
  const desktopAvailable = Boolean(claudeDesktopAppData());
  if (setup.desktopOnly && !desktopAvailable)
    throw new Error("Open Claude Desktop once before setting it up with Kimchi.");
  const migration = Boolean(legacy && previous.cliSetup !== "none" && !setup.desktopOnly);
  if (migration && !setup.mode && !setup.chooseMode)
    throw new Error(
      "Choose --mode plan or --mode usage-based to replace the split Claude configuration.",
    );
  const mode =
    setup.mode ??
    current?.mode ??
    (setup.renew ? "plan" : undefined) ??
    (migration ? await setup.chooseMode?.("plan") : legacy ? "plan" : await setup.chooseMode?.()) ??
    "usage-based";
  if (setup.desktopOnly && current?.clients.code && current.mode !== mode)
    throw new Error("Use kimchi bridge setup to change the shared Claude mode.");
  if (
    setup.desktopOnly &&
    current?.clients.code &&
    setup.provider !== undefined &&
    setup.provider.trim() !== current.provider
  )
    throw new Error("Use kimchi bridge setup to change the shared Claude provider.");
  if (mode === "usage-based" && setup.renew) throw new Error("--reauthorize requires --mode plan.");
  if (setup.provider !== undefined && !setup.provider.trim())
    throw new Error("Choose an Anthropic provider with --provider NAME.");
  if (mode === "plan" && !setup.acquire && !setup.store)
    throw new Error("Claude plan setup requires macOS and Claude Code.");

  // Check an explicit override before refreshing any credential or fetching the catalog.
  const override = process.env.KIMCHI_BASE_URL !== undefined ? sharedClaudeUpstream("") : undefined;
  const kimchi = await sharedKimchiAuth();
  const upstream = override ?? sharedClaudeUpstream(kimchi.apiUrl, current?.upstream);
  if (
    setup.desktopOnly &&
    current?.clients.code &&
    (current.upstream !== upstream ||
      (current.kimchiIdentity && current.kimchiIdentity !== kimchi.identity))
  )
    throw new Error("Use kimchi bridge setup to change the shared Claude gateway or account.");
  const localKey =
    current?.localKey ?? `${CLAUDE_LOCAL_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
  const plan = current?.mode === "plan" ? current : undefined;
  const bindingChanged = Boolean(
    plan && (plan.kimchiIdentity !== kimchi.identity || plan.upstream !== upstream),
  );
  const legacyTargetChanged = Boolean(legacy && upstream !== DESKTOP_OAUTH_UPSTREAM);
  const legacySso =
    legacy && kimchi.auth.kind === "sso" ? loadCredential(desktopSsoPath()) : undefined;
  const legacyIdentity =
    legacySso && `sso:${legacySso.region}:${legacySso.orgId}:${legacySso.actorId ?? ""}`;
  const oldId = planCredentialId(previous);
  const files = snapshotFiles();
  const clients = { code: !setup.desktopOnly || Boolean(current?.clients.code), desktop: false };
  let routing: ClaudeRouting;
  let claudeModels: GatewayModel[];
  let usageModels: GatewayModel[] | undefined;
  let subscriptionAvailable = false;
  let stagedId: string | undefined;
  let verification: string | undefined;
  let restarting = false;
  try {
    usageModels = await fetchModels(upstream, sharedUsageHeaders(kimchi.auth));
    subscriptionAvailable = !setup.desktopOnly && hasUsableChatGPTLogin();
    if (mode === "plan") {
      if (kimchi.auth.kind === "api-key" && !isKimchiKey(kimchi.auth.key))
        throw new Error("Claude plan setup requires a saved Kimchi API key or Kimchi SSO sign-in.");
      const provider =
        setup.provider?.trim() ??
        (bindingChanged && !setup.renew ? undefined : plan?.provider) ??
        (legacy && !legacyTargetChanged ? DESKTOP_OAUTH_PROVIDER : undefined) ??
        (await discoverClaudeProvider(usageModels, mode, setup.chooseProvider));
      if (!provider)
        throw new Error(
          "No Anthropic provider with active Claude models was found for plan setup.",
        );
      const reusable = plan
        ? !bindingChanged && provider === plan.provider
        : !legacyTargetChanged &&
          legacyIdentity === kimchi.identity &&
          provider === DESKTOP_OAUTH_PROVIDER;
      if ((setup.renew || !reusable) && current?.clients.code)
        onMessage?.(
          "Claude Code and Claude Desktop will use the replacement Claude authorization.",
        );
      const prepared = await prepareDesktopSubscription({
        previous: reusable ? (plan ?? legacy) : undefined,
        renew: Boolean(setup.renew),
        kimchiAuth: kimchi.auth,
        route: { upstream, provider, localKey },
        store,
        acquire:
          setup.acquire ??
          (async () => {
            throw new Error(
              "Open a terminal with Claude Code installed to authorize the Claude plan.",
            );
          }),
      });
      if (!prepared) throw new Error("Claude plan setup did not complete.");
      const { models, credentialId } = prepared;
      if (credentialId !== oldId) stagedId = credentialId;
      claudeModels = combinedClaudeModels(models, usageModels);
      const hidden = hiddenModelSlugs(claudeModels);
      const primary = models.find(({ id }) => !hidden.has(id));
      if (!primary) throw new Error("The selected Anthropic provider has no active Claude models.");
      const shouldVerify = await setup.verify?.(mode);
      const movingPlan = Boolean(plan && plan.upstream !== upstream) || legacyTargetChanged;
      if (movingPlan && !shouldVerify)
        throw new Error(
          "A live inference check is required to move a saved Claude plan to another gateway.",
        );
      verification = "Claude plan inference unverified (live check skipped).";
      if (shouldVerify) {
        const probe = new Request(`http://127.0.0.1:${port}/anthropic/v1/messages`, {
          method: "POST",
          headers: { authorization: `Bearer ${localKey}`, "anthropic-version": "2023-06-01" },
          body: JSON.stringify({
            model: primary.id,
            max_tokens: 8,
            messages: [{ role: "user", content: "Reply OK." }],
          }),
          signal: AbortSignal.timeout(15_000),
        });
        const response = await desktopOAuthHandler(
          {
            localKey,
            subscriptionToken: () => store.get(credentialId),
            kimchiAuth: async () => kimchi.auth,
          },
          models,
          upstream,
          undefined,
          provider,
        )(probe);
        await response.body?.cancel().catch(() => {});
        if (response.status === 429 && !movingPlan)
          verification = "Claude plan inference unverified (HTTP 429).";
        else if (!response.ok)
          throw new Error(
            `Claude plan check returned HTTP ${response.status}. The previous setup was kept.`,
          );
        else verification = "Claude plan inference verified.";
      }
      routing = {
        mode,
        upstream,
        localKey,
        clients,
        provider,
        credentialId,
        models: toRoutingModels(claudeModels),
        providerModelIds: models.map(({ id }) => id),
        kimchiIdentity: kimchi.identity,
      };
    } else {
      const provider =
        setup.provider?.trim() ??
        (current?.mode === mode &&
        current.upstream === upstream &&
        current.kimchiIdentity === kimchi.identity
          ? current.provider
          : undefined) ??
        (setup.desktopOnly && current?.clients.code
          ? undefined
          : await discoverClaudeProvider(usageModels, mode, setup.chooseProvider));
      if (provider) {
        const models = await fetchDesktopOAuthModels(kimchi.auth, upstream, false, provider);
        claudeModels = combinedClaudeModels(models, usageModels);
        routing = {
          mode,
          upstream,
          localKey,
          clients,
          provider,
          models: toRoutingModels(claudeModels),
          providerModelIds: models.map(({ id }) => id),
          kimchiIdentity: kimchi.identity,
        };
        const hidden = hiddenModelSlugs(claudeModels);
        const active = models.find(({ id }) => !hidden.has(id));
        if (!active)
          throw new Error("The selected Anthropic provider has no active Claude models.");
        verification = "Claude API-key inference unverified (live check skipped).";
        if (await setup.verify?.(mode)) {
          const url = new URL(`http://127.0.0.1:${port}${ANTHROPIC_MESSAGES_PATH}`);
          const response = await sharedClaudeRoute(
            new Request(url, {
              method: "POST",
              headers: { "anthropic-version": "2023-06-01", "content-type": "application/json" },
              body: JSON.stringify({
                model: active.id,
                max_tokens: 8,
                messages: [{ role: "user", content: "Reply OK." }],
              }),
              signal: AbortSignal.timeout(15_000),
            }),
            url,
            routing,
            desktopSubscriptionRoute(store),
          );
          await response.body?.cancel().catch(() => {});
          if (!response.ok)
            throw new Error(
              `Claude API-key check returned HTTP ${response.status}. The previous setup was kept.`,
            );
          verification = "Claude API-key inference verified.";
        }
      } else {
        claudeModels = usageModels;
        routing = { mode, upstream, localKey, clients, models: toRoutingModels(claudeModels) };
      }
    }
    const hidden = hiddenModelSlugs(claudeModels);
    const activeModels = claudeModels.filter(({ slug }) => !hidden.has(slug));
    if (!activeModels.length)
      throw new Error("The selected gateway has no active models for Claude.");
    const base = desktopBaseUrl(port, undefined);
    files.capture(gatewayStatePath());
    if (process.env.KIMCHI_BRIDGE_DAEMON !== "0") {
      const active = await health(port);
      if (active.ok && !active.sharedClaude) {
        restarting = true;
        await stopOldGateway(port);
      }
    }
    const snapshots = { ...previous.previous };
    const wrote = { ...previous.wrote };
    if (!setup.desktopOnly && usageModels) {
      const codexCatalog = buildCodexCatalog(usageModels, subscriptionAvailable);
      if (!codexCatalog.models.length)
        throw new Error("the gateway model list has no models usable with the saved sign-in");
      files.capture(claudeSettingsPath());
      const claude = writeClaudeConfig(
        base,
        localKey,
        sharedClaudeModelEnv(activeModels, mode),
        activeModels,
        wrote.claude,
        snapshots.claude,
        wrote.picker,
      );
      snapshots.claude = { ...claude.previous, ...snapshots.claude };
      if (snapshots.picker === undefined) snapshots.picker = claude.pickerPrevious;
      wrote.claude = claude.wrote;
      if (claude.pickerWrote) wrote.picker = claude.pickerWrote;
      if (!loadCredential() && kimchi.auth.kind === "sso") {
        // Codex keeps using its existing refreshable gateway sign-in.
        const seed = loadCredential(sharedSsoPath());
        if (seed) {
          files.capture(credentialPath());
          saveCredential(seed);
        }
      }
      files.capture(codexConfigPath());
      files.capture(codexCatalogPath());
      const codex = new CodexInstallation().apply({
        baseUrl: `http://127.0.0.1:${port}/openai/v1`,
        bearer: PROXY_PLACEHOLDER,
        modelSlug: resolveMainModel(
          usageModels.filter((model) => codexCatalog.routes[model.slug] !== undefined),
        ).slug,
        models: usageModels,
        subscriptionAvailable,
      });
      if (snapshots.codexTopLevel === undefined) snapshots.codexTopLevel = codex.topLevel ?? [];
    }
    if (desktopAvailable) {
      const original = desktopShowsOwnEntry() ? snapshots.claudeDesktop : undefined;
      const snapshot = writeClaudeDesktopConfig(
        base,
        claudeModels,
        { name: DESKTOP_LIBRARY_ENTRY, apiKey: localKey },
        files.capture,
        true,
      );
      if (snapshot) {
        snapshots.claudeDesktop = original ?? snapshot;
        clients.desktop = true;
      } else if (setup.desktopOnly || current?.clients.desktop || legacy) {
        throw new Error("The selected gateway has no available models for Claude Desktop.");
      }
    }
    const next: GatewayState = {
      ...previous,
      enabled: true,
      mode: "proxy",
      port,
      claudeRouting: routing,
      organizationId: kimchi.auth.kind === "sso" ? kimchi.auth.organizationId : undefined,
      desktopSubscription: undefined,
      previous: snapshots,
      wrote,
      cliSetup: setup.desktopOnly
        ? previous.enabled && previous.cliSetup !== "none"
          ? "preserve"
          : "none"
        : undefined,
    };
    if (restarting) delete next.pid;
    saveGatewayState(next);
    restarting = true;
    const running = await startEnabledGateway(next);
    restarting = false;
    if (oldId && oldId !== planCredentialId(next))
      await store
        .remove(oldId)
        .catch(() =>
          onMessage?.("The previous Claude token could not be removed from macOS Keychain."),
        );
    if (verification) onMessage?.(verification);
    const enrolled = [clients.code && "Claude Code", clients.desktop && "Claude Desktop"]
      .filter(Boolean)
      .join(" and ");
    onMessage?.(`Claude ${mode} mode configured for ${enrolled} through ${upstream}.`);
    if (clients.desktop) onMessage?.("Quit and reopen Claude Desktop to load the configuration.");
    return { mode: "proxy", port: loadGatewayState().port ?? port, ...running };
  } catch (error) {
    try {
      files.restore();
    } finally {
      if (stagedId) await store.remove(stagedId).catch(() => {});
      if (restarting && previous.enabled) await startEnabledGateway(previous).catch(() => {});
    }
    throw error;
  }
}

export async function setupClaudeDesktop(
  setup: DesktopSetup,
  onMessage?: (message: string) => void,
): Promise<void> {
  using _lock = lockGatewaySetup();
  const previous = loadGatewayState();
  const port = gatewayPort(previous);
  const change = await configureDesktop(previous, port, undefined, setup);
  if (!change?.subscription) throw new Error("Claude Desktop subscription setup did not complete.");
  const state: GatewayState = {
    ...previous,
    enabled: true,
    mode: "proxy",
    port,
    cliSetup: previous.enabled && previous.cliSetup !== "none" ? "preserve" : "none",
    desktopSubscription: change.subscription,
    previous: { ...previous.previous, claudeDesktop: change.original },
  };
  await saveDesktopSetup(state, previous, change, setup.store, onMessage);
  await startEnabledGateway(state);
  reportDesktopSetup(change.subscription, onMessage);
}

/**
 * Route the CLIs through the Kimchi gateway via the local proxy, for every
 * sign-in: an OAuth credential (adopting Kimchi's own saved login into the
 * shared credential store when only that exists) or Kimchi's API key. The
 * proxy tags each model request so the backend can price it from its bill.
 */
/**
 * Configure the harnesses that carry their own picker, without touching the
 * shared Claude routing. An enable that finds a recorded claudeRouting calls
 * this instead of the full enable, so a client added after the shared setup
 * still gets wired.
 *
 * Every harness is best-effort here: one harness's failure must not leave the
 * others unwired, and a harness that is not installed is skipped rather than
 * failing the enable.
 */
async function reconcileHarnesses(
  state: GatewayState,
  onMessage?: (message: string) => void,
): Promise<void> {
  const credential = loadCredential();
  const port = gatewayPort(state);
  let llmBase: string;
  let modelHeaders: Record<string, string>;
  if (credential) {
    modelHeaders = gatewayHeaders(credential);
    llmBase = endpointsForCredential(credential).llmBaseUrl;
  } else {
    const saved = kimchiSignIn();
    if (!saved.token) return;
    const base = llmBaseFor(saved.apiUrl);
    if (!base) return;
    modelHeaders = keyHeaders(saved);
    llmBase = base;
  }
  let ompChatGPT: boolean | undefined;
  try {
    ompChatGPT = await ompHasChatGPTAuthorization();
  } catch {
    ompChatGPT = undefined;
  }
  // The subscription route needs a credential the gateway can serve, and each
  // harness authenticates its own ChatGPT login.
  let subscriptionBase = false;
  if (credential) {
    subscriptionBase = Boolean(credential.orgId && bearerToken(credential));
  } else {
    subscriptionBase = Boolean(kimchiSignIn().token);
    if (kimchiSignIn().organizationId) {
      const auth = await sharedKimchiAuth().catch(() => undefined);
      subscriptionBase = auth?.auth.kind === "sso";
    }
  }
  let models: GatewayModel[];
  try {
    models = await fetchModels(llmBase, modelHeaders);
  } catch {
    return;
  }
  const ompFeed = models.filter((model) =>
    chatgptFeedModelUsable(model, subscriptionBase && ompChatGPT === true),
  );
  const ompSnapshot = await configureOmpGateway(
    {
      baseUrl: `http://127.0.0.1:${port}/openai/v1`,
      models: ompFeed,
      previous: state.enabled ? state.previous?.omp : undefined,
      chatGPTAvailable: ompChatGPT,
    },
    onMessage,
  );
  if (ompSnapshot) {
    // The snapshot is what disable restores, so it has to survive this enable.
    const current = loadGatewayState();
    saveGatewayState({ ...current, previous: { ...current.previous, omp: ompSnapshot } });
  }
}

export async function enable(
  signIn: SignIn,
  onMessage?: (message: string) => void,
  kimchiCredentialPath?: string | null,
  desktopSetup?: DesktopSetup,
): Promise<EnableResult> {
  using _lock = lockGatewaySetup();
  const previousState = loadGatewayState();
  if (previousState.claudeRouting) {
    // The shared Claude setup owns the routing, so the full enable would
    // overwrite it. What an enable still has to do is configure the harnesses
    // that carry their own picker: a host that ran the shared setup before a
    // client existed (OMP) never wired it, and every later enable took this
    // same branch, so the client stayed unwired for good.
    await reconcileHarnesses(previousState, onMessage);
    const running = await startEnabledGateway(previousState);
    return { mode: "proxy", port: loadGatewayState().port, ...running };
  }
  // A stored credential exists (or can be adopted from Kimchi's) for OAuth
  // sign-ins; both carry an organization for the routing header.
  if (!loadCredential() && kimchiCredentialPath !== null) {
    const adopted = seedFromKimchi(kimchiCredentialPath);
    if (adopted && adopted.orgId) saveCredential(adopted);
  }
  const credential = loadCredential();
  const port = gatewayPort(previousState);

  let modelHeaders: Record<string, string>;
  let llmBase: string;
  // Each harness the gateway wires onto its Responses surface presents its own ChatGPT
  // login — Codex CLI reads its auth.json, OMP holds its own OAuth store — and a
  // chatgpt-routed row authenticates only through the harness's own login. A harness added
  // later brings its own probe to this table and reads its gate the same way.
  let ompChatGPT: boolean | undefined;
  try {
    ompChatGPT = await ompHasChatGPTAuthorization();
  } catch {
    ompChatGPT = undefined;
  }
  const chatGPTLogins: Record<ChatGPTHarness, () => boolean> = {
    codex: () => hasUsableChatGPTLogin(),
    omp: () => ompChatGPT === true,
  };
  let subscriptionBase = false;
  if (credential) {
    modelHeaders = gatewayHeaders(credential);
    llmBase = endpointsForCredential(credential).llmBaseUrl;
    subscriptionBase = Boolean(credential.orgId && bearerToken(credential));
  } else {
    if (!signIn.token) throw new Error("run kimchi-bridge login before enabling the gateway");
    // The proxy reads Kimchi's saved sign-in; a key only in KIMCHI_API_KEY never reaches the daemon.
    const saved = kimchiSignIn();
    if (!saved.token)
      throw new Error(
        "the gateway proxy needs a saved sign-in: sign in to Kimchi, or run kimchi-bridge login",
      );
    const base = llmBaseFor(saved.apiUrl);
    if (!base)
      throw new Error(
        "the gateway redirect needs a us/eu Kimchi sign-in, or KIMCHI_BASE_URL for a custom gateway",
      );
    modelHeaders = keyHeaders(saved);
    llmBase = base;
    // An org-bound SSO sign-in serves the subscription route through the fresh bearer the proxy
    // resolves per call, so the pickers advertise those models only when that resolution can
    // succeed here — a login that cannot be refreshed would otherwise list models every request
    // refuses. An org-less API key serves the route directly in X-API-Key.
    subscriptionBase = Boolean(saved.token);
    if (saved.organizationId) {
      const auth = await sharedKimchiAuth().catch(() => undefined);
      subscriptionBase = auth?.auth.kind === "sso";
      if (!subscriptionBase)
        onMessage?.(
          "The Kimchi SSO sign-in could not be used for subscription models; sign in to Kimchi again and rerun setup.",
        );
    }
  }
  const subscriptionAvailable = (harness: ChatGPTHarness): boolean =>
    subscriptionBase && chatGPTLogins[harness]();

  // Fetch the model list first: a failure leaves nothing written.
  const models = await fetchModels(llmBase, modelHeaders);
  const codexCatalog = buildCodexCatalog(models, subscriptionAvailable("codex"));
  if (!codexCatalog.models.length)
    throw new Error("the gateway model list has no models usable with the saved sign-in");
  const claude = writeClaudeConfig(
    `http://127.0.0.1:${port}/anthropic`,
    PROXY_PLACEHOLDER,
    claudeModelEnv(models),
    models,
    previousState.wrote?.claude,
    previousState.enabled ? previousState.previous?.claude : undefined,
    previousState.wrote?.picker,
  );
  const codexPrevious = new CodexInstallation().apply({
    baseUrl: `http://127.0.0.1:${port}/openai/v1`,
    bearer: PROXY_PLACEHOLDER,
    modelSlug: resolveMainModel(
      models.filter((model) => codexCatalog.routes[model.slug] !== undefined),
    ).slug,
    models,
    subscriptionAvailable: subscriptionAvailable("codex"),
  });
  // OMP's picker mirrors the gateway feed: chatgpt-provider rows need OMP's own subscription
  // login, exactly as the Codex catalogue decides for Codex CLI's.
  const ompFeed = models.filter((model) =>
    chatgptFeedModelUsable(model, subscriptionAvailable("omp")),
  );
  const ompSnapshot = await configureOmpGateway(
    {
      baseUrl: `http://127.0.0.1:${port}/openai/v1`,
      models: ompFeed,
      previous: previousState.enabled ? previousState.previous?.omp : undefined,
      chatGPTAvailable: ompChatGPT,
    },
    onMessage,
  );
  // Desktop setup is best-effort while wiring the CLIs. An authorization failure leaves the existing profile.
  let desktop: DesktopChange | undefined;
  try {
    desktop = await configureDesktop(
      previousState,
      port,
      models,
      llmBase === DESKTOP_OAUTH_UPSTREAM ? desktopSetup : undefined,
    );
  } catch (error) {
    onMessage?.(`Desktop setup failed: ${(error as Error).message}`);
  }

  const state: GatewayState = {
    ...previousState,
    enabled: true,
    mode: "proxy",
    port,
    cliSetup: undefined,
    desktopSubscription: desktop?.subscription ?? previousState.desktopSubscription,
    // The feed's subscription-routable slugs: the proxy's route classification, independent of
    // any harness's login state.
    subscriptionModels: models
      .filter(
        (model) =>
          model.provider === CHATGPT_FEED_PROVIDER && model.slug !== UNSUPPORTED_SUBSCRIPTION_MODEL,
      )
      .map((model) => model.slug),
    // What this enable left in the settings, so a later one replaces only its own choice.
    wrote: {
      ...previousState.wrote,
      claude: claude.wrote,
      ...(claude.pickerWrote ? { picker: claude.pickerWrote } : {}),
    },
    // Re-enabling over our own settings (a direct-mode upgrade) keeps the user's
    // original values, so disable still restores what they had before.
    previous:
      previousState.enabled && previousState.previous
        ? {
            ...previousState.previous,
            // A key this version added still goes back to what it was before this enable.
            claude: { ...claude.previous, ...previousState.previous.claude },
            // The first snapshot stands for the picker too: a re-enable would
            // overwrite it with our own rows and disable could not restore theirs.
            picker:
              previousState.previous.picker !== undefined
                ? previousState.previous.picker
                : claude.pickerPrevious,
            ...(desktop ? { claudeDesktop: desktop.original } : {}),
          }
        : {
            claude: claude.previous,
            picker: claude.pickerPrevious,
            ...(codexPrevious.topLevel ? { codexTopLevel: codexPrevious.topLevel } : {}),
            ...(desktop ? { claudeDesktop: desktop.original } : {}),
          },
  };
  if (ompSnapshot) state.previous = { ...state.previous, omp: ompSnapshot };
  await saveDesktopSetup(state, previousState, desktop, desktopSetup?.store, onMessage);
  const running = await startEnabledGateway(state);
  onMessage?.(`Gateway enabled through the local proxy (127.0.0.1:${port}).`);
  onMessage?.(
    "Claude Code and Codex now send their model requests through Kimchi; the /model picker lists them all.",
  );
  if (ompSnapshot)
    onMessage?.("OMP lists the organization's gateway models under openai-codex, `auto` included.");
  if (desktop?.subscription) reportDesktopSetup(desktop.subscription, onMessage);
  else if (desktop)
    onMessage?.(
      "Claude Desktop is configured for the same proxy; restart the Claude app to switch it over.",
    );
  onMessage?.("Revert anytime with: kimchi-bridge gateway disable");
  return { mode: "proxy", port, ...running };
}

export async function disable(
  onMessage?: (message: string) => void,
  store = desktopTokenStore,
): Promise<void> {
  using _lock = lockGatewaySetup();
  const state = loadGatewayState();
  if (state.cliSetup !== "none") {
    restoreClaudeConfig(state.previous?.claude);
    restoreClaudePicker(state.previous?.picker);
    new CodexInstallation().restore({ topLevel: state.previous?.codexTopLevel });
  }
  if (state.previous?.omp) {
    // OMP is not a CLI: a desktop-only setup (cliSetup "none") leaves the CLI
    // settings alone, but an OMP wiring is still ours to undo. Skipping it
    // would leave OMP pointing at a dead proxy after a disable.
    // One unreadable OMP config must not stop the teardown: the proxy would keep running and
    // the gateway state stay half-cleared. The wiring can be retried after fixing the cause.
    try {
      new OmpInstallation().restore(state.previous.omp);
    } catch (error) {
      onMessage?.(
        `OMP was not restored: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (state.previous?.claudeDesktop) {
    restoreClaudeDesktopConfig(state.previous.claudeDesktop);
    onMessage?.("Restart the Claude app to load its previous configuration.");
  }
  stop();
  // The bridge owns no model keys anymore once its wiring is restored.
  saveGatewayState({
    ...state,
    enabled: false,
    cliSetup: undefined,
    previous: undefined,
    wrote: undefined,
    desktopSubscription: undefined,
    subscriptionModels: undefined,
    claudeRouting: undefined,
  });
  for (const path of [desktopSsoPath(), sharedSsoPath()]) {
    try {
      deleteCredential(path);
    } catch {
      onMessage?.("A bridge copy of the Kimchi SSO sign-in could not be removed.");
    }
  }
  const id = planCredentialId(state);
  if (id)
    await store.remove(id).catch(() => {
      onMessage?.("The Desktop subscription token could not be removed from macOS Keychain.");
    });
  onMessage?.("Gateway disabled. Claude Code and Codex use their own providers again.");
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

export interface GatewayStatus {
  enabled: boolean;
  mode?: GatewayMode;
  port?: number;
  pid?: number;
  running: boolean;
  region?: string;
  organizationId?: string;
  claude?: {
    mode: ClaudeMode;
    upstream: string;
    clients: ClaudeRouting["clients"];
    reauthorizationNeeded?: boolean;
  };
}

export async function status(store = desktopTokenStore): Promise<GatewayStatus> {
  const state = loadGatewayState();
  const port = state.mode === "direct" ? undefined : gatewayPort(state);
  const probe = port === undefined ? undefined : await health(port);
  const routing = state.claudeRouting;
  const claude = routing && {
    mode: routing.mode,
    upstream: routing.upstream,
    clients: routing.clients,
    ...(routing.mode === "plan"
      ? {
          reauthorizationNeeded: !(await store
            .get(routing.credentialId)
            .then((token) => token && isSetupToken(token))
            .catch(() => false)),
        }
      : {}),
  };
  return {
    enabled: state.enabled === true,
    ...(claude ? { claude } : {}),
    mode: state.mode,
    ...(port === undefined ? {} : { port }),
    pid: probe?.pid,
    running: probe?.ok === true,
    region: state.region,
    organizationId: state.organizationId,
  };
}

/** The reporting Config is only used for its account pinning here. */
export type { Config };
