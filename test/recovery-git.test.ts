import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Recorder, repository, SSH_NEGATIVE_TTL_MS, type Scope } from "../src/work/capture.ts";
import {
  git,
  issueKeys,
  providerId,
  pullRequest,
  reconcileGit,
  saveMeta,
  scmEnvironment,
} from "../src/work/git.ts";
import { noteSideCall, recordTag, sideCalls } from "../src/request-tags.ts";
import { Store } from "../src/work/ledger.ts";
import { parseJson, stableId, str, type IssueKeyParserSource } from "../src/work/protocol.ts";
import {
  claudeUsage,
  openAiUsage,
  recoverContext,
  registerTranscript,
  route,
  saveSourceVersion,
  telemetry,
} from "../src/work/recovery.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean();
});
function fixture(source = "codex") {
  const base = mkdtempSync(join(tmpdir(), "pr-cost-recovery-"));
  const root = join(base, "project");
  mkdirSync(root);
  // Transcript recovery scans the config home for Claude Desktop's 3P
  // profile; keep this machine's real profile out of the fixture store.
  const previousConfig = process.env.KIMCHI_BRIDGE_CONFIG_HOME;
  if (previousConfig === undefined)
    process.env.KIMCHI_BRIDGE_CONFIG_HOME = join(base, "config-home");
  const store = new Store(join(base, "state"));
  const r = new Recorder(store, source, store.deviceId());
  cleanups.push(() => {
    if (previousConfig === undefined) delete process.env.KIMCHI_BRIDGE_CONFIG_HOME;
    store.close();
    rmSync(base, { recursive: true, force: true });
  });
  const scope: Scope = {
    Session: "s",
    Turn: "turn",
    Agent: "",
    CWD: root,
    Root: root,
    Repo: `local:${root}`,
  };
  return { base, root, store, r, scope };
}
function latest(store: Store, kind: string) {
  return JSON.parse(
    Buffer.from(
      (
        store.db
          .query("SELECT body FROM events WHERE kind=? ORDER BY rowid DESC LIMIT 1")
          .get(kind) as any
      ).body,
    ).toString(),
  );
}
function gitFixture(source: string) {
  const f = fixture(source),
    path = join(f.root, "file.txt");
  git(f.root, "init", "--initial-branch=main");
  git(f.root, "config", "user.email", "fixture@example.invalid");
  git(f.root, "config", "user.name", "Fixture");
  git(f.root, "config", "commit.gpgsign", "false");
  git(f.root, "config", "core.hooksPath", "/dev/null");
  const commit = () => {
    git(f.root, "add", ".");
    git(f.root, "commit", "-m", "fixture");
    return git(f.root, "rev-parse", "HEAD");
  };
  writeFileSync(path, "before\n");
  commit();
  f.r.record({
    stage: "UserPromptSubmit",
    event: { session_id: "s", turn_id: "turn", cwd: f.root, prompt: "implement" },
  });
  let call = 0;
  const edit = (
    before: string,
    after: string,
    { recorder = f.r, session = "s", turn = "turn", agent = "", actual = after } = {},
  ) => {
    const event = {
      session_id: session,
      turn_id: turn,
      agent_id: agent,
      cwd: f.root,
      tool_use_id: `edit-${++call}`,
      ...(recorder.source === "codex"
        ? {
            tool_name: "apply_patch",
            tool_input: {
              command: `*** Begin Patch\n*** Update File: file.txt\n@@\n-${before}\n+${after}\n*** End Patch`,
            },
          }
        : {
            tool_name: "Edit",
            tool_input: { file_path: path, old_string: before, new_string: after },
          }),
    };
    recorder.record({ stage: "PreToolUse", event });
    writeFileSync(path, actual + "\n");
    recorder.record({ stage: "PostToolUse", event });
  };
  return { ...f, path, commit, edit };
}
const at = "2026-10-23T12:00:00.123456789Z";

test("Codex recovery preserves absent usage, lossless counter identity, duplicate and partial-line replay", () => {
  const { root, store, r, scope } = fixture();
  r.record({
    stage: "UserPromptSubmit",
    event: { session_id: "s", turn_id: "turn", cwd: root, prompt: "implement" },
  });
  const [canonical, repo, ref] = repository(root);
  Object.assign(scope, { Root: canonical, Repo: repo, Repository: ref });
  const path = join(root, "rollout.jsonl");
  registerTranscript(r, scope, path, "custom-gateway", "unknown");
  const context = {
    timestamp: at,
    type: "turn_context",
    payload: { turn_id: "turn", model: "observed-model" },
  };
  const usage = {
    timestamp: at,
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        last_token_usage: { input_tokens: 100, cached_input_tokens: 10, output_tokens: 3 },
        total_token_usage: { input_tokens: 100, output_tokens: 3 },
      },
    },
  };
  writeFileSync(
    path,
    JSON.stringify(context) + "\n" + JSON.stringify(usage) + "\n" + JSON.stringify(usage),
  );
  recoverContext(r);
  const event = latest(store, "usage");
  expect(event.usage.raw).toEqual({ inputTokens: "100", outputTokens: "3", cacheReadTokens: "10" });
  expect(event.usage.reportedModel).toBe("observed-model");
  expect(event.observeTime).toBe(at);
  expect(event.workId).toBeTruthy();
  appendFileSync(path, "\n");
  recoverContext(r);
  recoverContext(r);
  expect(
    (store.db.query("SELECT count(*) AS n FROM events WHERE kind='usage'").get() as any).n,
  ).toBe(1);
  appendFileSync(
    path,
    JSON.stringify({
      ...usage,
      payload: {
        ...usage.payload,
        info: { ...usage.payload.info, total_token_usage: { input_tokens: 200, output_tokens: 6 } },
      },
    }) + "\n",
  );
  recoverContext(r);
  expect(
    (store.db.query("SELECT count(*) AS n FROM events WHERE kind='usage'").get() as any).n,
  ).toBe(2);
});

test("Claude telemetry and transcript revise one request and attach its exact tool identity", () => {
  const { root, store, r, scope } = fixture("claude-code");
  r.record({
    stage: "UserPromptSubmit",
    event: { session_id: "s", turn_id: "turn", cwd: root, prompt: "implement" },
  });
  const [canonical, repo, ref] = repository(root);
  Object.assign(scope, { Root: canonical, Repo: repo, Repository: ref });
  store.db.query("INSERT INTO meta(key,value) VALUES(?,?)").run("prompt-turn:s:prompt", "turn");
  const request = "00000000-0000-0000-0000-000000000001";
  const e = parseJson(
    JSON.stringify({
      event: "api_request",
      attributes: {
        request_id: request,
        "event.timestamp": at,
        "prompt.id": "prompt",
        model: "model",
        input_tokens: 11,
        output_tokens: 5,
        cache_read_tokens: 13,
        cache_creation_tokens: 7,
        cache_creation_5m_tokens: 3,
        cache_creation_1h_tokens: 4,
      },
    }),
  );
  telemetry(r, scope, e, "castai", "unknown");
  const path = join(root, "claude.jsonl");
  registerTranscript(r, scope, path, "castai", "unknown");
  writeFileSync(
    path,
    JSON.stringify({ type: "atis-latch" }) +
      "\n" +
      JSON.stringify({
        type: "assistant",
        timestamp: at,
        requestId: request,
        message: {
          id: "message",
          model: "model",
          usage: {
            input_tokens: 11,
            output_tokens: 5,
            cache_read_input_tokens: 13,
            cache_creation_input_tokens: 7,
            cache_creation: { ephemeral_5m_input_tokens: 3, ephemeral_1h_input_tokens: 4 },
          },
        },
      }) +
      "\n",
  );
  recoverContext(r);
  telemetry(r, scope, e, "castai", "unknown");
  recoverContext(r);
  expect(
    store.db
      .query(
        "SELECT count(DISTINCT entity_id) AS entities,count(*) AS revisions FROM events WHERE kind='usage'",
      )
      .get(),
  ).toEqual({ entities: 1, revisions: 2 });
  const event = latest(store, "usage");
  expect(event.usage.channel).toBe("transcript");
  expect(event.usage.raw.cacheWrites).toEqual([
    { ttlSeconds: 300, tokens: "3" },
    { ttlSeconds: 3600, tokens: "4" },
  ]);
  // The backend reads castai-request-id as a bill ID, which a gateway request ID is not; tagged calls name their bill instead.
  expect(event.usage.aliases).toBeUndefined();
  expect(event.workId).toBeTruthy();
  appendFileSync(
    path,
    JSON.stringify({ type: "assistant", message: { id: "bad", usage: { input_tokens: 1 } } }) +
      "\n",
  );
  expect(() => recoverContext(r)).toThrow("transcript recovery incomplete");
});

test.each(["flat", "nested", "mixed", "zero-flat", "invalid-flat"])(
  "Claude %s iteration counters survive transcript recovery",
  (shape) => {
    const { root, store, r, scope } = fixture("claude-code");
    const path = join(root, "claude.jsonl");
    registerTranscript(r, scope, path, "customer-gateway", "unknown");
    const raw = {
      input_tokens: 101,
      output_tokens: 11,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 7,
      cache_creation: { ephemeral_5m_input_tokens: 3, ephemeral_1h_input_tokens: 4 },
    };
    const iteration = shape === "nested" ? { usage: raw } : { ...raw };
    if (shape === "mixed")
      Object.assign(iteration, { usage: { input_tokens: 999, output_tokens: 999 } });
    const first =
      shape === "zero-flat" || shape === "invalid-flat"
        ? { input_tokens: shape === "zero-flat" ? 0 : "invalid", usage: raw }
        : iteration;
    writeFileSync(
      path,
      JSON.stringify({
        type: "assistant",
        timestamp: at,
        message: {
          id: "flat-iterations",
          model: "returned",
          usage: {
            input_tokens: 202,
            output_tokens: 22,
            iterations: [
              { type: "message", model: "primary", ...first },
              { type: "fallback_message", model: "returned", input_tokens: 202, output_tokens: 22 },
            ],
          },
        },
      }) + "\n",
    );
    recoverContext(r);
    const event = latest(store, "usage");
    expect(event.usage.raw).toEqual({ inputTokens: "202", outputTokens: "22" });
    expect(event.usage.iterations.map((item: any) => [item.model, item.raw])).toEqual([
      [
        "primary",
        shape === "zero-flat"
          ? { inputTokens: "0" }
          : shape === "invalid-flat"
            ? {}
            : {
                inputTokens: "101",
                outputTokens: "11",
                cacheReadTokens: "0",
                cacheWriteTokens: "7",
                cacheWrites: [
                  { ttlSeconds: 300, tokens: "3" },
                  { ttlSeconds: 3600, tokens: "4" },
                ],
              },
      ],
      ["returned", { inputTokens: "202", outputTokens: "22" }],
    ]);
    recoverContext(r);
    expect(
      (store.db.query("SELECT count(*) AS n FROM events WHERE kind='usage'").get() as any).n,
    ).toBe(1);
  },
);

