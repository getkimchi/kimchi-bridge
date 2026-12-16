import { expect, test } from "bun:test";
import { inspectRequest, requestModel } from "../src/request-body.ts";
import { planProxyAuth } from "../src/proxy-auth.ts";
import { CODEX_ORDINARY_ROUTE, CODEX_SUBSCRIPTION_ROUTE } from "../src/codex.ts";
import { deleteCredential, saveCredential, type OAuthCredential } from "../src/oauth.ts";

const org = "22222222-2222-4222-8222-222222222222";

const responses = "http://127.0.0.1:8766/openai/v1/responses";
const apiKey = { apiUrl: "https://api.cast.ai", token: "castai_v1_key" };
const ssoSignIn = {
  apiUrl: "https://api.cast.ai",
  token: "sso-access-token",
  organizationId: org,
};
const subscription = () => CODEX_SUBSCRIPTION_ROUTE;
const ordinary = () => CODEX_ORDINARY_ROUTE;

function subscriptionRequest(
  headers: Record<string, string> = {},
  pathname = "/openai/v1/responses",
) {
  return new Request(new URL(pathname, responses), { method: "POST", headers, body: "{}" });
}

test("planProxyAuth rejects a request with no sign-in at all", async () => {
  const plan = await planProxyAuth({
    request: subscriptionRequest(),
    pathname: "/openai/v1/responses",
    model: "gpt-6.1-sol",
    routeFor: subscription,
  });
  expect(plan.kind).toBe("unauthenticated");
});

test("planProxyAuth sends an org-bound SSO sign-in in X-Kimchi-Authorization beside the login", async () => {
  const plan = await planProxyAuth({
    request: subscriptionRequest({ authorization: "Bearer header.payload.signature" }),
    pathname: "/openai/v1/responses",
    model: "gpt-6.1-sol",
    routeFor: subscription,
    signIn: ssoSignIn,
    sso: async () => ({ bearer: "sso-access-token", organizationId: org }),
  });
  expect(plan.kind).toBe("authenticated");
  if (plan.kind !== "authenticated") return;
  expect(plan.subscription).toBe(true);
  expect(await plan.headers()).toEqual({
    Authorization: "Bearer header.payload.signature",
    "X-Kimchi-Authorization": "Bearer sso-access-token",
    "X-Kimchi-Organization-Id": org,
  });
});

test("planProxyAuth refuses a subscription call whose SSO sign-in has no fresh bearer", async () => {
  const plan = await planProxyAuth({
    request: subscriptionRequest({ authorization: "Bearer header.payload.signature" }),
    pathname: "/openai/v1/responses",
    model: "gpt-6.1-sol",
    routeFor: subscription,
    signIn: ssoSignIn,
    sso: async () => undefined,
  });
  expect(plan.kind).toBe("missing-subscription-credentials");
});

test("planProxyAuth keeps an ordinary model under SSO on the saved sign-in alone", async () => {
  const plan = await planProxyAuth({
    request: subscriptionRequest({ authorization: "Bearer header.payload.signature" }),
    pathname: "/openai/v1/responses",
    model: "deepseek-v4",
    routeFor: ordinary,
    signIn: ssoSignIn,
  });
  expect(plan.kind).toBe("authenticated");
  if (plan.kind !== "authenticated") return;
  expect(plan.subscription).toBe(false);
  expect(await plan.headers()).toEqual({
    Authorization: "Bearer sso-access-token",
    "X-CastAi-Organization-Id": org,
  });
});

test("planProxyAuth refuses a subscription call under SSO without a ChatGPT login", async () => {
  const plan = await planProxyAuth({
    request: subscriptionRequest({ authorization: "Bearer kimchi-gateway" }),
    pathname: "/openai/v1/responses",
    model: "gpt-6.1-sol",
    routeFor: subscription,
    signIn: ssoSignIn,
  });
  expect(plan.kind).toBe("missing-subscription-credentials");
});

test("planProxyAuth gives an ordinary model without a ChatGPT login the saved Kimchi key alone", async () => {
  const plan = await planProxyAuth({
    request: subscriptionRequest(),
    pathname: "/openai/v1/responses",
    model: "deepseek-v4",
    routeFor: ordinary,
    signIn: apiKey,
  });
  expect(plan.kind).toBe("authenticated");
  if (plan.kind !== "authenticated") return;
  expect(plan.subscription).toBe(false);
  expect(await plan.headers()).toEqual({
    Authorization: "Bearer castai_v1_key",
  });
});

