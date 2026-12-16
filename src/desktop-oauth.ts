import { randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { once } from "node:events";
import {
  isClaudeModel,
  proxyRequest,
  restoreClaudeDesktopConfig,
  writeClaudeDesktopConfig,
} from "./gateway.ts";
import { baseUrl, kimchiSignIn } from "./kimchi.ts";
import { lockSync } from "./platform.ts";
import { inspectRequest, requestModel } from "./request-body.ts";
import { stateRoot } from "./settings.ts";

export const DESKTOP_OAUTH_PROVIDER = "teams-test";
const PROVIDER = DESKTOP_OAUTH_PROVIDER;
const DEFAULT_MODEL = "claude-sonnet-4-6";
const MESSAGES = "/anthropic/v1/messages";
const COUNT_TOKENS = `${MESSAGES}/count_tokens`;
const MODELS = "/anthropic/v1/models";
export const DESKTOP_OAUTH_UPSTREAM = "https://llm.kimchi.dev";
export const DESKTOP_OAUTH_PATH = "/desktop-subscription";
const KIMCHI_KEY_PREFIX = "castai_v1_";
const CLAUDE_TOKEN_PREFIX = "sk-ant-oat";
const TOKEN_CHARACTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
export interface DesktopOAuthModel {
  type: "model";
  id: string;
  display_name: string;
}

interface ProviderModel {
  id?: unknown;
  name?: unknown;
  provider?: unknown;
  provider_name?: unknown;
}
const FORWARDED_HEADERS = [
  "accept",
  "anthropic-beta",
  "anthropic-version",
  "user-agent",
  "x-claude-code-session-id",
];

function failure(status: number, type: string, message: string): Response {
  return Response.json({ type: "error", error: { type, message } }, { status });
}

function validKeyBody(value: string): boolean {
  return value.length > 0 && [...value].every((character) => TOKEN_CHARACTERS.includes(character));
}

export function isKimchiKey(value: string): boolean {
  return value.startsWith(KIMCHI_KEY_PREFIX) && validKeyBody(value.slice(KIMCHI_KEY_PREFIX.length));
}

export function isSetupToken(value: string): boolean {
  if (!value.startsWith(CLAUDE_TOKEN_PREFIX)) return false;
  const separator = value.indexOf("-", CLAUDE_TOKEN_PREFIX.length);
  if (separator <= CLAUDE_TOKEN_PREFIX.length) return false;
  const version = value.slice(CLAUDE_TOKEN_PREFIX.length, separator);
  return (
    [...version].every((character) => character >= "0" && character <= "9") &&
    validKeyBody(value.slice(separator + 1))
  );
}

export function setupTokens(output: string): Set<string> {
  const found = new Set<string>();
  let start = output.indexOf(CLAUDE_TOKEN_PREFIX);
  while (start !== -1) {
    let end = start + CLAUDE_TOKEN_PREFIX.length;
    while (end < output.length && TOKEN_CHARACTERS.includes(output[end])) end++;
    const token = output.slice(start, end);
    if (isSetupToken(token)) found.add(token);
    start = output.indexOf(CLAUDE_TOKEN_PREFIX, end);
  }
  return found;
}

export type DesktopGatewayAuth =
  | { kind: "api-key"; key: string }
  | { kind: "sso"; bearer: string; organizationId: string };

function desktopGatewayHeaders(
  auth: DesktopGatewayAuth,
  withClaudeToken = false,
): Record<string, string> {
  if (auth.kind === "api-key") return { "X-API-Key": auth.key };
  return {
    [withClaudeToken ? "X-Kimchi-Authorization" : "Authorization"]: `Bearer ${auth.bearer}`,
    "X-Kimchi-Organization-Id": auth.organizationId,
  };
}

export async function fetchDesktopOAuthModels(
  auth: DesktopGatewayAuth,
  upstream = DESKTOP_OAUTH_UPSTREAM,
  allowEmpty = false,
  provider = PROVIDER,
): Promise<DesktopOAuthModel[]> {
  const response = await fetch(`${baseUrl(upstream)}/v1/models`, {
    headers: {
      ...desktopGatewayHeaders(auth),
      Accept: "application/json",
      "X-Provider-Name": provider,
    },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Desktop provider catalog returned HTTP ${response.status}.`);
  const catalog = (await response.json()) as { data?: ProviderModel[] } | null;
  if (!Array.isArray(catalog?.data)) throw new Error("Desktop provider catalog is malformed.");
  const models = new Map<string, DesktopOAuthModel>();
  for (const row of catalog.data) {
    if (
      row?.provider_name !== provider ||
      row.provider !== "anthropic" ||
      typeof row.id !== "string" ||
      !isClaudeModel(row.id) ||
      models.has(row.id)
    )
      continue;
    models.set(row.id, {
      type: "model",
      id: row.id,
      display_name: typeof row.name === "string" && row.name.trim() ? row.name : row.id,
    });
  }
  if (models.size === 0 && !allowEmpty)
    throw new Error(`No Claude models were returned for ${provider}.`);
  return [...models.values()].sort(
    (left, right) => Number(right.id === DEFAULT_MODEL) - Number(left.id === DEFAULT_MODEL),
  );
}

export function desktopOAuthHandler(
  credentials: {
    localKey: string;
    subscriptionToken: string | (() => Promise<string | undefined>);
    kimchiAuth: () => Promise<DesktopGatewayAuth | undefined>;
    forwardFallbackHeader?: boolean;
  },
  models: readonly DesktopOAuthModel[],
  upstream = DESKTOP_OAUTH_UPSTREAM,
  onRequest?: (status: number, id: string | null) => void,
  provider = PROVIDER,
): (request: Request) => Promise<Response> {
  const expected = Buffer.from(`Bearer ${credentials.localKey}`);
  const modelsById = new Map(models.map((model) => [model.id, model]));
  return async (request) => {
    const url = new URL(request.url);
    const path = url.pathname.startsWith(`${DESKTOP_OAUTH_PATH}/`)
      ? url.pathname.slice(DESKTOP_OAUTH_PATH.length)
      : url.pathname;
    // Desktop probes this path while launching local sessions.
    if (request.method === "HEAD" && path === "/anthropic/api/hello")
      return new Response(null, { status: 200 });
    const bearer = Buffer.from(request.headers.get("authorization") ?? "");
    if (bearer.length !== expected.length || !timingSafeEqual(bearer, expected))
      return failure(401, "authentication_error", "Desktop gateway credential required.");
    if (request.method === "GET" && path === MODELS)
      return Response.json({
        data: models,
        has_more: false,
        first_id: models[0]?.id,
        last_id: models.at(-1)?.id,
      });
    if (request.method === "GET" && path.startsWith(`${MODELS}/`)) {
      const requested = path.slice(MODELS.length + 1);
      const match = models.find(
        ({ id }) => requested === id || requested === encodeURIComponent(id),
      );
      return match
        ? Response.json(match)
        : failure(404, "not_found_error", `Model is unavailable through ${provider}.`);
    }
    if (request.method !== "POST" || (path !== MESSAGES && path !== COUNT_TOKENS))
      return failure(404, "not_found_error", "Endpoint unavailable in Desktop subscription mode.");

    const { json } = await inspectRequest(request, true);
    const model = requestModel(json);
    if (typeof model !== "string" || !modelsById.has(model))
      return failure(400, "invalid_request_error", `Model is unavailable through ${provider}.`);
    const fallbackModels =
      credentials.forwardFallbackHeader && path === MESSAGES
        ? request.headers.get("x-fallback-models")?.trim()
        : undefined;
    const body: Record<string, unknown> = { ...(json as Record<string, unknown>) };
    // The request header is the only way to opt in to gateway-managed fallback.
    for (const field of ["models", "fallbacks", "extra_headers", "tags", "provider"])
      delete body[field];
    if (!fallbackModels) body.provider = { allow_fallbacks: false };
    const headers = new Headers({ "content-type": "application/json" });
    for (const name of FORWARDED_HEADERS) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }

    try {
      const token =
        typeof credentials.subscriptionToken === "string"
          ? credentials.subscriptionToken
          : await credentials.subscriptionToken();
      const auth = await credentials.kimchiAuth();
      if (!token || !isSetupToken(token) || !auth)
        return failure(
          401,
          "authentication_error",
          "Desktop subscription unavailable. Run kimchi bridge setup claude-desktop.",
        );
      const outbound = new Request(`${url.origin}${path}?beta=true`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: request.signal,
      });
      const response = await proxyRequest(outbound, upstream, {
        Authorization: `Bearer ${token}`,
        ...desktopGatewayHeaders(auth, true),
        // A provider name filters every entry in the gateway's model chain.
        ...(fallbackModels
          ? { "X-Fallback-Models": fallbackModels }
          : { "X-Provider-Name": provider }),
        "X-Routing-Enabled": "false",
      });
      onRequest?.(response.status, response.headers.get("request-id"));
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel();
        const rejection = fallbackModels
          ? "The gateway rejected the request."
          : `${provider} rejected the request. No fallback was attempted.`;
        return failure(
          response.status,
          "authentication_error",
          `${rejection} To replace the token, run kimchi bridge setup claude-desktop --reauthorize.`,
        );
      }
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        return failure(
          502,
          "api_error",
          "Desktop subscription gateway returned an unexpected redirect.",
        );
      }
      return response;
    } catch {
      return failure(502, "api_error", "Desktop subscription gateway request failed.");
    }
  };
}

export async function runDesktopOAuth(
  token: string,
  log: (message: string) => void,
): Promise<void> {
  if (!isSetupToken(token))
    throw new Error("Provide a Claude subscription token from claude setup-token on stdin.");
  const signIn = kimchiSignIn();
  const localKey = randomBytes(32).toString("base64url");
  const kimchiKey = signIn.token ?? "";
  if (!isKimchiKey(kimchiKey))
    throw new Error("The foreground Desktop test requires a saved Kimchi API key.");
  const auth = { kind: "api-key", key: kimchiKey } as const;
  const models = await fetchDesktopOAuthModels(auth);
  const fetch = desktopOAuthHandler(
    { localKey, subscriptionToken: token, kimchiAuth: async () => auth },
    models,
    DESKTOP_OAUTH_UPSTREAM,
    (status, id) => log(`Desktop ${PROVIDER}: HTTP ${status}${id ? `, request ${id}` : ""}`),
  );
  const lock = lockSync(join(stateRoot(), "desktop-oauth.lock"));
  if (!lock) throw new Error("A Desktop OAuth listener is already running.");
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    await using server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 255, fetch });
    const previous = writeClaudeDesktopConfig(
      `http://127.0.0.1:${server.port}/anthropic`,
      models.map(({ id }) => ({ slug: id })),
      { name: "Kimchi Desktop OAuth", apiKey: localKey },
    );
    if (!previous) throw new Error("Claude Desktop is unavailable.");
    try {
      log(`Desktop OAuth listening on 127.0.0.1:${server.port}; provider ${PROVIDER}.`);
      log(`Loaded ${models.length} Claude models from ${PROVIDER}.`);
      log("Quit and reopen Claude Desktop. Stop this process to restore the previous profile.");
      if (!shutdown.signal.aborted) await once(shutdown.signal, "abort");
    } finally {
      restoreClaudeDesktopConfig(previous);
    }
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    lock.close();
  }
}