test("GitHub PRs carry Kimchi's lowercase repository path; GitLab keeps its case", () => {
  const github = parseJson(
    '{"id":11,"number":34,"html_url":"https://github.com/Lumbrook/Widgets/pull/34","state":"open","title":"t","base":{"repo":{"id":12,"full_name":"Lumbrook/Widgets"}}}',
  );
  const [repo, pr] = pullRequest({ provider: "github", host: "github.com", id: "name:x" }, github);
  expect([repo.name, pr.uri]).toEqual([
    "lumbrook/widgets",
    "https://github.com/lumbrook/widgets/pull/34",
  ]);
  const gitlab = parseJson(
    '{"id":21,"iid":5,"web_url":"https://gitlab.com/Lumbrook/Widgets/-/merge_requests/5","state":"opened","title":"t","target_project_id":22}',
  );
  const [glRepo, mr] = pullRequest(
    { provider: "gitlab", host: "gitlab.com", id: "name:x" },
    gitlab,
  );
  expect([glRepo.name, mr.uri]).toEqual([
    "Lumbrook/Widgets",
    "https://gitlab.com/Lumbrook/Widgets/-/merge_requests/5",
  ]);
});

function githubPrFixture(title: string, branch?: string): string {
  return JSON.stringify({
    id: 11,
    number: 34,
    html_url: "https://github.com/target/repo/pull/34",
    state: "open",
    title,
    ...(branch === undefined ? {} : { head: { ref: branch } }),
    base: { repo: { id: 12, full_name: "target/repo" } },
  });
}

test("branch issue keys accept uniform ASCII letter case and normalize prefixes", () => {
  for (const [branch, key] of [
    ["feature/lin-123", "LIN-123"],
    ["feature/LIN-123", "LIN-123"],
  ]) {
    expect(issueKeys(branch, "branch")).toEqual([{ key, source: "branch" }]);
  }

  const source = { provider: "github", host: "github.com", id: "name:fixture" };
  const raw = parseJson(githubPrFixture("t", "feature/lin-123"));
  const [, pr] = pullRequest(source, raw);
  expect(pr.issueKeys).toEqual([{ key: "LIN-123", source: "branch" }]);
});

test("PR branch keys take priority when title keys fill the reporting limit", () => {
  const titleKeys = Array.from({ length: 20 }, (_, i) => `ABC-${i + 1}`);
  const raw = parseJson(githubPrFixture(titleKeys.join(" "), "feature/lin-123"));
  const [, pr] = pullRequest({ provider: "github", host: "github.com", id: "name:x" }, raw);
  expect(pr.issueKeys).toEqual([
    { key: "LIN-123", source: "branch" },
    ...titleKeys.slice(0, 19).map((key) => ({ key, source: "title" })),
  ]);

  const duplicate = parseJson(githubPrFixture("LIN-123 fix", "feature/lin-123"));
  const [, duplicatePr] = pullRequest(
    { provider: "github", host: "github.com", id: "name:x" },
    duplicate,
  );
  expect(duplicatePr.issueKeys).toEqual([{ key: "LIN-123", source: "title" }]);
});

test("malformed branch issue keys remain ignored", () => {
  for (const branch of [
    "feature/_lin-123",
    "feature/123lin-123",
    "feature/lin-",
    "feature/lin-123abc",
    "feature/lin-123_",
    "feature/Eng-123",
    "feature/ABc-123",
    "feature/eNG-123",
    `feature/${"l".repeat(256)}-123`,
    "feature/lin-123456789012345678901",
  ]) {
    expect(issueKeys(branch, "branch")).toEqual([]);
  }
});

test("non-branch issue key extraction remains uppercase-only", () => {
  for (const source of ["title", "work"] as const) {
    expect(issueKeys("feature/lin-123", source)).toEqual([]);
    expect(issueKeys("feature/LiNeAr-456", source)).toEqual([]);
    expect(issueKeys("feature/LIN-123", source)).toEqual([{ key: "LIN-123", source }]);
  }
});

function conformanceKeys(input: string, source: IssueKeyParserSource): string[] {
  if (source === "work") {
    const { root, store, r } = fixture();
    r.record({
      stage: "UserPromptSubmit",
      event: { session_id: "s", turn_id: "t", cwd: root, prompt: `New work: ${input}` },
    });
    const keys = latest(store, "work").work.issueKeys ?? [];
    return keys.map(({ key }: { key: string }) => key);
  }
  const raw = parseJson(
    githubPrFixture(source === "branch" ? "t" : input, source === "branch" ? input : undefined),
  );
  const [, pr] = pullRequest({ provider: "github", host: "github.com", id: "name:x" }, raw);
  return (pr.issueKeys ?? []).map(({ key }) => key);
}

const P = (n: number) => `A${"B".repeat(n - 1)}`;

type IssueKeyPersistenceSurface = "work" | "pull-request";

function persistedIssueKeyCase(
  branch: string,
  surface: IssueKeyPersistenceSurface,
  workTitle = branch,
) {
  const { root, store, r, scope } = fixture();
  if (surface === "work") {
    r.record({
      stage: "UserPromptSubmit",
      event: { session_id: "s", turn_id: "t", cwd: root, prompt: `New work: ${workTitle}` },
    });
    return latest(store, "work").work;
  }
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "gh"),
    '#!/bin/sh\ncase "$*" in\n *repos/fork/repo/commits/*) /bin/cat "$SCM_FIXTURE_ROOT/pulls.json" ;;\n *repos/fork/repo) /bin/cat "$SCM_FIXTURE_ROOT/repo.json" ;;\n *) exit 1 ;;\nesac\n',
    { mode: 0o700 },
  );
  const priorPath = process.env.PATH,
    priorFixture = process.env.SCM_FIXTURE_ROOT;
  process.env.PATH = `${bin}:${priorPath}`;
  process.env.SCM_FIXTURE_ROOT = root;
  cleanups.push(() => {
    process.env.PATH = priorPath;
    if (priorFixture === undefined) delete process.env.SCM_FIXTURE_ROOT;
    else process.env.SCM_FIXTURE_ROOT = priorFixture;
  });
  writeFileSync(
    join(root, "repo.json"),
    JSON.stringify({ id: 55, full_name: "fork/repo", html_url: "https://github.com/fork/repo" }),
  );
  scope.Repository = {
    provider: "github",
    host: "github.com",
    id: "name:provisional",
    name: "fork/repo",
  };
  writeFileSync(join(root, "pulls.json"), `[${githubPrFixture("t", branch)}]`);
  const sha = "a".repeat(40);
  saveMeta(r, `tracked-commit:${stableId(scope.Repo, sha)}`, {
    Scope: scope,
    Source: r.source,
    SHA: sha,
    CreatedAt: new Date().toISOString(),
  });
  reconcileGit(r);
  return latest(store, "pull_request").pullRequest;
}

const twentyFiveKeys = Array.from({ length: 25 }, (_, i) => `ABC-${i + 1}`);

test("duplicate issue keys do not consume the twenty-key cap", () => {
  const input = `ABC-1 ABC-1 ABC-1 ${twentyFiveKeys.join(" ")}`;
  for (const source of ["branch", "title", "work"] as const)
    expect(conformanceKeys(input, source)).toEqual(twentyFiveKeys.slice(0, 20));
});

test("wire-excluded underscore and over-32-character keys consume cap slots without being emitted", () => {
  for (const source of ["branch", "title", "work"] as const) {
    const excluded =
      source === "branch"
        ? ["my_proj2-10", `${P(33).toLowerCase()}-1`]
        : ["MY_PROJ2-10", `${P(33)}-1`];
    for (const key of excluded) {
      expect(conformanceKeys(`${key} ${twentyFiveKeys.join(" ")}`, source)).toEqual(
        twentyFiveKeys.slice(0, 19),
      );
    }
  }
});

test("sixteen-digit issue keys persist in work and pull-request events", () => {
  const input = `ABC-${"9".repeat(16)}`;
  for (const surface of ["work", "pull-request"] as const) {
    const body = persistedIssueKeyCase(input, surface);
    expect(body.title).toBe(surface === "work" ? input : "t");
    expect(body.issueKeys).toEqual([
      { key: input, source: surface === "work" ? "work" : "branch" },
    ]);
  }
});

test("wire-excluded underscore and 255-character keys keep their work and pull-request events without keys", () => {
  const prefix255 = P(255);
  for (const [id, input, workTitle] of [
    ["underscore project", "my_proj2-10", "MY_PROJ2-10"],
    ["255-character project", `${prefix255}-1`, `${prefix255}-1`],
  ]) {
    for (const surface of ["work", "pull-request"] as const) {
      const body = persistedIssueKeyCase(input, surface, workTitle);
      expect([id, surface, body.title, body.issueKeys ?? []]).toEqual([
        id,
        surface,
        surface === "work" ? workTitle : "t",
        [],
      ]);
    }
  }
});