test("planProxyAuth drops a ChatGPT login for a model the catalogue never listed", async () => {
  // A ChatGPT login bars the org's own rows upstream, so an unlisted model must not carry one.
  const plan = await planProxyAuth({
    request: subscriptionRequest({
      authorization: "Bearer header.payload.signature",
    }),
    pathname: "/openai/v1/responses",
    model: "gpt-6.2-sol",
    routeFor: ordinary,
    signIn: apiKey,
  });
  expect(plan.kind).toBe("authenticated");
  if (plan.kind !== "authenticated") return;
  expect(plan.subscription).toBe(false);
  expect(await plan.headers()).toEqual({
    Authorization: "Bearer castai_v1_key",
  });
});

test("planProxyAuth keeps the ChatGPT login and adds the Kimchi key for a subscription", async () => {
  const plan = await planProxyAuth({
    request: subscriptionRequest({
      authorization: "Bearer header.payload.signature",
      "x-api-key": "client-placeholder",
    }),
    pathname: "/openai/v1/responses",
    model: "gpt-6.1-sol",
    routeFor: subscription,
    signIn: apiKey,
  });
  expect(plan.kind).toBe("authenticated");
  if (plan.kind !== "authenticated") return;
  expect(plan.subscription).toBe(true);
  expect(await plan.headers()).toEqual({
    Authorization: "Bearer header.payload.signature",
    "X-API-Key": "castai_v1_key",
  });
});

test("planProxyAuth keeps the ChatGPT login and carries the org-bound Kimchi bearer in X-Kimchi-Authorization for auto", async () => {
  const credential: OAuthCredential = {
    region: "us",
    tokenUrl: "https://login.kimchi.dev/oauth/token",
    clientId: "c",
    useIdToken: true,
    accessToken: "access",
    idToken: "id-token",
    refreshToken: "refresh",
    expires: Date.now() + 3600_000,
    orgId: org,
    orgName: "Org",
  };
  saveCredential(credential);
  try {
    const plan = await planProxyAuth({
      request: subscriptionRequest({
        authorization: "Bearer header.payload.signature",
      }),
      pathname: "/openai/v1/responses",
      model: "auto",
      routeFor: subscription,
      credential,
    });
    expect(plan.kind).toBe("authenticated");
    if (plan.kind !== "authenticated") return;
    expect(plan.subscription).toBe(true);
    expect(await plan.headers()).toEqual({
      Authorization: "Bearer header.payload.signature",
      "X-Kimchi-Authorization": "Bearer id-token",
      "X-Kimchi-Organization-Id": org,
    });
  } finally {
    deleteCredential();
  }
});

test("planProxyAuth keeps a real ChatGPT login for auto on an ordinary route", async () => {
  const plan = await planProxyAuth({
    request: subscriptionRequest({
      authorization: "Bearer header.payload.signature",
    }),
    pathname: "/openai/v1/responses",
    model: "auto",
    routeFor: ordinary,
    signIn: apiKey,
  });
  expect(plan.kind).toBe("authenticated");
  if (plan.kind !== "authenticated") return;
  expect(plan.subscription).toBe(true);
  expect(await plan.headers()).toEqual({
    Authorization: "Bearer header.payload.signature",
    "X-API-Key": "castai_v1_key",
  });
});

for (const authorization of [undefined, "Bearer kimchi-gateway"])
  test(`planProxyAuth lets auto drop a ChatGPT login after logout (${authorization ?? "no authorization header"})`, async () => {
    const plan = await planProxyAuth({
      request: subscriptionRequest(authorization ? { authorization } : {}),
      pathname: "/openai/v1/responses",
      model: "auto",
      routeFor: subscription,
      signIn: apiKey,
    });
    expect(plan.kind).toBe("authenticated");
    if (plan.kind !== "authenticated") return;
    expect(plan.subscription).toBe(false);
    expect(await plan.headers()).toEqual({
      Authorization: "Bearer castai_v1_key",
    });
  });

