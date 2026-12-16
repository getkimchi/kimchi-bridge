import { expect, test } from "bun:test";
import { desktopOAuthHandler, fetchDesktopOAuthModels } from "../src/desktop-oauth.ts";

const kimchiApiAuth = { kind: "api-key" as const, key: "castai_v1_test-key" };
const credentials = {
  localKey: "local-desktop-key",
  subscriptionToken: "sk-ant-oat01-test-subscription",
  kimchiAuth: async () => kimchiApiAuth,
};
const models = [
  { type: "model" as const, id: "claude-sonnet-4-6", display_name: "Claude Sonnet 4.6" },
  { type: "model" as const, id: "claude-opus-5", display_name: "Claude Opus 5" },
];

function request(model = "claude-sonnet-4-6", localKey = credentials.localKey): Request {
  return new Request("http://127.0.0.1/anthropic/v1/messages", {
    method: "POST",
    headers: {
      authorization: `Bearer ${localKey}`,
      "anthropic-version": "2023-06-01",
      "x-api-key": "client-key",
      "x-provider-name": "anthropic-desktop-usagebased",
      "x-fallback-models": "claude-opus-4-6",
      "x-kimchi-authorization": "Bearer client-override",
    },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: "hello" }],
      models: ["claude-opus-4-6"],
      fallbacks: [{ model: "claude-opus-4-6" }],
      extra_headers: { "X-Provider-Name": "anthropic-desktop-usagebased" },
      provider: { allow_fallbacks: true },
    }),
  });
}

test("Desktop OAuth pins one provider, disables fallbacks, and returns an OAuth rejection without retry", async () => {
  const calls: { path: string; headers: Headers; body: unknown }[] = [];
  await using upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      calls.push({ path: new URL(req.url).pathname, headers: req.headers, body: await req.json() });
      return Response.json({ error: "expired upstream token" }, { status: 401 });
    },
  });
  const handle = desktopOAuthHandler(credentials, models, upstream.url.href);
  expect((await handle(request("claude-sonnet-4-6", "wrong-local-key"))).status).toBe(401);
  expect((await handle(request("claude-opus-4-6"))).status).toBe(400);
  expect(calls).toHaveLength(0);

  const response = await handle(request());
  expect(response.status).toBe(401);
  expect(await response.text()).toContain("teams-test rejected the request");
  expect(calls).toHaveLength(1);
  const [attempt] = calls;
  expect(attempt.path).toBe("/anthropic/v1/messages");
  expect(attempt.headers.get("authorization")).toBe(`Bearer ${credentials.subscriptionToken}`);
  expect(attempt.headers.get("x-api-key")).toBe(kimchiApiAuth.key);
  expect(attempt.headers.get("x-provider-name")).toBe("teams-test");
  expect(attempt.headers.get("x-routing-enabled")).toBe("false");
  expect(attempt.headers.has("x-fallback-models")).toBe(false);
  expect(attempt.headers.has("x-kimchi-authorization")).toBe(false);
  expect(attempt.body).toEqual({
    model: "claude-sonnet-4-6",
    messages: [{ role: "user", content: "hello" }],
    provider: { allow_fallbacks: false },
  });
});

test("Desktop OAuth serves model discovery locally", async () => {
  const handle = desktopOAuthHandler(credentials, models, "http://127.0.0.1:1");
  const modelRequest = new Request("http://localhost/anthropic/v1/models", {
    headers: { authorization: `Bearer ${credentials.localKey}` },
  });
  const response = await handle(modelRequest);
  expect(response.status).toBe(200);
  expect((await response.json()).data).toEqual(models);
  const detail = await handle(new Request(`${modelRequest.url}/claude-opus-5`, modelRequest));
  expect(detail.status).toBe(200);
  expect(await detail.json()).toEqual(models[1]);
});

test("Desktop OAuth returns the pinned provider's streamed response", async () => {
  const stream = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
  await using upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(stream, { headers: { "content-type": "text/event-stream" } }),
  });
  const response = await desktopOAuthHandler(
    credentials,
    models,
    upstream.url.href,
  )(request("claude-opus-5"));
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  expect(response.headers.get("request-id")).toHaveLength(36);
  expect(await response.text()).toBe(stream);
});

test("Desktop OAuth fetches the provider catalog, filters other models, and keeps Sonnet first", async () => {
  const teams = models.map(({ id, display_name }) => ({
    id,
    name: display_name,
    provider: "anthropic",
    provider_name: "teams-test",
  }));
  let data = [
    { ...teams[0], id: "claude-opus-4-6", provider_name: "anthropic-desktop-usagebased" },
    teams[1],
    ...teams,
    { ...teams[0], id: "auto" },
    { ...teams[0], id: "claude-haiku-4-5", provider: "bedrock" },
  ];
  await using upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      expect(new URL(req.url).pathname).toBe("/v1/models");
      expect(req.headers.get("x-provider-name")).toBe("teams-test");
      expect(req.headers.get("x-api-key")).toBe(kimchiApiAuth.key);
      expect(req.headers.has("authorization")).toBe(false);
      return Response.json({ data });
    },
  });
  expect(await fetchDesktopOAuthModels(kimchiApiAuth, upstream.url.href)).toEqual(models);
  data = [{ ...teams[0], provider_name: "anthropic-desktop-usagebased" }];
  await expect(fetchDesktopOAuthModels(kimchiApiAuth, upstream.url.href)).rejects.toThrow(
    "No Claude models were returned for teams-test",
  );
});

test("shared plan counts tokens with the selected provider and never follows upstream redirects", async () => {
  const calls: string[] = [];
  await using upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req): Response => {
      calls.push(new URL(req.url).pathname);
      expect(req.headers.get("x-provider-name")).toBe("selected-provider");
      expect(req.headers.get("x-kimchi-authorization")).toBe("Bearer kimchi-sso");
      expect(req.headers.get("x-kimchi-organization-id")).toBe("selected-org");
      return Response.redirect(`${upstream.url.origin}/redirected`);
    },
  });
  const handle = desktopOAuthHandler(
    {
      ...credentials,
      kimchiAuth: async () => ({
        kind: "sso",
        bearer: "kimchi-sso",
        organizationId: "selected-org",
      }),
    },
    models,
    upstream.url.href,
    undefined,
    "selected-provider",
  );
  const response = await handle(
    new Request("http://localhost/anthropic/v1/messages/count_tokens", request()),
  );
  expect(response.status).toBe(502);
  expect(calls).toEqual(["/anthropic/v1/messages/count_tokens"]);
});