test("issue keys are found in branches, titles and work titles", () => {
  const number16 = "9".repeat(16),
    cases: [string, string, IssueKeyParserSource, string[]][] = [
      ["lowercase branch key is uppercased", "feat/eng-123-x", "branch", ["ENG-123"]],
      ["uppercase key before a slug", "feature/ENG-123-add-jira", "branch", ["ENG-123"]],
      ["keys across path segments", "release/ABC-12/DEF-3", "branch", ["ABC-12", "DEF-3"]],
      ["uppercase title key", "ENG-123: fix login", "title", ["ENG-123"]],
      ["uppercase work-title key", "ENG-123: fix login", "work", ["ENG-123"]],
      ["key after a nonnumeric word", "AB-CD-1", "branch", ["CD-1"]],
      ["adjacent keys", "ABC-1-ABC-2", "branch", ["ABC-1", "ABC-2"]],
      ["sixteen-digit issue number", `ABC-${number16}`, "branch", [`ABC-${number16}`]],
      ["non-ASCII separators", "éeng-12é", "branch", ["ENG-12"]],
      [
        "lowercase and uppercase duplicates",
        "feature/abc-123/ABC-123/abc-123",
        "branch",
        ["ABC-123"],
      ],
      [
        "twenty-key cap in a branch",
        twentyFiveKeys.join(" "),
        "branch",
        twentyFiveKeys.slice(0, 20),
      ],
      ["twenty-key cap in a title", twentyFiveKeys.join(" "), "title", twentyFiveKeys.slice(0, 20)],
      [
        "twenty-key cap in a work title",
        twentyFiveKeys.join(" "),
        "work",
        twentyFiveKeys.slice(0, 20),
      ],
      [
        "title duplicates keep first appearance",
        "WID-1 then WID-1, WID-2 and WID-3",
        "title",
        ["WID-1", "WID-2", "WID-3"],
      ],
      [
        "work-title duplicates keep first appearance",
        "WID-2 WID-1 WID-2 WID-1",
        "work",
        ["WID-2", "WID-1"],
      ],
    ];
  for (const [id, input, source, expected] of cases)
    expect([id, conformanceKeys(input, source)]).toEqual([id, expected]);
});

test("invalid or mixed-case issue keys are rejected in branches, titles and work titles", () => {
  // Underscore and over-32-character projects are valid keys but are not emitted: the wire
  // validator forbids them, so emitting one would reject the whole event.
  const cases: [string, string, IssueKeyParserSource][] = [
    ["lowercase title key", "eng-123", "title"],
    ["lowercase work-title key", "eng-123", "work"],
    ["one-character project", "feat/a-123-x", "branch"],
    ["branch key followed by a letter", "ENG-123abc", "branch"],
    ["title key followed by a letter", "ENG-123abc", "title"],
    ["underscore project (wire-excluded)", "my_proj2-10", "branch"],
    ["key starting after a letter", "xENG-123", "branch"],
    ["key after an underscore", "_ENG-123", "branch"],
    ["key followed by an underscore", "ENG-123_fix", "branch"],
    ["zero issue number", "ABC-0", "branch"],
    ["leading-zero issue number", "ABC-012", "branch"],
    ["seventeen-digit issue number", `ABC-${"9".repeat(17)}`, "branch"],
    ["255-character project (wire-excluded)", `${P(255)}-1`, "branch"],
    ["256-character project", `${P(256)}-1`, "branch"],
    ["no issue number", "main", "branch"],
    ["capitalized project", "Eng-123", "branch"],
    ["trailing uppercase letter", "ABc-123", "branch"],
    ["uppercase inside lowercase project", "eNG-123", "branch"],
  ];
  for (const [id, input, source] of cases)
    expect([id, conformanceKeys(input, source)]).toEqual([id, []]);
});

test("SCM IDs remain exact, target repository owns fork PRs and credentials stay host-bound", () => {
  const source = { provider: "github", host: "github.com", name: "fork/repo", id: "name:fixture" };
  const raw = parseJson(
    '{"id":9007199254740993,"number":7,"html_url":"https://github.com/target/repo/pull/7","state":"open","title":"WID-12: feature","base":{"repo":{"id":9007199254740995,"full_name":"target/repo"}}}',
  );
  const [repo, pr] = pullRequest(source, raw);
  expect(repo.id).toBe("9007199254740995");
  expect(pr.id).toBe("9007199254740993");
  expect(pr.issueKeys).toEqual([{ key: "WID-12", source: "title" }]);
  expect(providerId(parseJson("9223372036854775808"))).toBe("");
  expect(providerId(parseJson("1e3"))).toBe("");
  expect(() => pullRequest({ ...source, host: "untrusted.example" }, raw)).toThrow();
  const previous = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = "synthetic-secret";
  try {
    expect(scmEnvironment({ ...source, host: "untrusted.example" }).GH_TOKEN).toBeUndefined();
  } finally {
    if (previous === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = previous;
  }
  expect(issueKeys("ABC-1 ABC-1 DEF-2", "title")).toHaveLength(2);
  for (const text of ["ABC-123.4", "éABC-123", "ABC-123é", "😀ABC-123"])
    expect(issueKeys(text, "title")).toEqual([{ key: "ABC-123", source: "title" }]);
  for (const text of ["_ABC-123", "ABC-123_", "ABC-123abc", "123ABC-1"])
    expect(issueKeys(text, "title")).toEqual([]);
  expect(issueKeys("A-1", "title")).toEqual([]);
});

test.if(process.platform === "darwin")(
  "gh and glab are found where Homebrew installs them when a session starts without the shell's PATH",
  () => {
    const repo = { provider: "github", host: "github.com", name: "testOrg/widgets", id: "name:x" };
    const previous = process.env.PATH;
    try {
      process.env.PATH = "/usr/bin:/bin";
      expect(scmEnvironment(repo).PATH).toBe("/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin");
      process.env.PATH = "/opt/homebrew/bin:/usr/bin";
      expect(scmEnvironment(repo).PATH).toBe("/opt/homebrew/bin:/usr/bin:/usr/local/bin");
    } finally {
      process.env.PATH = previous;
    }
  },
);

test("native int64 usage readers preserve decimal identity before bounded event validation", () => {
  const raw = parseJson(
    '{"input_tokens":9007199254740993,"output_tokens":1e3,"cache_read_input_tokens":-0}',
  );
  expect(openAiUsage(raw).inputTokens).toBe("9007199254740993");
  expect(claudeUsage(raw).inputTokens).toBe("9007199254740993");
  expect(claudeUsage(raw).cacheReadTokens).toBe("0");
  expect(claudeUsage(raw).outputTokens).toBeUndefined();
});

test("a lone message iteration takes the reply's model; other unnamed iterations stay unknown", () => {
  const { root, store, r, scope } = fixture("claude-code");
  const path = join(root, "iterations.jsonl");
  registerTranscript(r, scope, path, "provider-api", "unknown");
  const reply = (id: string, iterations: object[]) =>
    JSON.stringify({
      type: "assistant",
      timestamp: at,
      message: {
        id,
        model: "claude-opus-5-5",
        usage: { input_tokens: 2, output_tokens: 395, iterations },
      },
    }) + "\n";
  const counts = { input_tokens: 2, output_tokens: 395 };
  writeFileSync(path, reply("lone", [{ type: "message", ...counts }]));
  recoverContext(r);
  expect(latest(store, "usage").usage.iterations.map((item: any) => item.model)).toEqual([
    "claude-opus-5-5",
  ]);
  appendFileSync(
    path,
    reply("several", [
      { type: "message", ...counts },
      { type: "compaction", ...counts },
    ]),
  );
  recoverContext(r);
  expect(latest(store, "usage").usage.iterations.map((item: any) => item.model ?? "")).toEqual([
    "",
    "",
  ]);
});

test("Claude Code's own <synthetic> replies, such as API errors, are not model calls", () => {
  const { root, store, r, scope } = fixture("claude-code");
  const path = join(root, "synthetic.jsonl");
  registerTranscript(r, scope, path, "castai", "unknown");
  const reply = (id: string, model: string) =>
    JSON.stringify({
      type: "assistant",
      timestamp: at,
      message: { id, model, usage: { input_tokens: 0, output_tokens: 0 } },
    }) + "\n";
  writeFileSync(path, reply("4300f96b-3f7b-4c1e-9d55-0d2f4a7c1e10", "<synthetic>"));
  recoverContext(r);
  expect(store.events().filter((e) => e.usage)).toHaveLength(0);
  appendFileSync(path, reply("msg_01Real", "claude-opus-5-5"));
  recoverContext(r);
  expect(store.events().flatMap((e) => (e.usage ? [e.usage.responseId] : []))).toEqual([
    "msg_01Real",
  ]);
});

test("Codex usage carries the service tier its thread settings ask for", () => {
  const { root, store, r, scope } = fixture();
  const path = join(root, "tier.jsonl");
  registerTranscript(r, scope, path, "unknown", "unknown");
  const line = (payload: object) =>
    JSON.stringify({ timestamp: at, type: "event_msg", payload }) + "\n";
  const usage = (total: number) =>
    line({
      type: "token_count",
      info: {
        last_token_usage: { input_tokens: 1, output_tokens: 1 },
        total_token_usage: { input_tokens: total, output_tokens: total },
      },
    });
  const tier = () => latest(store, "usage").usage.serviceTier;
  writeFileSync(path, usage(1));
  recoverContext(r);
  expect(tier()).toBeUndefined();
  appendFileSync(path, line({ type: "thread_settings_applied", thread_settings: {} }) + usage(2));
  recoverContext(r);
  expect(tier()).toBe("default");
  appendFileSync(
    path,
    line({ type: "thread_settings_applied", thread_settings: { service_tier: "priority" } }) +
      usage(3),
  );
  recoverContext(r);
  expect(tier()).toBe("priority");
});

test("batched recovery commits the valid prefix and resumes without another charge", () => {
  const { root, store, r, scope } = fixture();
  const path = join(root, "batch.jsonl");
  registerTranscript(r, scope, path, "provider-api", "unknown");
  const lines = Array.from(
    { length: 240 },
    (_, i) =>
      JSON.stringify({
        timestamp: at,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 1, output_tokens: 1 },
            total_token_usage: { input_tokens: i + 1, output_tokens: i + 1 },
          },
        },
      }) + "\n",
  );
  const prefix = lines.slice(0, 123).join("");
  writeFileSync(
    path,
    prefix +
      JSON.stringify({ type: "event_msg", payload: { type: "token_count" } }) +
      "\n" +
      lines.slice(123).join(""),
  );
  expect(() => recoverContext(r)).toThrow();
  expect(
    (store.db.query("SELECT count(*) AS n FROM events WHERE kind='usage'").get() as any).n,
  ).toBe(123);
  expect((store.db.query("SELECT offset FROM cursors WHERE path=?").get(path) as any).offset).toBe(
    Buffer.byteLength(prefix),
  );
  writeFileSync(path, lines.join(""));
  recoverContext(r);
  recoverContext(r);
  expect(
    (store.db.query("SELECT count(*) AS n FROM events WHERE kind='usage'").get() as any).n,
  ).toBe(240);
  expect((store.db.query("PRAGMA synchronous").get() as any).synchronous).toBe(2);
});