test("planProxyAuth accepts both responses API paths for auto and preserves ChatGPT auth", async () => {
  const plan = await planProxyAuth({
    request: subscriptionRequest(
      { authorization: "Bearer header.payload.signature" },
      "/openai/v1/codex/responses",
    ),
    pathname: "/openai/v1/codex/responses",
    model: "auto",
    routeFor: ordinary,
    signIn: apiKey,
  });
  expect(plan.kind).toBe("authenticated");
  if (plan.kind !== "authenticated") return;
  expect(plan.subscription).toBe(true);
  expect(await plan.headers()).toEqual({
    Authorization: "Bearer header.payload.signature",
    "X-API-Key": "castai_v1_key",
  });
});

test("planProxyAuth keeps explicit GPT models strict on OMP's responses path", async () => {
  const plan = await planProxyAuth({
    request: subscriptionRequest(
      { authorization: "Bearer kimchi-gateway" },
      "/openai/v1/codex/responses",
    ),
    pathname: "/openai/v1/codex/responses",
    model: "gpt-6.1-sol",
    routeFor: subscription,
    signIn: apiKey,
  });
  expect(plan.kind).toBe("missing-subscription-credentials");
});

test("planProxyAuth refuses a subscription without a ChatGPT login or a usable Kimchi key", async () => {
  const noLogin = await planProxyAuth({
    request: subscriptionRequest({ authorization: "Bearer kimchi-gateway" }),
    pathname: "/openai/v1/responses",
    model: "gpt-6.1-sol",
    routeFor: subscription,
    signIn: apiKey,
  });
  expect(noLogin.kind).toBe("missing-subscription-credentials");
  const ssoWithoutOrg = await planProxyAuth({
    request: subscriptionRequest({
      authorization: "Bearer header.payload.signature",
    }),
    pathname: "/openai/v1/responses",
    model: "gpt-6.1-sol",
    routeFor: subscription,
    credential: {
      region: "us",
      tokenUrl: "https://login.kimchi.dev/oauth/token",
      clientId: "c",
      useIdToken: true,
      accessToken: "access",
      idToken: "id-token",
      refreshToken: "refresh",
      expires: Date.now() + 3600_000,
      orgId: "",
      orgName: "",
    },
  });
  expect(ssoWithoutOrg.kind).toBe("missing-subscription-credentials");
});

test("planProxyAuth treats a subscription model on another path as an ordinary call", async () => {
  const plan = await planProxyAuth({
    request: new Request("http://127.0.0.1:8766/anthropic/v1/messages", {
      method: "POST",
      headers: { authorization: "Bearer header.payload.signature" },
      body: "{}",
    }),
    pathname: "/anthropic/v1/messages",
    model: "gpt-6.1-sol",
    routeFor: subscription,
    signIn: apiKey,
  });
  expect(plan.kind).toBe("authenticated");
  if (plan.kind !== "authenticated") return;
  expect(plan.subscription).toBe(false);
  expect(await plan.headers()).toEqual({
    Authorization: "Bearer castai_v1_key",
  });
});

test("inspectRequest parses only when asked and never alters the forwarded bytes", async () => {
  const plain = new TextEncoder().encode(JSON.stringify({ model: "m", input: "hi" })).buffer;
  const parsed = await inspectRequest(
    new Request(responses, { method: "POST", body: plain }),
    true,
  );
  expect(requestModel(parsed.json)).toBe("m");
  expect(Buffer.from(parsed.body!)).toEqual(Buffer.from(plain));

  const skipped = await inspectRequest(
    new Request(responses, { method: "POST", body: plain }),
    false,
  );
  expect(skipped.json).toBeUndefined();
  expect(Buffer.from(skipped.body!)).toEqual(Buffer.from(plain));

  const compressed = Buffer.from(await Bun.zstdCompress(Buffer.from(plain)));
  const zstd = await inspectRequest(
    new Request(responses, {
      method: "POST",
      headers: { "content-encoding": "zstd" },
      body: compressed,
    }),
    true,
  );
  expect(requestModel(zstd.json)).toBe("m");
  expect(Buffer.from(zstd.body!)).toEqual(compressed);

  const read = await inspectRequest(new Request(responses, { method: "GET" }), true);
  expect(read).toEqual({ body: undefined });
});
