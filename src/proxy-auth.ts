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
  /** Resolves a Kimchi SSO sign-in to a fresh bearer, carried in X-Kimchi-Authorization beside
   * the harness's ChatGPT login on subscription calls. Consulted only when
   * nothing else can serve the subscription route — a key or credential present, the resolver
   * is never called — so ordinary traffic never pays its resolution cost, and the two can
   * never mix on one request. An unresolved sign-in leaves the call refused with guidance. */
  sso?: () => Promise<{ bearer: string; organizationId: string } | undefined>;
}

/**
 * Decides which credential a proxied request carries. A subscription call keeps the incoming ChatGPT login and adds a
 * Kimchi credential beside it, because the login owns `Authorization`; every other call drops that login and uses the
 * saved Kimchi sign-in alone. The gateway serves a request carrying a ChatGPT login only on its chatgpt rows (ADR
 * 0005: subscription traffic never lands on an org-keyed row), so the login must ride only on subscription-routed
 * models and auto — attaching it to an ordinary model would make the gateway refuse the org's own provider for it.
 * Auto can use either route at any time, regardless of the route fixed at setup. The Kimchi credential beside the
 * login is an org-less API key in `X-API-Key`, or an org-bound CAST AI SSO bearer in `X-Kimchi-Authorization` —
 * org-bound bearers travel there because the gateway's subscription provider lookup accepts only a real API key in
 * `X-API-Key`. The SSO bearer is resolved lazily, only for a call that would otherwise take the route.
 */
export async function planProxyAuth(input: ProxyAuthInput): Promise<ProxyAuthPlan> {
  const { credential, signIn } = input;
  if (!credential && !signIn?.token && !input.sso) return { kind: "unauthenticated" };
  const responses = isResponsesPath(input.pathname);
  const auto = responses && input.model === "auto";
  const subscriptionRoute = responses && input.routeFor(input.model) === CODEX_SUBSCRIPTION_ROUTE;
  const chatGPT = responses ? chatGPTAuthorization(input.request) : undefined;
  const key = credential ? undefined : subscriptionKey(signIn);
  const sso =
    credential || key || !(responses && (auto || subscriptionRoute) && chatGPT)
      ? undefined
      : await input.sso?.();
  const usable = key || sso || (credential?.orgId ? bearerToken(credential) : "");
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
        if (sso)
          return {
            Authorization: authorization,
            "X-Kimchi-Authorization": `Bearer ${sso.bearer}`,
            "X-Kimchi-Organization-Id": sso.organizationId,
          };
        return { Authorization: authorization, "X-API-Key": key! };
      }
      const fresh = await ensureFresh();
      // An org-bound CAST AI SSO bearer is not a valid X-API-Key: the gateway's subscription
      // provider lookup accepts only a real key there, while it accepts the bearer beside the
      // login in X-Kimchi-Authorization.
      const refreshed: Record<string, string> = fresh.orgId
        ? {
            Authorization: authorization,
            "X-Kimchi-Authorization": `Bearer ${bearerToken(fresh)}`,
            "X-Kimchi-Organization-Id": fresh.orgId,
          }
        : { Authorization: authorization, "X-API-Key": bearerToken(fresh) };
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