test("a transcript rewritten under its cursor is read again without another charge", () => {
  const { root, store, r, scope } = fixture("claude-code");
  const path = join(root, "rewritten.jsonl");
  registerTranscript(r, scope, path, "provider-api", "unknown");
  const taken = JSON.stringify({ type: "progress", note: "rewritten away" }) + "\n";
  const reply = (i: number) =>
    JSON.stringify({
      timestamp: at,
      type: "assistant",
      requestId: `req_${i}`,
      message: {
        id: `msg_${i}`,
        model: "claude-sonnet-4-6",
        usage: { input_tokens: i, output_tokens: 1 },
      },
    }) + "\n";
  const calls = () =>
    (store.db.query("SELECT count(*) AS n FROM events WHERE kind='usage'").get() as any).n;
  writeFileSync(path, taken + reply(1) + reply(2));
  recoverContext(r);
  expect(calls()).toBe(2);
  // Claude Code rewrote the file, so the cursor now sits inside a reply.
  writeFileSync(path, reply(1) + reply(2) + reply(3) + reply(4));
  recoverContext(r);
  expect(calls()).toBe(4);
  // And the same when the file ends before the cursor.
  writeFileSync(path, reply(1));
  recoverContext(r);
  appendFileSync(path, reply(5));
  recoverContext(r);
  expect(calls()).toBe(5);
});

test("Git revisits a late commit and excludes the old identical revision", () => {
  const { root, store, r } = fixture();
  git(root, "init", "--initial-branch=main");
  git(root, "config", "user.email", "fixture@example.invalid");
  git(root, "config", "user.name", "Fixture");
  git(root, "config", "core.hooksPath", "/dev/null");
  const path = join(root, "file.txt");
  const commit = (text: string, message: string) => {
    writeFileSync(path, text);
    git(root, "add", "file.txt");
    git(root, "commit", "-m", message);
    return git(root, "rev-parse", "HEAD");
  };
  const old = commit("after\n", "old");
  commit("before\n", "baseline");
  r.record({
    stage: "UserPromptSubmit",
    event: { session_id: "s", turn_id: "turn", cwd: root, prompt: "edit" },
  });
  const e = {
    session_id: "s",
    turn_id: "turn",
    cwd: root,
    tool_use_id: "call",
    tool_name: "Edit",
    tool_input: { file_path: path, old_string: "before", new_string: "after" },
  };
  r.record({ stage: "PreToolUse", event: e });
  writeFileSync(path, "after\n");
  r.record({ stage: "PostToolUse", event: e });
  reconcileGit(r);
  git(root, "add", "file.txt");
  git(root, "commit", "-m", "later");
  const sha = git(root, "rev-parse", "HEAD");
  for (let i = 0; i < 2; i++) {
    store.db.query("DELETE FROM meta WHERE key='git-last-pass'").run();
    reconcileGit(r);
  }
  expect(
    (store.db.query("SELECT count(*) AS n FROM events WHERE kind='commit'").get() as any).n,
    JSON.stringify({
      changes: store.db.query("SELECT * FROM file_changes").all(),
      meta: store.db.query("SELECT * FROM meta WHERE key LIKE 'git-%'").all(),
      diagnostics: store.db.query("SELECT * FROM diagnostics").all(),
    }),
  ).toBe(1);
  expect(latest(store, "commit").commit.id).toBe(sha);
  expect(sha).not.toBe(old);
});

// A native Edit from "before" to "after", as Claude Code's hooks report it around the write.
function recordEdit(r: Recorder, root: string, path: string) {
  const e = {
    session_id: "s",
    turn_id: "turn",
    cwd: root,
    tool_use_id: "call",
    tool_name: "Edit",
    tool_input: { file_path: path, old_string: "before", new_string: "after" },
  };
  r.record({ stage: "PreToolUse", event: e });
  writeFileSync(path, "after\n");
  r.record({ stage: "PostToolUse", event: e });
}

test("a person's commit is matched in a repository with 30,000 tips", () => {
  const { base, root, store, r } = fixture("claude-code");
  git(root, "init", "--initial-branch=main");
  git(root, "config", "user.email", "fixture@example.invalid");
  git(root, "config", "user.name", "Fixture");
  git(root, "config", "commit.gpgsign", "false");
  git(root, "config", "core.hooksPath", "/dev/null");
  const path = join(root, "file.txt");
  writeFileSync(path, "before\n");
  git(root, "add", "file.txt");
  git(root, "commit", "-m", "baseline");
  // 30,000 tips, written straight into packed-refs so the fixture stays fast: fast-import chains the
  // commits into one pack, and the tags below point at them without one loose ref file each. On the
  // command line, past about 24,000 tips (macOS ARG_MAX) Git cannot start and the edit stays unmatched.
  const baseline = git(root, "rev-parse", "HEAD");
  let stream = "";
  for (let i = 1; i <= 30000; i++)
    stream += [
      "commit refs/heads/bulk",
      `mark :${i}`,
      "committer Fixture <fixture@example.invalid> 1700000000 +0000",
      "data 12",
      `bulk-${String(i).padStart(6, "0")}`,
      i === 1 ? `from ${baseline}` : `from :${i - 1}`,
      "",
      "",
    ].join("\n");
  const marks = join(base, "marks");
  execFileSync("git", ["fast-import", "--quiet", `--export-marks=${marks}`], {
    cwd: root,
    input: stream,
  });
  git(root, "update-ref", "-d", "refs/heads/bulk");
  writeFileSync(
    join(root, ".git", "packed-refs"),
    "# pack-refs with: peeled fully-peeled sorted\n" +
      readFileSync(marks, "utf8")
        .split("\n")
        .filter(Boolean)
        .map(
          (line, i) =>
            `${line.slice(line.indexOf(" ") + 1)} refs/tags/t${String(i + 1).padStart(6, "0")}`,
        )
        .join("\n") +
      "\n",
  );
  expect(git(root, "for-each-ref", "--format=%(objectname)").split("\n")).toHaveLength(30001);
  r.record({
    stage: "UserPromptSubmit",
    event: { session_id: "s", turn_id: "turn", cwd: root, prompt: "edit" },
  });
  recordEdit(r, root, path);
  git(root, "add", "file.txt");
  git(root, "commit", "-m", "edit");
  const sha = git(root, "rev-parse", "HEAD");
  reconcileGit(r);
  expect(latest(store, "commit").commit.id).toBe(sha);
  expect(latest(store, "link").link).toMatchObject({
    toKind: "commit",
    toId: sha,
    reason: "file_revision",
  });
});

test("an unreadable ref list is reported, not silent", () => {
  const { root, store, r } = fixture("claude-code");
  git(root, "init", "--initial-branch=main");
  git(root, "config", "user.email", "fixture@example.invalid");
  git(root, "config", "user.name", "Fixture");
  git(root, "config", "core.hooksPath", "/dev/null");
  const path = join(root, "file.txt");
  writeFileSync(path, "before\n");
  git(root, "add", "file.txt");
  git(root, "commit", "-m", "baseline");
  r.record({
    stage: "UserPromptSubmit",
    event: { session_id: "s", turn_id: "turn", cwd: root, prompt: "edit" },
  });
  // for-each-ref cannot read the ref list (here: a malformed packed-refs line, which Git refuses for
  // any user, root included), so refTips returns none: a diagnostic reports that instead of the edit
  // silently matching nothing.
  writeFileSync(
    join(root, ".git", "packed-refs"),
    "# pack-refs with: peeled fully-peeled sorted\nnot a ref line\n",
  );
  recordEdit(r, root, path);
  expect(store.status().diagnostics.git_refs_unavailable).toBe(1);
  expect(store.db.query("SELECT key FROM meta WHERE key LIKE 'git-change:%'").all()).toHaveLength(
    0,
  );
});

test("an edit outside any Git repository reports no unreadable ref list", () => {
  const { root, store, r } = fixture("claude-code");
  const path = join(root, "file.txt");
  writeFileSync(path, "before\n");
  r.record({
    stage: "UserPromptSubmit",
    event: { session_id: "s", turn_id: "turn", cwd: root, prompt: "edit" },
  });
  // for-each-ref fails outside a repository too, but there is no ref list to miss.
  recordEdit(r, root, path);
  expect(store.status().diagnostics.git_refs_unavailable).toBeUndefined();
});

for (const source of ["claude-code", "codex"]) {
  test(`${source} retains commit attribution after successive native edits`, () => {
    const { store, r, edit, commit } = gitFixture(source);
    saveSourceVersion(r, "s", "native-test-version");
    edit("before", "middle");
    edit("middle", "after");
    const sha = commit(),
      work = latest(store, "file").workId;
    expect(store.db.query("SELECT quality FROM file_changes").all()).toEqual([
      { quality: "tool_observed" },
      { quality: "tool_observed" },
    ]);
    const collector = new Recorder(store, "collector", r.device);
    for (let i = 0; i < 2; i++) {
      store.db.query("DELETE FROM meta WHERE key IN ('git-last-pass','git-pass-after')").run();
      // This local-only fixture tests commit replay without a provider lookup.
      store.db
        .query(
          "UPDATE meta SET value=json_set(value,'$.CheckedAt',?) WHERE key LIKE 'tracked-commit:%'",
        )
        .run(new Date().toISOString());
      reconcileGit(collector);
      expect(store.db.query("SELECT id FROM events WHERE kind='commit'").all()).toHaveLength(1);
      expect(store.db.query("SELECT id FROM events WHERE kind='link'").all()).toHaveLength(1);
      expect(latest(store, "commit")).toMatchObject({
        source,
        sourceVersion: "native-test-version",
        workId: work,
        commit: { id: sha },
      });
      expect(latest(store, "link")).toMatchObject({
        source,
        sourceVersion: "native-test-version",
        workId: work,
        link: {
          fromKind: "work",
          fromId: work,
          toKind: "commit",
          toId: sha,
          reason: "file_revision",
        },
      });
    }
  });
}

