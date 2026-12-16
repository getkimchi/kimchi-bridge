import type { SignIn } from "./kimchi.ts";
import { CODEX_SUBSCRIPTION_ROUTE, type CodexRoute } from "./codex.ts";
import {
  bearerToken,
  ensureFresh,
  gatewayHeaders,
  ORGANIZATION_HEADER,
  type OAuthCredential,
} from "./oauth.ts";

export const PROXY_PLACEHOLDER = "kimchi-gateway";
export const RESPONSES_PATH = "/openai/v1/responses";
export const OMP_RESPONSES_PATH = "/openai/v1/codex/responses";
const RESPONSES_PATHS = new Set([RESPONSES_PATH, OMP_RESPONSES_PATH]);

export function isResponsesPath(pathname: string): boolean {
  return RESPONSES_PATHS.has(pathname);
}

export type ProxyAuthPlan =
  | { kind: "unauthenticated" }
  | { kind: "missing-subscription-credentials" }
  | {
      kind: "authenticated";
      subscription: boolean;
      headers(): Promise<Record<string, string>>;
    };

export interface ProxyAuthInput {
  request: Request;
  pathname: string;
  model: unknown;
  routeFor(model: unknown): CodexRoute;
  credential?: OAuthCredential;
  signIn?: SignIn;
  /** A Kimchi SSO sign-in resolved to a fresh bearer, carried in X-Kimchi-Authorization beside
   * the harness's ChatGPT login on subscription calls (ai-enabler #655). The raw saved token
   * never rides that route; an unresolved SSO sign-in leaves subscription calls refused. */
  sso?: { bearer: string; organizationId: string };
}

/**
 * Decides which credential a proxied request carries. A subscription call keeps the incoming ChatGPT login and adds a
 * Kimchi credential beside it, because the login owns `Authorization`; every other call drops that login and uses the
 * saved Kimchi sign-in alone. The gateway serves a request carrying a ChatGPT login only on its chatgpt rows (ADR
 * 0005: subscription traffic never lands on an org-keyed row), so the login must ride only on subscription-routed
 * models and auto — attaching it to an ordinary model would make the gateway refuse the org's own provider for it.
 * Auto can use either route at any time, regardless of the route fixed at setup. The Kimchi credential beside the
 * login is an org-less API key in `X-API-Key`, a CAST AI OAuth bearer in `X-API-Key`, or an org-bound SSO token in
 * `X-Kimchi-Authorization` — the gateway takes that one there because an SSO token is not a valid `X-API-Key`
 * (ai-enabler #655).
 */
export function planProxyAuth(input: ProxyAuthInput): ProxyAuthPlan {
  const { credential, signIn } = input;
  if (!credential && !signIn?.token && !input.sso) return { kind: "unauthenticated" };
  const responses = isResponsesPath(input.pathname);
  const auto = responses && input.model === "auto";
  const subscriptionRoute = responses && input.routeFor(input.model) === CODEX_SUBSCRIPTION_ROUTE;
  const chatGPT = responses ? chatGPTAuthorization(input.request) : undefined;
  const key = credential ? undefined : subscriptionKey(signIn);
  const usable = key || input.sso || (credential?.orgId ? bearerToken(credential) : "");
  const subscription = responses && (auto || subscriptionRoute) && Boolean(chatGPT && usable);
  if (subscriptionRoute && !auto && !subscription)
    return { kind: "missing-subscription-credentials" };
  if (!subscription || !chatGPT)
    return {
      kind: "authenticated",
      subscription: false,
      headers: async () => (credential ? gatewayHeaders(await ensureFresh()) : keyHeaders(signIn!)),
    };
  return {
    kind: "authenticated",
    subscription: true,
    headers: async () => {
      const authorization = chatGPT;
      if (!credential) {
        if (input.sso)
          return {
            Authorization: authorization,
            "X-Kimchi-Authorization": `Bearer ${input.sso.bearer}`,
            "X-Kimchi-Organization-Id": input.sso.organizationId,
          };
        return { Authorization: authorization, "X-API-Key": key! };
      }
      const fresh = await ensureFresh();
      const refreshed: Record<string, string> = {
        Authorization: authorization,
        "X-API-Key": bearerToken(fresh),
      };
      if (fresh.orgId) refreshed[ORGANIZATION_HEADER] = fresh.orgId;
      return refreshed;
    },
  };
}

/** A Kimchi API key may serve subscription calls only when it carries no SSO organization of its own; an org-bound
 * SSO token travels in X-Kimchi-Authorization instead, beside the client's ChatGPT login. */
function subscriptionKey(signIn: SignIn | undefined): string | undefined {
  return signIn?.token && !signIn.organizationId ? signIn.token : undefined;
}

/** The gateway auth for Kimchi's API-key sign-in: its bearer, and its SSO organization when it has one. */
export function keyHeaders(signIn: SignIn): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${signIn.token}`,
  };
  if (signIn.organizationId) headers[ORGANIZATION_HEADER] = signIn.organizationId;
  return headers;
}

/** Codex sends its own placeholder when no ChatGPT login exists, and that must never look like a subscription login. */
function chatGPTAuthorization(request: Request): string | undefined {
  const authorization = request.headers.get("authorization");
  if (!authorization?.startsWith("Bearer ")) return undefined;
  const token = authorization.slice("Bearer ".length);
  if (
    !token ||
    token === PROXY_PLACEHOLDER ||
    [...token].some((character) => character.trim().length === 0)
  )
    return undefined;
  return authorization;
}