test("a person's commit of native edits is matched in a repository with more than 512 refs", () => {
  const { root, store, r, edit, commit } = gitFixture("claude-code");
  // Company repositories have hundreds to thousands of branches and tags (getkimchi/kimchi about 1,000).
  const head = git(root, "rev-parse", "HEAD");
  execFileSync("git", ["-C", root, "update-ref", "--stdin"], {
    input: Array.from({ length: 600 }, (_, i) => `create refs/tags/t${i} ${head}\n`).join(""),
  });
  edit("before", "after");
  const sha = commit();
  reconcileGit(r);
  expect(latest(store, "link").link).toMatchObject({
    toKind: "commit",
    toId: sha,
    reason: "file_revision",
  });
});

test("Git composes native edits across turns and intervening reads", () => {
  const { root, path, store, r, edit, commit } = gitFixture("claude-code");
  edit("before", "middle");
  const read = {
    session_id: "s",
    turn_id: "turn",
    cwd: root,
    tool_use_id: "read",
    tool_name: "Read",
    tool_input: { file_path: path },
  };
  r.record({ stage: "PreToolUse", event: read });
  r.record({ stage: "PostToolUse", event: read });
  r.record({
    stage: "UserPromptSubmit",
    event: { session_id: "s", turn_id: "next-turn", cwd: root, prompt: "continue" },
  });
  edit("middle", "after", { turn: "next-turn" });
  const sha = commit();
  reconcileGit(r);
  expect(latest(store, "commit").commit.id).toBe(sha);
});

for (const boundary of [
  "work",
  "session",
  "source",
  "agent",
  "unobserved edit",
  "unverified edit",
]) {
  test(`Git leaves ${boundary} boundaries unlinked`, () => {
    const { root, path, store, r, edit, commit } = gitFixture("claude-code");
    edit("before", "middle");
    let session = "s",
      turn = "turn",
      agent = "",
      recorder = r,
      before = "middle";
    if (boundary === "work") {
      turn = "other-work-turn";
      r.record({
        stage: "UserPromptSubmit",
        event: { session_id: session, turn_id: turn, cwd: root, prompt: "New work: another task" },
      });
    }
    if (boundary === "session") session = "other-session";
    if (boundary === "source") recorder = new Recorder(store, "codex", r.device);
    if (boundary === "agent") {
      agent = "child";
      r.record({
        stage: "SubagentStart",
        event: { session_id: session, turn_id: turn, cwd: root, agent_id: agent },
      });
    }
    if (boundary === "unobserved edit" || boundary === "unverified edit") {
      before = "external";
      if (boundary === "unobserved edit") writeFileSync(path, before + "\n");
      else edit("middle", "expected", { actual: before });
    }
    edit(before, "after", { session, turn, agent, recorder });
    if (boundary === "work" || boundary === "agent")
      expect(
        new Set(
          store.db
            .query("SELECT work_id FROM file_changes")
            .all()
            .map((row: any) => row.work_id),
        ).size,
      ).toBe(boundary === "work" ? 2 : 1);
    commit();
    reconcileGit(r);
    expect(store.db.query("SELECT id FROM events WHERE kind IN ('commit','link')").all()).toEqual(
      [],
    );
  });
}

test("Git does not attribute an unchanged file after native edits revert it", () => {
  const { root, store, r, edit, commit } = gitFixture("codex");
  edit("before", "middle");
  edit("middle", "before");
  writeFileSync(join(root, "unrelated.txt"), "human change\n");
  commit();
  reconcileGit(r);
  expect(store.db.query("SELECT id FROM events WHERE kind IN ('commit','link')").all()).toEqual([]);
});

test("Git excludes a composed revision already reachable before an earlier edit", () => {
  const { root, path, store, r, edit, commit } = gitFixture("claude-code");
  const baseline = git(root, "rev-parse", "HEAD");
  writeFileSync(path, "after\n");
  const old = commit();
  git(root, "branch", "old-result", old);
  git(root, "reset", "--hard", baseline);
  edit("before", "middle");
  git(root, "branch", "-D", "old-result");
  edit("middle", "after");
  git(root, "branch", "old-result", old);
  reconcileGit(r);
  expect(store.db.query("SELECT id FROM events WHERE kind IN ('commit','link')").all()).toEqual([]);
});

test("collector Git reconciliation preserves the originating source, version and event identities", () => {
  const { root, store, r, scope } = fixture();
  git(root, "init", "--initial-branch=main");
  git(root, "config", "user.email", "fixture@example.invalid");
  git(root, "config", "user.name", "Fixture");
  git(root, "config", "core.hooksPath", "/dev/null");
  const path = join(root, "file.txt");
  writeFileSync(path, "before\n");
  git(root, "add", "file.txt");
  git(root, "commit", "-m", "baseline");
  saveSourceVersion(r, scope.Session, "native-test-version");
  const collector = new Recorder(store, "collector", r.device);
  saveSourceVersion(collector, scope.Session, "collector-test-version");
  expect(r.event(scope, "native-default", "")).toMatchObject({
    source: r.source,
    sourceVersion: "native-test-version",
    entityId: stableId(r.source, scope.Session, "native-default"),
  });
  r.record({
    stage: "UserPromptSubmit",
    event: { session_id: "s", turn_id: "turn", cwd: root, prompt: "edit" },
  });
  const event = {
    session_id: "s",
    turn_id: "turn",
    cwd: root,
    tool_use_id: "call",
    tool_name: "Edit",
    tool_input: { file_path: path, old_string: "before", new_string: "after" },
  };
  r.record({ stage: "PreToolUse", event });
  writeFileSync(path, "after\n");
  r.record({ stage: "PostToolUse", event });
  git(root, "add", "file.txt");
  git(root, "commit", "-m", "implementation");
  const sha = git(root, "rev-parse", "HEAD"),
    work = r.work(scope);
  expect(work).not.toBe("");
  reconcileGit(collector);
  for (const [kind, entity] of [
    ["commit", `commit:${sha}`],
    ["link", `work-commit:${work}:${sha}`],
  ]) {
    expect(latest(store, kind!)).toMatchObject({
      source: r.source,
      sourceVersion: "native-test-version",
      entityId: stableId(r.source, scope.Session, entity!),
      workId: work,
    });
  }
});

// Each pass looks the repository and its PRs up through the real SCM CLI on PATH; a loaded
// machine can stretch those spawns past the default test timeout.
test("PR refresh revises lifecycle while retaining one exact commit membership link", () => {
  const { root, store, r, scope } = fixture();
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "gh"),
    '#!/bin/sh\ncase "$*" in\n *repos/fork/repo/commits/*) /bin/cat "$SCM_FIXTURE_ROOT/pulls.json" ;;\n *repos/fork/repo) /bin/cat "$SCM_FIXTURE_ROOT/repo.json" ;;\n *) exit 1 ;;\nesac\n',
    { mode: 0o700 },
  );
  const priorPath = process.env.PATH,
    priorFixture = process.env.SCM_FIXTURE_ROOT;
  process.env.PATH = `${bin}:${priorPath}`;
  process.env.SCM_FIXTURE_ROOT = root;
  cleanups.push(() => {
    process.env.PATH = priorPath;
    if (priorFixture === undefined) delete process.env.SCM_FIXTURE_ROOT;
    else process.env.SCM_FIXTURE_ROOT = priorFixture;
  });
  writeFileSync(
    join(root, "repo.json"),
    JSON.stringify({ id: 55, full_name: "fork/repo", html_url: "https://github.com/fork/repo" }),
  );
  scope.Repository = {
    provider: "github",
    host: "github.com",
    id: "name:provisional",
    name: "fork/repo",
  };
  const sha = "a".repeat(40),
    key = `tracked-commit:${stableId(scope.Repo, sha)}`;
  const tracked = { Scope: scope, Source: "codex", SHA: sha, CreatedAt: new Date().toISOString() };
  saveSourceVersion(r, scope.Session, "native-test-version");
  const collector = new Recorder(store, "collector", r.device);
  saveSourceVersion(collector, scope.Session, "collector-test-version");
  const raw = {
    id: 42,
    number: 7,
    html_url: "https://github.com/target/repo/pull/7",
    state: "open",
    title: "WID-12: feature",
    base: { repo: { id: 99, full_name: "target/repo" } },
  };
  for (const merged of [false, true]) {
    writeFileSync(
      join(root, "pulls.json"),
      JSON.stringify([{ ...raw, ...(merged ? { state: "closed", merged_at: at } : {}) }]),
    );
    saveMeta(r, key, tracked);
    store.db.query("DELETE FROM meta WHERE key IN ('git-last-pass','git-pass-after')").run();
    reconcileGit(collector);
  }
  expect(latest(store, "pull_request").revision).toBe("2");
  expect(latest(store, "pull_request").repository.id).toBe("99");
  for (const [kind, entity] of [
    ["pull_request", "pull-request:99:42"],
    ["link", `commit-pr:${sha}:99:42`],
  ]) {
    expect(latest(store, kind!)).toMatchObject({
      source: r.source,
      sourceVersion: "native-test-version",
      entityId: stableId(r.source, scope.Session, entity!),
    });
  }
  expect(
    (store.db.query("SELECT count(*) AS n FROM events WHERE kind='link'").get() as any).n,
  ).toBe(1);
}, 30_000);

// The pass resolves the commit's PR through the real SCM CLI on PATH; a loaded machine can
// stretch that spawn past the default test timeout.
// Claude Desktop runs a session in a worktree under <repo>/.claude/worktrees and removes it when the session is
// archived, often before the session's PR is opened.
test("a commit still finds its PR after its session's worktree is removed", () => {
  const { base, root, store, r, scope } = fixture();
  writeFileSync(
    join(root, "gh"),
    '#!/bin/sh\ncase "$*" in\n *commits/*) /bin/cat "$SCM_FIXTURE_ROOT/pulls.json" ;;\n *) /bin/cat "$SCM_FIXTURE_ROOT/repo.json" ;;\nesac\n',
    { mode: 0o700 },
  );
  const priorPath = process.env.PATH,
    priorFixture = process.env.SCM_FIXTURE_ROOT;
  process.env.PATH = `${root}:${priorPath}`;
  process.env.SCM_FIXTURE_ROOT = root;
  cleanups.push(() => {
    process.env.PATH = priorPath;
    if (priorFixture === undefined) delete process.env.SCM_FIXTURE_ROOT;
    else process.env.SCM_FIXTURE_ROOT = priorFixture;
  });
  const repo = {
    id: 55,
    full_name: "testOrg/widgets",
    html_url: "https://github.com/testOrg/widgets",
  };
  writeFileSync(join(root, "repo.json"), JSON.stringify(repo));
  writeFileSync(
    join(root, "pulls.json"),
    JSON.stringify([
      {
        id: 42,
        number: 7,
        html_url: "https://github.com/testOrg/widgets/pull/7",
        state: "open",
        title: "Widgets",
        base: { repo },
      },
    ]),
  );
  const worktree = join(base, "removed-worktree"),
    sha = "a".repeat(40);
  saveMeta(r, `tracked-commit:${stableId(scope.Repo, sha)}`, {
    Scope: {
      ...scope,
      CWD: worktree,
      Root: worktree,
      Repository: { provider: "github", host: "github.com", id: "name:x", name: "testOrg/widgets" },
    },
    Source: "claude-code",
    SHA: sha,
    CreatedAt: new Date().toISOString(),
  });
  reconcileGit(new Recorder(store, "collector", r.device));
  expect(latest(store, "pull_request").pullRequest).toMatchObject({ number: 7, state: "open" });
  expect(latest(store, "link").link).toMatchObject({
    fromId: sha,
    reason: "provider_commit_membership",
  });
}, 30_000);

test("native edits in a removed worktree still match the commit made from them", () => {
  const { base, store, r } = fixture("claude-code");
  const main = join(base, "repo"),
    worktree = join(main, ".claude", "worktrees", "w"),
    path = join(worktree, "file.txt");
  mkdirSync(main);
  for (const args of [
    ["init", "--initial-branch=main"],
    ["config", "user.email", "fixture@example.invalid"],
    ["config", "user.name", "Fixture"],
    ["config", "commit.gpgsign", "false"],
    ["config", "core.hooksPath", "/dev/null"],
  ])
    git(main, ...args);
  writeFileSync(join(main, "file.txt"), "before\n");
  git(main, "add", ".");
  git(main, "commit", "-m", "baseline");
  git(main, "worktree", "add", "-b", "w", worktree);
  r.record({
    stage: "UserPromptSubmit",
    event: { session_id: "s", turn_id: "turn", cwd: worktree, prompt: "edit" },
  });
  const e = {
    session_id: "s",
    turn_id: "turn",
    cwd: worktree,
    tool_use_id: "call",
    tool_name: "Edit",
    tool_input: { file_path: path, old_string: "before", new_string: "after" },
  };
  r.record({ stage: "PreToolUse", event: e });
  writeFileSync(path, "after\n");
  r.record({ stage: "PostToolUse", event: e });
  // A person commits the edit and the session is archived before the next pass.
  git(worktree, "commit", "-am", "edit");
  const sha = git(worktree, "rev-parse", "HEAD");
  git(main, "worktree", "remove", worktree);
  reconcileGit(r);
  expect(latest(store, "link").link).toMatchObject({
    toKind: "commit",
    toId: sha,
    reason: "file_revision",
  });
});

test("native edits in a removed worktree outside its repository still match the commit made from them", () => {
  const { base, store, r } = fixture("claude-code");
  const main = join(base, "repo"),
    worktree = join(base, "repo-feature"),
    path = join(worktree, "file.txt");
  mkdirSync(main);
  for (const args of [
    ["init", "--initial-branch=main"],
    ["config", "user.email", "fixture@example.invalid"],
    ["config", "user.name", "Fixture"],
    ["config", "commit.gpgsign", "false"],
    ["config", "core.hooksPath", "/dev/null"],
  ])
    git(main, ...args);
  writeFileSync(join(main, "file.txt"), "before\n");
  git(main, "add", ".");
  git(main, "commit", "-m", "baseline");
  // git worktree add ../repo-feature: no folder above the worktree holds the repository.
  git(main, "worktree", "add", "-b", "feature", worktree);
  r.record({
    stage: "UserPromptSubmit",
    event: { session_id: "s", turn_id: "turn", cwd: worktree, prompt: "edit" },
  });
  const e = {
    session_id: "s",
    turn_id: "turn",
    cwd: worktree,
    tool_use_id: "call",
    tool_name: "Edit",
    tool_input: { file_path: path, old_string: "before", new_string: "after" },
  };
  r.record({ stage: "PreToolUse", event: e });
  writeFileSync(path, "after\n");
  r.record({ stage: "PostToolUse", event: e });
  git(worktree, "commit", "-am", "edit");
  const sha = git(worktree, "rev-parse", "HEAD");
  git(main, "worktree", "remove", worktree);
  reconcileGit(r);
  expect(latest(store, "link").link).toMatchObject({
    toKind: "commit",
    toId: sha,
    reason: "file_revision",
  });
});

test("young commits due on every pass do not hold up native-edit matching", () => {
  const { base, store, r } = fixture("claude-code");
  const root = join(base, "repo"),
    path = join(root, "file.txt");
  mkdirSync(root);
  for (const args of [
    ["init", "--initial-branch=main"],
    ["config", "user.email", "fixture@example.invalid"],
    ["config", "user.name", "Fixture"],
    ["config", "commit.gpgsign", "false"],
    ["config", "core.hooksPath", "/dev/null"],
  ])
    git(root, ...args);
  writeFileSync(path, "before\n");
  git(root, "add", ".");
  git(root, "commit", "-m", "baseline");
  const e = {
    session_id: "s",
    turn_id: "turn",
    cwd: root,
    tool_use_id: "call",
    tool_name: "Edit",
    tool_input: { file_path: path, old_string: "before", new_string: "after" },
  };
  r.record({
    stage: "UserPromptSubmit",
    event: { session_id: "s", turn_id: "turn", cwd: root, prompt: "edit" },
  });
  r.record({ stage: "PreToolUse", event: e });
  writeFileSync(path, "after\n");
  r.record({ stage: "PostToolUse", event: e });
  git(root, "commit", "-am", "edit");
  const sha = git(root, "rev-parse", "HEAD");
  const change = (
    store.db.query("SELECT key FROM meta WHERE key LIKE 'git-change:%'").get() as { key: string }
  ).key;
  // The pass has rotated up to the edit; after it sorts only a commit checked again on every pass, here one
  // whose lookup fails at once.
  store.setMeta("git-pass-after", change);
  for (let pass = 0; pass < 3; pass++) {
    store.setMeta(
      "tracked-commit:young",
      JSON.stringify({
        Scope: { Session: "s" },
        Source: "claude-code",
        SHA: "0".repeat(40),
        CreatedAt: new Date().toISOString(),
      }),
    );
    try {
      reconcileGit(r);
    } catch {
      // The young commit's lookup fails on every pass.
    }
  }
  expect(latest(store, "link").link).toMatchObject({
    toKind: "commit",
    toId: sha,
    reason: "file_revision",
  });
});

test("route matching respects DNS boundaries", () => {
  const before = process.env.ANTHROPIC_BASE_URL;
  try {
    for (const [url, want] of [
      ["https://llm.cast.ai", "castai"],
      ["https://evilcast.ai", "customer-gateway"],
      ["https://api.anthropic.com", "provider-api"],
    ]) {
      process.env.ANTHROPIC_BASE_URL = url;
      expect(route("claude-code")).toBe(want!);
    }
  } finally {
    if (before === undefined) delete process.env.ANTHROPIC_BASE_URL;
    else process.env.ANTHROPIC_BASE_URL = before;
  }
});

test("an HTTPS remote keeps its port; an SSH remote's port is not the web host's", () => {
  const { root } = fixture();
  git(root, "init", "--initial-branch=main");
  const host = (remote: string) => {
    git(root, "remote", "remove", "origin").toString();
    git(root, "remote", "add", "origin", remote);
    return repository(root)[2]?.host;
  };
  git(root, "remote", "add", "origin", "https://example.invalid/x.git");
  expect(host("https://ghe.example.com:8443/team/repo.git")).toBe("ghe.example.com:8443");
  expect(host("https://ghe.example.com:443/team/repo.git")).toBe("ghe.example.com");
  expect(host("ssh://git@ghe.example.com:2222/team/repo.git")).toBe("ghe.example.com");
  expect(host("git@github.com:team/repo.git")).toBe("github.com");
});

// Resolving the alias spawns the real ssh binary; a loaded machine can stretch that spawn
// past the default test timeout.
test("an SSH host alias names its provider through ssh's own config, as Kimchi resolves it", () => {
  const { base, root } = fixture();
  git(root, "init", "--initial-branch=main");
  // ~/.ssh/config: Host github-work, HostName github.com. The fake answers `ssh -G` as OpenSSH prints it.
  const bin = join(base, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "ssh"),
    '#!/bin/sh\n[ "$*" = "-G github-work" ] && printf "user git\\nhostname github.com\\nport 22\\n"\n',
    { mode: 0o700 },
  );
  const prior = process.env.PATH;
  process.env.PATH = `${bin}:${prior}`;
  cleanups.push(() => {
    process.env.PATH = prior;
  });
  git(root, "remote", "add", "origin", "git@github-work:testOrg/widgets.git");
  expect(repository(root)[2]).toMatchObject({
    provider: "github",
    host: "github.com",
    name: "testOrg/widgets",
  });
}, 30_000);

// A hanging `ssh -G` must not stall every capture that resolves the alias: the first
// lookup is bounded by the spawn timeout (tolerant of a loaded machine), and a failed
// resolution is remembered for a short negative TTL instead of being retried on every
// capture or cached forever.
test("a failed SSH alias resolution backs off instead of stalling every capture", () => {
  const { base, root } = fixture();
  git(root, "init", "--initial-branch=main");
  const bin = join(base, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "ssh"), "#!/bin/sh\nsleep 30\n", { mode: 0o700 });
  const prior = process.env.PATH;
  process.env.PATH = `${bin}:${prior}`;
  cleanups.push(() => {
    process.env.PATH = prior;
  });
  git(root, "remote", "add", "origin", "git@ssh-hang-alias:testOrg/widgets.git");
  // The first resolution pays the bounded spawn wait (the load-tolerant 5 s ceiling); the
  // unresolved alias stands in for the host, exactly as one unresolved lookup always has.
  const firstStart = Date.now();
  expect(repository(root)[2]).toMatchObject({ host: "ssh-hang-alias" });
  const firstElapsed = Date.now() - firstStart;
  expect(firstElapsed).toBeGreaterThanOrEqual(4000);
  expect(firstElapsed).toBeLessThan(15_000);
  // The repeated lookups inside the negative TTL do not spawn ssh again: they return in
  // milliseconds instead of stalling the capture path for another bounded wait each.
  for (let round = 0; round < 3; round++) {
    const start = Date.now();
    expect(repository(root)[2]).toMatchObject({ host: "ssh-hang-alias" });
    expect(Date.now() - start).toBeLessThan(1000);
  }
}, 30_000);

// The negative TTL's expiry is measured on the monotonic clock: a backward wall-clock move
// (an NTP step) after a failed lookup must not turn the elapsed interval negative and hold
// the backoff for the whole displacement plus its 60 s — a fixed SSH config is retried as
// soon as the real TTL has elapsed, whatever the wall clock says.
test("a backward wall-clock move cannot extend the SSH negative-TTL backoff", () => {
  const { base, root } = fixture();
  git(root, "init", "--initial-branch=main");
  const bin = join(base, "bin");
  mkdirSync(bin);
  const ssh = join(bin, "ssh");
  writeFileSync(ssh, "#!/bin/sh\nsleep 30\n", { mode: 0o700 });
  const prior = process.env.PATH;
  process.env.PATH = `${bin}:${prior}`;
  cleanups.push(() => {
    process.env.PATH = prior;
  });
  git(root, "remote", "add", "origin", "git@ssh-clock-alias:testOrg/widgets.git");
  // The first lookup fails against the hanging ssh and arms the backoff.
  expect(repository(root)[2]).toMatchObject({ host: "ssh-clock-alias" });
  // The config is fixed: ssh -G now answers as OpenSSH prints it.
  writeFileSync(ssh, '#!/bin/sh\nprintf "user git\nhostname github.com\nport 22\n"\n', {
    mode: 0o700,
  });
  // An hour of backward wall-clock movement, with the real TTL already elapsed on the
  // monotonic clock: the next lookup must retry the (fixed) config instead of holding the
  // alias for the whole backward displacement.
  const realDateNow = Date.now;
  const realPerformanceNow = performance.now.bind(performance);
  Date.now = () => realDateNow() - 3_600_000;
  performance.now = () => realPerformanceNow() + SSH_NEGATIVE_TTL_MS + 1000;
  try {
    expect(repository(root)[2]).toMatchObject({
      provider: "github",
      host: "github.com",
      name: "testOrg/widgets",
    });
  } finally {
    Date.now = realDateNow;
    performance.now = realPerformanceNow;
  }
}, 30_000);

function withBridgeHome<T>(base: string, run: () => T): T {
  const previous = process.env.KIMCHI_BRIDGE_HOME;
  const previousConfig = process.env.KIMCHI_BRIDGE_CONFIG_HOME;
  process.env.KIMCHI_BRIDGE_HOME = join(base, "bridge");
  // The desktop transcript discovery reads the config home; keep the real
  // Claude Desktop profile out of these tests' stores.
  process.env.KIMCHI_BRIDGE_CONFIG_HOME = join(base, "config-home");
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env.KIMCHI_BRIDGE_HOME;
    else process.env.KIMCHI_BRIDGE_HOME = previous;
    if (previousConfig === undefined) delete process.env.KIMCHI_BRIDGE_CONFIG_HOME;
    else process.env.KIMCHI_BRIDGE_CONFIG_HOME = previousConfig;
  }
}
function usages(store: Store) {
  return (
    store.db.query("SELECT body FROM events WHERE kind='usage' ORDER BY rowid").all() as any[]
  ).map((row) => JSON.parse(Buffer.from(row.body).toString()));
}
const tag = "11111111-2222-4333-8444-555555555555";

test("a billed call Claude Code's transcript leaves out is reported once, in its session", () => {
  const { base, root, store, r, scope } = fixture("claude-code");
  withBridgeHome(base, () => {
    const path = join(root, "claude.jsonl");
    writeFileSync(path, "");
    registerTranscript(r, scope, path, "castai", "unknown");
    const check = { model: "check-model", tools: [] };
    noteSideCall(new Headers({ "x-claude-code-session-id": scope.Session }), check, tag);
    noteSideCall(new Headers({ "x-claude-code-session-id": "other" }), check, "other-call");
    recoverContext(r);
    recoverContext(r);
    expect(usages(store).map((event) => event.usage)).toMatchObject([
      { requestId: tag, reportedModel: "check-model", observedRoute: "castai" },
    ]);
    expect(sideCalls(scope.Session)).toEqual([]);
    expect(sideCalls("other")).toHaveLength(1);
  });
});

// A title request: Claude Code reports it itself, with its tokens, and the proxy notes it too.
const titleReport = () =>
  parseJson(
    JSON.stringify({
      event: "api_request",
      attributes: {
        request_id: tag,
        "event.timestamp": "2026-11-01T10:00:00.000Z",
        model: "title-model",
        input_tokens: 12,
        output_tokens: 3,
      },
    }),
  );

test("a noted call Claude Code already reported keeps that report", () => {
  const { base, root, store, r, scope } = fixture("claude-code");
  withBridgeHome(base, () => {
    const path = join(root, "claude.jsonl");
    writeFileSync(path, "");
    registerTranscript(r, scope, path, "castai", "unknown");
    telemetry(r, scope, titleReport(), "castai", "unknown");
    const reported = usages(store).map((event) => event.usage);
    const session = new Headers({ "x-claude-code-session-id": scope.Session });
    noteSideCall(session, { model: "title-model" }, tag);
    recoverContext(r);
    expect(usages(store).map((event) => event.usage)).toEqual(reported);
    expect(sideCalls(scope.Session)).toEqual([]);
  });
});

test("Claude Code's own report still supersedes a side call reported before it", () => {
  const { base, root, store, r, scope } = fixture("claude-code");
  withBridgeHome(base, () => {
    const path = join(root, "claude.jsonl");
    writeFileSync(path, "");
    registerTranscript(r, scope, path, "castai", "unknown");
    const session = new Headers({ "x-claude-code-session-id": scope.Session });
    noteSideCall(session, { model: "title-model" }, tag);
    recoverContext(r);
    telemetry(r, scope, titleReport(), "castai", "unknown");
    const all = usages(store);
    expect(all).toHaveLength(2);
    expect(all[1].usage.raw.inputTokens).toBeDefined();
    expect(all[1].usage).toMatchObject({ requestId: tag, reportedModel: "title-model" });
  });
});

test("a Claude call the proxy tagged uploads its billing tag as requestId on the gateway route", () => {
  const { base, root, store, r, scope } = fixture("claude-code");
  withBridgeHome(base, () => {
    recordTag("msg_tagged", tag);
    const path = join(root, "claude.jsonl");
    registerTranscript(r, scope, path, "customer-gateway", "unknown");
    const message = (id: string) =>
      JSON.stringify({
        type: "assistant",
        timestamp: at,
        message: {
          id,
          model: "model",
          usage: {
            input_tokens: 2,
            output_tokens: 1,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        },
      });
    writeFileSync(path, message("msg_tagged") + "\n" + message("msg_plain") + "\n");
    recoverContext(r);
    const [tagged, plain] = usages(store);
    expect(tagged.usage).toMatchObject({
      responseId: "msg_tagged",
      requestId: tag,
      observedRoute: "castai",
    });
    expect(plain.usage.requestId).toBeUndefined();
    expect(plain.usage.observedRoute).toBe("customer-gateway");
    // Reading the same response again after its tag is gone keeps one entity and keeps its tag.
    rmSync(join(base, "bridge", "gateway-request-tags.sqlite"), { force: true });
    appendFileSync(path, message("msg_tagged") + "\n");
    recoverContext(r);
    const again = usages(store).filter((event) => event.usage.responseId === "msg_tagged");
    expect(new Set(again.map((event) => event.entityId)).size).toBe(1);
    expect(again.at(-1).usage.requestId).toBe(tag);
  });
});

test("a Codex token_count takes its response ID only from the record with the same usage", () => {
  const { base, root, store, r, scope } = fixture();
  withBridgeHome(base, () => {
    recordTag("resp_tagged", tag);
    const path = join(root, "rollout.jsonl");
    registerTranscript(r, scope, path, "unknown", "unknown");
    const usage = {
      input_tokens: 4281,
      cached_input_tokens: 1792,
      output_tokens: 27,
      reasoning_output_tokens: 24,
      total_tokens: 4308,
    };
    const record = (response: string, counts: object) =>
      JSON.stringify({
        timestamp: at,
        type: "token_usage_record",
        payload: { turn_id: "turn", response_id: response, usage: counts },
      });
    const count = (last: object, total: object) =>
      JSON.stringify({
        timestamp: at,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { last_token_usage: last, total_token_usage: total },
        },
      });
    writeFileSync(
      path,
      [
        JSON.stringify({
          timestamp: at,
          type: "turn_context",
          payload: { turn_id: "turn", model: "m" },
        }),
        record("resp_tagged", usage),
        count(usage, { ...usage }),
        // A record whose counts differ from the next event never lends that event its response ID.
        record("resp_other", { ...usage, output_tokens: 25, total_tokens: 4306 }),
        count(
          { ...usage, output_tokens: 30, total_tokens: 4311 },
          { ...usage, output_tokens: 57, total_tokens: 8619 },
        ),
      ].join("\n") + "\n",
    );
    recoverContext(r);
    const [tagged, unmatched] = usages(store);
    expect(tagged.usage).toMatchObject({
      responseId: "resp_tagged",
      requestId: tag,
      observedRoute: "castai",
    });
    expect(unmatched.usage.responseId).toBeUndefined();
    expect(unmatched.usage.requestId).toBeUndefined();
    expect(unmatched.usage.observedRoute).toBe("unknown");
  });
});

test("a Codex response ID too long for an event still names its billing tag", () => {
  const { base, root, store, r, scope } = fixture();
  withBridgeHome(base, () => {
    // Kimchi's gateway encodes LiteLLM's route into response IDs, as it did for glm-5.3-flash.
    const route = `litellm:custom_llm_provider:hosted_vllm;model_id:None;response_id:${"0".repeat(32)}`;
    const response = `resp_${Buffer.from(route).toString("base64")}`;
    expect(response.length).toBe(137);
    recordTag(response, tag);
    const path = join(root, "rollout.jsonl");
    registerTranscript(r, scope, path, "unknown", "unknown");
    const usage = {
      input_tokens: 13062,
      cached_input_tokens: 0,
      output_tokens: 11,
      reasoning_output_tokens: 9,
      total_tokens: 13073,
    };
    writeFileSync(
      path,
      [
        { type: "turn_context", payload: { turn_id: "turn", model: "m" } },
        { type: "token_usage_record", payload: { response_id: response, usage } },
        {
          type: "event_msg",
          payload: {
            type: "token_count",
            info: { last_token_usage: usage, total_token_usage: usage },
          },
        },
      ]
        .map((line) => JSON.stringify({ timestamp: at, ...line }))
        .join("\n") + "\n",
    );
    recoverContext(r);
    const [call] = usages(store);
    expect(call.usage).toMatchObject({ requestId: tag, observedRoute: "castai" });
    expect(call.usage.responseId).toBeUndefined();
  });
});

test("a Codex approval review's calls count for the session turn that asked for it", () => {
  const { base, root, store, r, scope } = fixture();
  withBridgeHome(base, () => {
    r.record({
      stage: "UserPromptSubmit",
      event: { session_id: "s", turn_id: "turn", cwd: root, prompt: "implement" },
    });
    const work = r.workExact(scope);
    recordTag("resp_review", tag);
    recordTag("resp_late", "22222222-2222-4333-8444-555555555555");
    // Codex keeps rollouts in sessions/YYYY/MM/DD, named for the second each thread began.
    const sessions = join(base, "codex", "sessions"),
      now = new Date(),
      today = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) =>
        String(n).padStart(2, "0"),
      );
    const usage = {
      input_tokens: 15006,
      cached_input_tokens: 5248,
      output_tokens: 10,
      reasoning_output_tokens: 0,
      total_tokens: 15016,
    };
    const rollout = (day: string[], name: string, meta: object, response: string) => {
      const path = join(sessions, ...day, `rollout-${name}.jsonl`),
        turn = `${str(meta, "id")}-turn`;
      mkdirSync(dirname(path), { recursive: true });
      const lines = [
        { type: "session_meta", payload: meta },
        { type: "turn_context", payload: { turn_id: turn, model: "m" } },
        {
          type: "token_usage_record",
          payload: { turn_id: turn, root_turn_id: "turn", response_id: response, usage },
        },
        {
          type: "event_msg",
          payload: {
            type: "token_count",
            info: { last_token_usage: usage, total_token_usage: usage },
          },
        },
      ];
      writeFileSync(
        path,
        lines.map((line) => JSON.stringify({ timestamp: at, ...line })).join("\n") + "\n",
      );
      return path;
    };
    const day = ["2026", "10", "23"],
      review = { session_id: "s", parent_thread_id: "s", thread_source: "guardian_review" };
    const main = rollout(day, "2026-10-23T12-00-00-s", { id: "s", session_id: "s" }, "resp_main");
    rollout(day, "2026-10-23T12-00-05-review", { id: "review", ...review }, "resp_review");
    const other = rollout(
      day,
      "2026-10-23T12-00-06-other",
      { id: "other", session_id: "other" },
      "resp_other",
    );
    // A review after midnight lands in the next day's folder.
    rollout(today, `${today.join("-")}T00-00-01-late`, { id: "late", ...review }, "resp_late");
    // The bridge learns of the session after its review began; it still finds the review.
    registerTranscript(r, { ...scope, Turn: "" }, main, "unknown", "unknown");
    recoverContext(r);
    recoverContext(r);
    const calls = usages(store);
    // Each review's totals equal the session's here; each still counts once, as a call of its own.
    expect(new Set(calls.map((e) => e.entityId)).size).toBe(3);
    expect(
      calls.map((e) => [e.sessionId, e.turnId, e.workId, e.usage.requestId ?? ""]).sort(),
    ).toEqual([
      ["s", "turn", work, ""],
      ["s", "turn", work, tag],
      ["s", "turn", work, "22222222-2222-4333-8444-555555555555"],
    ]);
    expect(store.meta(`transcript:codex:${other}`)).toBe("");
    // Codex creates a rollout at its thread's first save, so a review can appear after a newer file.
    const secondsAgo = (seconds: number) => {
      const d = new Date(Date.now() - seconds * 1000),
        two = (n: number) => String(n).padStart(2, "0");
      return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}-${two(d.getMinutes())}-${two(d.getSeconds())}`;
    };
    rollout(today, `${secondsAgo(30)}-newer`, { id: "newer", session_id: "other" }, "resp_newer");
    recoverContext(r);
    rollout(today, `${secondsAgo(60)}-slow`, { id: "slow", ...review }, "resp_slow");
    recoverContext(r);
    expect(new Set(usages(store).map((e) => e.entityId)).size).toBe(4);
  });
});

test("a Codex thread begun on a day no sync ran is found, within the latest 32 days", () => {
  const { base, store, r, scope } = fixture();
  withBridgeHome(base, () => {
    const sessions = join(base, "codex", "sessions");
    const rollout = (daysAgo: number, id: string, meta: object) => {
      const d = new Date();
      d.setHours(12, 0, 0, 0);
      d.setDate(d.getDate() - daysAgo);
      const day = [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) =>
          String(n).padStart(2, "0"),
        ),
        path = join(sessions, ...day, `rollout-${day.join("-")}T12-00-00-${id}.jsonl`);
      mkdirSync(dirname(path), { recursive: true });
      const line = { timestamp: at, type: "session_meta", payload: meta };
      writeFileSync(path, JSON.stringify(line) + "\n");
      return path;
    };
    const review = { session_id: "s", parent_thread_id: "s", thread_source: "guardian_review" };
    const main = rollout(40, "s", { id: "s", session_id: "s" });
    // Neither the session's day nor today: the machine slept, or no sync ran that day.
    const missed = rollout(5, "missed", { id: "missed", ...review }),
      tooOld = rollout(35, "old", { id: "old", ...review });
    registerTranscript(r, { ...scope, Turn: "" }, main, "unknown", "unknown");
    recoverContext(r);
    expect(JSON.parse(store.meta(`transcript:codex:${missed}`)).thread).toBe("missed");
    // Besides the session's own folder, only the latest 32 day folders are listed.
    expect(store.meta(`transcript:codex:${tooOld}`)).toBe("");
  });
});

test("a Codex review thread forked after an interrupted review does not report the call it copied", () => {
  const { base, root, store, r, scope } = fixture();
  withBridgeHome(base, () => {
    r.record({
      stage: "UserPromptSubmit",
      event: { session_id: "s", turn_id: "turn", cwd: root, prompt: "implement" },
    });
    const work = r.workExact(scope),
      next = "22222222-2222-4333-8444-555555555555";
    recordTag("resp_review", tag);
    recordTag("resp_next", next);
    const day = join(base, "codex", "sessions", "2026", "10", "30");
    mkdirSync(day, { recursive: true });
    const rollout = (name: string, lines: object[]) => {
      const path = join(day, `rollout-2026-10-30T${name}.jsonl`);
      appendFileSync(
        path,
        lines.map((line) => JSON.stringify({ timestamp: at, ...line })).join("\n") + "\n",
      );
      return path;
    };
    const tokens = (input: number, output: number) => ({
        input_tokens: input,
        cached_input_tokens: 0,
        output_tokens: output,
        reasoning_output_tokens: 0,
        total_tokens: input + output,
      }),
      first = tokens(7342, 79),
      second = tokens(8330, 46);
    const review = { session_id: "s", parent_thread_id: "s", thread_source: "guardian_review" },
      context = (turn: string) => ({
        type: "turn_context",
        payload: { turn_id: turn, model: "m" },
      }),
      record = (response: string, usage: object) => ({
        type: "token_usage_record",
        payload: { root_turn_id: "turn", response_id: response, usage },
      }),
      count = (last: object, total: object) => ({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { last_token_usage: last, total_token_usage: total },
        },
      });
    const main = rollout("07-34-23-s", [
      { type: "session_meta", payload: { id: "s", session_id: "s" } },
    ]);
    // One review answers; the next is interrupted before any reply, so it records no usage.
    rollout("07-34-24-review", [
      { type: "session_meta", payload: { id: "review", ...review } },
      context("review-1"),
      record("resp_review", first),
      count(first, first),
      context("review-2"),
      { type: "event_msg", payload: { type: "turn_aborted", turn_id: "review-2" } },
    ]);
    // Codex then forks a new review thread. Its rollout opens with the old thread's history, its
    // last token_count included, up to the ordinal where the new thread's own records begin.
    const fork = [
      {
        type: "session_meta",
        payload: { id: "next", ...review, subagent_history_start_ordinal: 5 },
      },
      { type: "compacted", payload: { message: "" } },
      { type: "world_state", payload: {} },
      context("review-1"),
      count(first, first),
      context("next-1"),
      record("resp_next", second),
      count(second, tokens(15672, 125)),
    ];
    rollout("07-36-33-next", fork.slice(0, 3));
    registerTranscript(r, { ...scope, Turn: "" }, main, "unknown", "unknown");
    recoverContext(r);
    // A pass that ends inside the copied history goes on skipping it in the next.
    rollout("07-36-33-next", fork.slice(3));
    recoverContext(r);
    expect(
      usages(store)
        .map((e) => [e.turnId, e.workId, e.usage.requestId ?? ""])
        .sort(),
    ).toEqual([
      ["turn", work, tag],
      ["turn", work, next],
    ]);
  });
});
