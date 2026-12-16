import type { ExecFileOptions } from "node:child_process";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { parse as parseYaml } from "yaml";
import { importJournalSlice } from "../../../src/ledger/import.js";
import { createMemoryRecords } from "../../../src/ledger/memory-records.js";
import { closeBackends, useBackendFactory } from "../../../src/ledger/records.js";
import * as ledger from "../../../src/ledger/records.js";
import type { HostPorts } from "../../../src/reconcile/host.js";
import { setDefaultHostPorts } from "../../../src/reconcile/host-ports.js";
import * as summaries from "../../../src/reconcile/work-attribution/summary.js";
import { lookupFailureReason } from "../../../src/reconcile/pull-request-status/provider-records.js";
import {
  hydrateWorkPullRequestUpdates,
  readWorkPullRequestChanges,
  readWorkPullRequestUpdates,
  reconcileWorkPullRequests,
  workPullRequestSnapshot,
  type WorkPullRequestUpdate,
} from "../../../src/reconcile/pull-request-status/pull-requests.js";
import { pinAgentDir } from "../../../src/ledger/store.js";

/**
 * Ported from Kimchi's src/extensions/pull-request-status/pull-requests.test.ts. The
 * provider credentials, bounded HTTP lookup, durable discovery, titles, pagination,
 * renames, check times, failure reasons, discovery order and starvation suites exercise
 * only bridge code (provider-api + pull-requests through HostPorts).
 *
 * The branch-status suites that drive `lookupBranchPullRequest` (Kimchi's
 * src/extensions/pull-request-status/branch-status.ts) stay in Kimchi's vitest: that
 * UI-side helper reads the checkout and answers TUI status lines, and did not move.
 * Only the tests that also assert the work-lookup half are ported here.
 *
 * Vitest's vi.mock("node:child_process") / config readGitToken / global fetch stubs map
 * to bun:test spies: vi.spyOn(childProcess, "execFile"), the fake HostPorts gitToken port
 * and the fake HostPorts fetch. vi.stubEnv/vi.setSystemTime/vi.waitFor/vi.resetModules have
 * no bun equivalents and are replaced by the local helpers below.
 */

const cli = {
  git: vi.fn(
    (args: string[], _options: ExecFileOptions): Promise<string | undefined> =>
      Promise.resolve(undefined),
  ),
  auth: vi.fn(
    (_command: string, _args: string[], _options: ExecFileOptions): Promise<string | undefined> =>
      Promise.resolve(undefined),
  ),
  token: vi.fn((_host: string): string | undefined => undefined),
};
const execFileRoute = ((
  command: string,
  args: string[],
  options: ExecFileOptions,
  callback: (error: Error | null, stdout?: string, stderr?: string) => void,
) => {
  const result = command === "git" ? cli.git(args, options) : cli.auth(command, args, options);
  void result.then(
    (value) => callback(null, value ?? "", ""),
    (error) => callback(error, "", (error as { stderr?: string }).stderr ?? ""),
  );
}) as typeof childProcess.execFile;

type Provider = "github" | "gitlab";
const providers: Provider[] = ["github", "gitlab"];
const http = vi.fn(
  (url: URL, options: RequestInit): Promise<Response> => Promise.resolve(Response.json([])),
);
const workId = "11111111-1111-4111-8111-111111111111";
const otherWorkId = "22222222-2222-4222-8222-222222222222";
const sha = "a".repeat(40);
let directory: string;
let repository: string;
let agentDir: string;
let updates: WorkPullRequestUpdate[];
const authEnv = [
  "GH_HOST",
  "GITLAB_HOST",
  "GL_HOST",
  "GITLAB_URI",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "GITLAB_TOKEN",
  "GLAB_TOKEN",
  "GITLAB_ACCESS_TOKEN",
  "OAUTH_TOKEN",
];

/** Replaces vi.stubEnv: bun's vi has no stubEnv/unstubAllEnvs. */
const envStubs: Array<[string, string | undefined]> = [];
function stubEnv(name: string, value: string | undefined): void {
  envStubs.push([name, process.env[name]]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
function unstubAllEnvs(): void {
  while (envStubs.length) {
    const [name, value] = envStubs.pop() as [string, string | undefined];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

/** Replaces vi.useFakeTimers({ toFake: ["Date"] }) + vi.setSystemTime, shared with the clock. */
const RealDate = Date;
let fakeNow: number | undefined;
// biome-ignore lint/suspicious/noExplicitAny: test-only Date stand-in
class ClockDate extends RealDate {
  constructor(...args: any[]) {
    super(args.length ? (args[0] as number | string | Date) : (fakeNow as number));
  }
  static now(): number {
    return fakeNow as number;
  }
}
function setSystemTime(at: number): void {
  if (fakeNow === undefined)
    (globalThis as { Date: DateConstructor }).Date = ClockDate as unknown as DateConstructor;
  fakeNow = at;
}
function restoreClock(): void {
  fakeNow = undefined;
  (globalThis as { Date: DateConstructor }).Date = RealDate;
}
/** By default, moves the clock past the shortest delay before a commit is checked again. */
function later(ms = 31_000): void {
  setSystemTime((fakeNow ?? RealDate.now()) + ms);
}

/** Replaces vi.waitFor: bun's vi has none; polls on real macrotasks, never faked timers. */
async function waitFor(observe: () => void): Promise<void> {
  for (let attempt = 0; attempt < 10_000; attempt++) {
    try {
      observe();
      return;
    } catch {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  observe();
}

let restarts = 0;
/** A new process: the same journals and check cache, with fresh module state (vi.resetModules). */
async function restartedPullRequests(): Promise<
  typeof import("../../../src/reconcile/pull-request-status/pull-requests.js")
> {
  return import(
    `../../../src/reconcile/pull-request-status/pull-requests.js?restart=${++restarts}`
  );
}

function remote(value = "https://github.com/team/repo.git", branch = "feature", extra = ""): void {
  cli.git.mockImplementation(async (args) => {
    if (args.includes("--get-regexp")) return `remote.origin.url ${value}\n${extra}`;
    if (args.includes("symbolic-ref")) return branch || undefined;
    throw new Error("Unexpected Git command");
  });
}
/** Answers `git reflog` for the `feature` branch with entries at these Unix times, newest first. */
function reflog(...times: number[]): void {
  const git = cli.git.getMockImplementation();
  cli.git.mockImplementation(async (args, options) =>
    args.includes("reflog")
      ? times.map((time) => `feature@{${time}}`).join("\n")
      : git?.(args, options),
  );
}
function seed(overrides: Record<string, unknown> = {}, transitions = false): void {
  const source = join(agentDir, "work-attribution", ...(transitions ? ["transitions"] : []));
  mkdirSync(source, { recursive: true });
  appendFileSync(
    join(source, "source.jsonl"),
    `${JSON.stringify({
      version: 1,
      type: "commit",
      workId,
      sessionId: "writer",
      cwd: join(directory, "removed-worktree"),
      worktree: join(directory, "removed-worktree"),
      repository,
      sha,
      ...overrides,
    })}\n`,
  );
  // An older process may append after the first hydration in this test.
  for (;;) if (!importJournalSlice(agentDir)) break;
}
function pull(number = 7, overrides: Record<string, unknown> = {}) {
  return {
    id: 98000 + number,
    base: { repo: { id: 42 } },
    html_url: `https://github.com/team/repo/pull/${number}`,
    number,
    state: "open",
    head: { sha, ref: "feature" },
    merge_commit_sha: null,
    merged_at: null,
    closed_at: null,
    ...overrides,
  };
}
function mr(number = 7, overrides: Record<string, unknown> = {}) {
  return {
    id: 98724 + number,
    iid: number,
    web_url: `https://gitlab.com/team/subgroup/repo/-/merge_requests/${number}`,
    state: "opened",
    sha,
    source_branch: "feature",
    source_project_id: 42,
    target_project_id: 42,
    merge_commit_sha: null,
    ...overrides,
  };
}
function stored(provider: Provider = "github", overrides: Record<string, unknown> = {}) {
  return {
    provider,
    url: provider === "github" ? pull().html_url : mr().web_url,
    number: 7,
    state: "open",
    repository: provider === "github" ? "team/repo" : "team/subgroup/repo",
    host: `${provider}.com`,
    headSha: sha,
    mergeCommitSha: null,
    mergedAt: null,
    closedAt: null,
    checkedAt: "2026-10-01T12:00:00Z",
    ...overrides,
  };
}
function lookup(signal = new AbortController().signal, assertLease = () => {}): Promise<void> {
  return reconcileWorkPullRequests(agentDir, signal, assertLease, (update) => updates.push(update));
}
function saved(sessionId = "writer") {
  const path = join(agentDir, "work-attribution", `${sessionId}.jsonl`);
  const rows = ledger
    .backendFor(agentDir)
    .readRecords({ sessionId })
    .filter((row) => row.sourcePath === path);
  if (!rows.length) throw new Error("No saved PR lookup observations");
  return rows.map((row) => JSON.parse(row.body));
}
function commitCalls(): URL[] {
  return http.mock.calls.map(([url]) => url).filter((url) => url.pathname.includes("/commits/"));
}
function replies(handler: (url: URL, options: RequestInit) => unknown = () => []): void {
  http.mockImplementation(async (url, options) => {
    const github = /^\/(?:api\/v3\/)?repos\/([^/]+\/[^/]+)$/.exec(url.pathname);
    const gitlab = /^\/api\/v4\/projects\/([^/]+)$/.exec(url.pathname);
    const value = github
      ? {
          id: 42,
          default_branch: "main",
          full_name: github[1],
          // GitHub.com and GHE.com serve their API from an api. subdomain of the web host.
          html_url: `https://${url.host.startsWith("api.") ? url.host.slice("api.".length) : url.host}/${github[1]}`,
        }
      : gitlab
        ? {
            id: 42,
            default_branch: "main",
            path_with_namespace: decodeURIComponent(gitlab[1]),
            web_url: `${url.origin}/${decodeURIComponent(gitlab[1])}`,
          }
        : await handler(url, options);
    return value instanceof Response ? value : Response.json(value);
  });
}
function useProvider(provider: Provider): void {
  remote(
    provider === "github"
      ? "git@github.com:team/repo.git"
      : "git@gitlab.com:team/subgroup/repo.git",
  );
}
function gitlabConfig(contents: string): string {
  const path = join(directory, "glab-config.yml");
  writeFileSync(path, contents);
  return path;
}
/** Saves a glab config.yml whose gitlab.com login is `token`, in a folder below the test's home. */
function glabHome(folder: string, token: string): void {
  const path = join(directory, folder, "config.yml");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `hosts:\n  gitlab.com:\n    token: ${token}\n`);
}

/** The fake HostPorts replaces Kimchi's global fetch stub; the agent directory replaces PI_CODING_AGENT_DIR. */
const host: HostPorts = {
  get agentDir() {
    return agentDir;
  },
  e2eSeam: () => undefined,
  now: () => Date.now(),
  credentials: () => ({ token: "", apiUrl: "https://account.example" }),
  gitToken: (host: string) => cli.token(host),
  endpoints: () => ({
    llmEndpoint: "https://llm.example",
    openAiBaseUrl: "https://llm.example/openai/v1",
    anthropicBaseUrl: "https://llm.example/anthropic",
    experimentalOpenAiBaseUrl: "https://llm.example/experimental/openai/v1",
    platformApiUrl: "https://account.example",
  }),
  orgPolicy: () => ({ resourceEnabled: () => true }),
  telemetryConsent: () => false,
  metric: () => {},
  fetch: (input, init) => http(input as URL, init as RequestInit),
};

beforeEach(() => {
  directory = pinAgentDir(mkdtempSync(join(tmpdir(), "kimchi-pull-requests-")));
  repository = join(directory, "repo.git");
  agentDir = join(directory, "agent");
  mkdirSync(repository);
  // Kimchi stubbed HOME so glab's home-relative config paths stay inside the test directory;
  // bun caches os.homedir(), so the spy is what keeps real logins out.
  vi.spyOn(os, "homedir").mockReturnValue(directory);
  for (const name of authEnv) stubEnv(name, undefined);
  for (const name of [
    "USERPROFILE",
    "XDG_CONFIG_HOME",
    "LOCALAPPDATA",
    "GLAB_CONFIG_DIR",
    "NO_PROMPT",
  ])
    stubEnv(name, undefined);
  vi.spyOn(childProcess, "execFile").mockImplementation(execFileRoute);
  setDefaultHostPorts(host);
  closeBackends();
  useBackendFactory(() => createMemoryRecords());
  updates = [];
  cli.git.mockReset();
  cli.auth.mockReset().mockResolvedValue(undefined);
  cli.token.mockReset().mockReturnValue(undefined);
  http.mockReset();
  remote();
  replies();
});
afterEach(async () => {
  vi.useRealTimers();
  restoreClock();
  await summaries.flushWorkSummaries();
  vi.restoreAllMocks();
  unstubAllEnvs();
  closeBackends();
  useBackendFactory(null);
  setDefaultHostPorts(undefined);
  rmSync(directory, { recursive: true, force: true });
});

describe("native provider credentials", () => {
  it.each(providers)(
    "keeps the target %s repository and global PR IDs for fork contributions",
    async (provider: Provider) => {
      seed();
      useProvider(provider);
      replies(() =>
        provider === "github"
          ? [pull(7, { id: 98731, base: { repo: { id: 42 } }, head: { sha, repo: { id: 999 } } })]
          : [mr(7, { target_project_id: 42, source_project_id: 999 })],
      );
      await lookup();
      expect(saved().at(-1).pullRequests[0]).toMatchObject({ id: "98731", repositoryId: "42" });
      expect(readWorkPullRequestUpdates(agentDir)[0].pullRequests[0]).toMatchObject({
        id: "98731",
        repositoryId: "42",
      });
    },
  );
  it("refreshes merged legacy links to obtain stable IDs", async () => {
    seed({
      prLookup: { status: "linked", checkedAt: "2026-10-01T12:00:00Z" },
      pullRequests: [stored("github", { state: "merged", mergedAt: "2026-10-01T11:00:00Z" })],
    });
    replies(() => [
      pull(7, {
        id: 98731,
        base: { repo: { id: 42 } },
        state: "closed",
        merged_at: "2026-10-01T11:00:00Z",
      }),
    ]);
    await lookup();
    expect(saved().at(-1).pullRequests[0]).toMatchObject({ id: "98731", repositoryId: "42" });
  });
  it.each(providers)("matches %s with a saved token and no CLI", async (provider: Provider) => {
    seed();
    useProvider(provider);
    cli.token.mockImplementation((host) =>
      host === `${provider}.com` ? "saved-test-token" : undefined,
    );
    cli.auth.mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" }));
    replies(() => (provider === "github" ? [pull()] : [mr()]));
    await lookup();
    expect(saved().at(-1)).toMatchObject({
      prLookup: { status: "linked" },
      pullRequests: [
        {
          provider,
          number: 7,
          state: "open",
          repository: provider === "github" ? "team/repo" : "team/subgroup/repo",
        },
      ],
    });
    expect(commitCalls()[0].pathname).toBe(
      provider === "github"
        ? `/repos/team/repo/commits/${sha}/pulls`
        : `/api/v4/projects/team%2Fsubgroup%2Frepo/repository/commits/${sha}/merge_requests`,
    );
    for (const [, options] of http.mock.calls)
      expect(new Headers(options.headers).get("authorization")).toBe("Bearer saved-test-token");
    expect(cli.auth).not.toHaveBeenCalled();
  });
  it.each(providers)(
    "reads a public %s repository without credentials or CLI",
    async (provider: Provider) => {
      seed();
      useProvider(provider);
      cli.auth.mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" }));
      await lookup();
      expect(saved().at(-1).prLookup.status).toBe("pending");
      expect(http).toHaveBeenCalledTimes(2);
      for (const [, options] of http.mock.calls)
        expect(new Headers(options.headers).has("authorization")).toBe(false);
    },
  );
  it.each(providers)(
    "prefers the host-bound %s environment token over saved and CLI tokens",
    async (provider: Provider) => {
      seed();
      useProvider(provider);
      stubEnv(provider === "github" ? "GH_TOKEN" : "GITLAB_TOKEN", "environment-test-token");
      cli.token.mockReturnValue("saved-alternative");
      cli.auth.mockResolvedValue("cli-alternative");
      await lookup();
      expect(cli.token).not.toHaveBeenCalled();
      expect(cli.auth).not.toHaveBeenCalled();
      for (const [, options] of http.mock.calls)
        expect(new Headers(options.headers).get("authorization")).toBe(
          "Bearer environment-test-token",
        );
    },
  );
  it.each(providers)(
    "uses only the selected host's %s CLI token without CLI side effects",
    async (provider: Provider) => {
      seed();
      useProvider(provider);
      stubEnv("OAUTH_TOKEN", "unrelated-secret");
      stubEnv("GITLAB_URI", "https://wrong.example");
      stubEnv("GIT_DIR", "/wrong/repository");
      stubEnv("GH_REPO", "wrong/repository");
      stubEnv("GLAB_ENABLE_CI_AUTOLOGIN", "true");
      stubEnv("GITLAB_CI", "true");
      // glab 1.80-1.100 print this variable's deprecation warning on stdout, ahead of the token.
      stubEnv("NO_PROMPT", "true");
      cli.auth.mockResolvedValue(
        provider === "github"
          ? "cli-test-token"
          : gitlabConfig("hosts:\n  gitlab.com:\n    token: cli-test-token\n"),
      );
      await lookup();
      expect(cli.auth.mock.calls).toHaveLength(1);
      const [command, args, options] = cli.auth.mock.calls[0];
      expect([command, args]).toEqual(
        provider === "github"
          ? ["gh", ["auth", "token", "--hostname", "github.com"]]
          : ["glab", ["config", "path"]],
      );
      for (const name of [...authEnv, "GIT_DIR", "GH_REPO", "NO_PROMPT"])
        expect(options.env?.[name]).toBeUndefined();
      expect(options.env).toMatchObject({
        GH_PROMPT_DISABLED: "1",
        GH_NO_UPDATE_NOTIFIER: "1",
        GH_TELEMETRY: "false",
        GLAB_NO_PROMPT: "true",
        GLAB_SEND_TELEMETRY: "false",
        GLAB_CHECK_UPDATE: "false",
        GLAB_SHOW_WHATS_NEW: "false",
        GLAB_ENABLE_CI_AUTOLOGIN: "false",
      });
      expect(options.timeout).toBeLessThanOrEqual(5000);
      expect(options.maxBuffer).toBe(64 * 1024);
      expect(options.signal).toBeInstanceOf(AbortSignal);
      for (const [, options] of http.mock.calls)
        expect(new Headers(options.headers).get("authorization")).toBe("Bearer cli-test-token");
    },
  );
  it.each(providers)(
    "does not switch identities after %s rejects a direct token",
    async (provider: Provider) => {
      seed();
      useProvider(provider);
      stubEnv(provider === "github" ? "GH_TOKEN" : "GITLAB_TOKEN", "rejected-secret");
      cli.token.mockReturnValue("saved-alternative");
      cli.auth.mockResolvedValue("cli-alternative");
      http.mockImplementation(async () => new Response("secret server text", { status: 401 }));
      await lookup();
      expect(http.mock.calls).toHaveLength(1);
      expect(saved().at(-1).prLookup).toMatchObject({
        status: "error",
        error: expect.stringContaining("authentication failed"),
      });
      expect(JSON.stringify(saved())).not.toContain("secret");
      expect(cli.token).not.toHaveBeenCalled();
      expect(cli.auth).not.toHaveBeenCalled();
    },
  );
  it.each(providers)(
    "keeps an anonymous denied %s lookup separate from source records",
    async (provider: Provider) => {
      seed();
      useProvider(provider);
      http.mockImplementation(async () => new Response("private", { status: 404 }));
      await lookup();
      expect(saved().at(-1).prLookup).toMatchObject({
        status: "error",
        error: expect.stringContaining("may require authentication"),
      });
      expect(readWorkPullRequestUpdates(agentDir)).toHaveLength(1);
      expect(readWorkPullRequestUpdates(agentDir)[0].workId).toBe(workId);
    },
  );
  it("never sends a cloud GitHub token to the explicitly configured Enterprise host", async () => {
    seed();
    remote("https://enterprise.example/team/repo.git");
    stubEnv("GH_HOST", "enterprise.example");
    stubEnv("GH_TOKEN", "cloud-secret");
    stubEnv("GH_ENTERPRISE_TOKEN", "enterprise-token");
    await lookup();
    for (const [url, options] of http.mock.calls) {
      expect(url.origin).toBe("https://enterprise.example");
      expect(new Headers(options.headers).get("authorization")).toBe("Bearer enterprise-token");
    }
  });
  it("finds a GHE.com pull request through the enterprise's API subdomain with that host's CLI login", async () => {
    seed();
    remote("git@octocorp.ghe.com:team/repo.git");
    cli.auth.mockImplementation(async (command, args) =>
      command === "gh" && args.join(" ") === "auth token --hostname octocorp.ghe.com"
        ? "tenant-cli-token"
        : undefined,
    );
    replies(() => [pull(7, { html_url: "https://octocorp.ghe.com/team/repo/pull/7" })]);
    await lookup();
    expect(saved().at(-1)).toMatchObject({
      prLookup: { status: "linked" },
      pullRequests: [
        { provider: "github", host: "octocorp.ghe.com", number: 7, repository: "team/repo" },
      ],
    });
    expect(commitCalls()[0].href).toBe(
      `https://api.octocorp.ghe.com/repos/team/repo/commits/${sha}/pulls?per_page=100`,
    );
    for (const [url, options] of http.mock.calls) {
      expect(url.origin).toBe("https://api.octocorp.ghe.com");
      expect(new Headers(options.headers).get("authorization")).toBe("Bearer tenant-cli-token");
    }
  });
  it("sends GH_TOKEN to a GHE.com host as gh does, never the Enterprise Server token", async () => {
    seed();
    remote("https://octocorp.ghe.com/team/repo.git");
    stubEnv("GH_TOKEN", "tenant-token");
    stubEnv("GH_ENTERPRISE_TOKEN", "enterprise-server-secret");
    // The Enterprise Server token would win if this host were treated as GH_HOST's Server host.
    stubEnv("GH_HOST", "octocorp.ghe.com");
    replies(() => [pull(7, { html_url: "https://octocorp.ghe.com/team/repo/pull/7" })]);
    await lookup();
    expect(saved().at(-1).prLookup).toMatchObject({ status: "linked" });
    expect(cli.auth).not.toHaveBeenCalled();
    for (const [url, options] of http.mock.calls) {
      expect(url.origin).toBe("https://api.octocorp.ghe.com");
      expect(new Headers(options.headers).get("authorization")).toBe("Bearer tenant-token");
    }
  });
  it("does not treat a host that merely contains ghe.com as GitHub Enterprise Cloud", async () => {
    seed();
    remote("https://octocorp.ghe.com.attacker.example/team/repo.git");
    stubEnv("GH_TOKEN", "tenant-secret");
    await lookup();
    for (const [url, options] of http.mock.calls) {
      expect(url.host).toBe("octocorp.ghe.com.attacker.example");
      expect(new Headers(options.headers).has("authorization")).toBe(false);
    }
  });
  it("keeps a cloud GitHub token on github.com even when GH_HOST names another host", async () => {
    seed();
    stubEnv("GH_HOST", "enterprise.example");
    stubEnv("GH_TOKEN", "cloud-token");
    stubEnv("GH_ENTERPRISE_TOKEN", "enterprise-secret");
    await lookup();
    for (const [, options] of http.mock.calls)
      expect(new Headers(options.headers).get("authorization")).toBe("Bearer cloud-token");
  });
  it("does not reuse another GitLab host's environment token", async () => {
    seed();
    useProvider("gitlab");
    stubEnv("GITLAB_HOST", "other.example");
    stubEnv("GITLAB_TOKEN", "other-host-secret");
    await lookup();
    for (const [, options] of http.mock.calls)
      expect(new Headers(options.headers).has("authorization")).toBe(false);
  });
  it("never sends an unscoped GitLab global token to a different host", async () => {
    seed();
    remote("https://other.example.test/team/repo.git");
    stubEnv("GITLAB_HOST", "other.example.test");
    // glab config get --host falls back to its unscoped global token when this host is absent.
    const path = gitlabConfig("host: gitlab.com\ntoken: global-gitlab-com-token\n");
    cli.auth.mockImplementation(async (_command, args) =>
      args[1] === "path" ? path : "global-gitlab-com-token",
    );
    await lookup();
    for (const [, options] of http.mock.calls)
      expect(new Headers(options.headers).has("authorization")).toBe(false);
    expect(cli.auth.mock.calls.map(([, args]) => args)).toEqual([["config", "path"]]);
  });
  it.each([
    "hosts:\n  other.example.test:\n    token: other-host-token\n",
    "hosts:\n  gitlab.com:\n    token: 123\n",
    "hosts:\n  gitlab.com:\n    use_keyring: false\n",
    "hosts:\n  gitlab.com:\n    use_keyring: 'false'\n",
    "hosts: [\n",
  ])(
    "does not use glab fallback credentials without a valid scoped token: %s",
    async (contents) => {
      seed();
      useProvider("gitlab");
      cli.auth.mockResolvedValue(gitlabConfig(`token: global-token\n${contents}`));
      await lookup();
      for (const [, options] of http.mock.calls)
        expect(new Headers(options.headers).has("authorization")).toBe(false);
      expect(saved().at(-1).prLookup.status).toBe("pending");
    },
  );
  it("uses the exact GitLab host token while ignoring global and other host tokens", async () => {
    seed();
    remote("https://other.example.test/team/repo.git");
    stubEnv("GITLAB_HOST", "other.example.test");
    cli.auth.mockResolvedValue(
      gitlabConfig(
        "token: global-token\nhosts:\n  gitlab.com:\n    token: cloud-token\n  other.example.test:\n    token: matched-token\n",
      ),
    );
    await lookup();
    for (const [url, options] of http.mock.calls) {
      expect(url.host).toBe("other.example.test");
      expect(new Headers(options.headers).get("authorization")).toBe("Bearer matched-token");
    }
  });
  it.each([true, false])(
    "honors glab keyring selection and cleans up when a token is found: %s",
    async (found) => {
      seed();
      useProvider("gitlab");
      const original =
        "token: global-token\nhosts:\n  gitlab.com:\n    token: old-plaintext-token\n    use_keyring: true\n  other.example:\n    token: other-token\n";
      const path = gitlabConfig(original);
      let temporary: string | undefined;
      let isolated = false;
      cli.auth.mockImplementation(async (_command, args, options) => {
        if (args[1] === "path") return path;
        expect(args).toEqual(["config", "get", "token", "--host", "gitlab.com"]);
        const isolatedDir = options.env?.GLAB_CONFIG_DIR;
        if (!isolatedDir) throw new Error("Missing isolated glab configuration");
        temporary = isolatedDir;
        expect(options.cwd).toBe(isolatedDir);
        expect(options.env?.GIT_DIR).toBe(join(isolatedDir, ".git"));
        expect(existsSync(join(isolatedDir, ".git"))).toBe(false);
        for (const name of authEnv) expect(options.env?.[name]).toBeUndefined();
        expect(parseYaml(readFileSync(join(isolatedDir, "config.yml"), "utf8"))).toEqual({
          hosts: { "gitlab.com": { use_keyring: "true" } },
        });
        isolated = true;
        return found ? "keyring-token" : undefined;
      });
      await lookup();
      expect(cli.auth).toHaveBeenCalledTimes(2);
      expect(isolated).toBe(true);
      expect(temporary).toBeDefined();
      expect(temporary && existsSync(temporary)).toBe(false);
      expect(readFileSync(path, "utf8")).toBe(original);
      for (const [, options] of http.mock.calls)
        expect(new Headers(options.headers).get("authorization")).toBe(
          found ? "Bearer keyring-token" : null,
        );
    },
  );
  it("renews an expiring glab OAuth login before reading its keyring token", async () => {
    seed();
    useProvider("gitlab");
    const path = gitlabConfig(
      `hosts:\n  gitlab.com:\n    use_keyring: "true"\n    is_oauth2: "true"\n    oauth2_expiry_date: "${new Date(Date.now() - 60_000).toISOString()}"\n`,
    );
    let renewed = false;
    cli.auth.mockImplementation(async (_command, args, options) => {
      if (args[1] === "path") return path;
      if (args[0] === "auth") {
        expect(args).toEqual(["auth", "status", "--hostname", "gitlab.com"]);
        // Renewal needs the user's own login, not the isolated keyring config.
        expect(options.env?.GLAB_CONFIG_DIR).toBeUndefined();
        expect(options.env?.GIT_DIR).toBe(join(String(options.cwd), ".git"));
        for (const name of authEnv) expect(options.env?.[name]).toBeUndefined();
        renewed = true;
        return undefined;
      }
      return renewed ? "renewed-token" : "expired-token";
    });
    await lookup();
    expect(cli.auth.mock.calls.map(([, args]) => args.slice(0, 2).join(" "))).toEqual([
      "config path",
      "auth status",
      "config get",
    ]);
    expect(http).toHaveBeenCalled();
    for (const [, options] of http.mock.calls)
      expect(new Headers(options.headers).get("authorization")).toBe("Bearer renewed-token");
  });
  const inAnHour = new Date(Date.now() + 60 * 60_000).toISOString();
  const aMinuteAgo = new Date(Date.now() - 60_000).toISOString();
  it.each([
    ["leaves an unexpired OAuth login alone", inAnHour, false, "writes", "stored-token"],
    ["reads a renewed plaintext OAuth token", aMinuteAgo, true, "writes", "renewed-token"],
    [
      "renews a login whose expiry an older glab wrote as RFC822",
      "20 Nov 26 17:19 EET",
      true,
      "writes",
      "renewed-token",
    ],
    ["keeps the stored login when renewal fails", aMinuteAgo, true, "fails", "stored-token"],
    [
      "keeps the stored login when glab leaves a half-written config",
      aMinuteAgo,
      true,
      "truncates",
      "stored-token",
    ],
  ])("%s", async (_case, expiry, renews, renewal, expected) => {
    seed();
    useProvider("gitlab");
    const login = (token: string, date: string) =>
      `hosts:\n  gitlab.com:\n    token: ${token}\n    use_keyring: "false"\n    is_oauth2: "true"\n    oauth2_expiry_date: "${date}"\n`;
    const path = gitlabConfig(login("stored-token", expiry));
    cli.auth.mockImplementation(async (_command, args) => {
      if (args[1] === "path") return path;
      if (args[0] === "auth") {
        if (renewal === "fails")
          throw Object.assign(new Error("refresh token revoked"), { code: 1 });
        fs.writeFileSync(
          path,
          renewal === "truncates"
            ? "hosts:\n  gitlab.com:\n"
            : login("renewed-token", new Date(Date.now() + 2 * 60 * 60_000).toISOString()),
        );
      }
      return undefined;
    });
    await lookup();
    expect(cli.auth.mock.calls.some(([, args]) => args[0] === "auth")).toBe(renews);
    expect(http).toHaveBeenCalled();
    for (const [, options] of http.mock.calls)
      expect(new Headers(options.headers).get("authorization")).toBe(`Bearer ${expected}`);
  });
  it("cleans up the isolated glab keyring config when lookup is cancelled", async () => {
    seed();
    useProvider("gitlab");
    const path = gitlabConfig("hosts:\n  gitlab.com:\n    use_keyring: 'true'\n");
    const controller = new AbortController();
    let temporary: string | undefined;
    cli.auth.mockImplementation(async (_command, args, options) => {
      if (args[1] === "path") return path;
      temporary = options.env?.GLAB_CONFIG_DIR;
      controller.abort(new Error("cancelled keyring lookup"));
      return undefined;
    });
    await expect(lookup(controller.signal)).rejects.toThrow("cancelled keyring lookup");
    expect(temporary).toBeDefined();
    expect(temporary && existsSync(temporary)).toBe(false);
    expect(http).not.toHaveBeenCalled();
    expect(existsSync(join(agentDir, "work-attribution", "writer.jsonl"))).toBe(false);
  });
  it.each([
    [
      "prints its help, as glab 1.73 and 1.75-1.114 do",
      "Manage key/value strings.\n\n  Current respected settings:",
    ],
    ["is an unknown command, as glab 1.72 and older", undefined],
  ])("finds an older glab's login when `glab config path` %s", async (_case, output) => {
    seed();
    useProvider("gitlab");
    glabHome(".config/glab-cli", "older-glab-token");
    cli.auth.mockImplementation(async (_command, args) =>
      args[1] === "path" ? output : "unexpected-command-token",
    );
    await lookup();
    expect(cli.auth.mock.calls.map(([, args]) => args)).toEqual([["config", "path"]]);
    expect(http).toHaveBeenCalled();
    for (const [, options] of http.mock.calls)
      expect(new Headers(options.headers).get("authorization")).toBe("Bearer older-glab-token");
  });
  it.each([
    ["GLAB_CONFIG_DIR", "custom-token"],
    ["~/.config ahead of XDG_CONFIG_HOME, as glab 1.76+", "legacy-token"],
    ["XDG_CONFIG_HOME", "xdg-token"],
    ["Application Support on macOS", "app-support-token"],
  ])("reads an older glab's login from %s", async (location, token) => {
    seed();
    useProvider("gitlab");
    if (location !== "XDG_CONFIG_HOME" && location !== "Application Support on macOS")
      glabHome(".config/glab-cli", "legacy-token");
    if (location === "GLAB_CONFIG_DIR") {
      stubEnv("GLAB_CONFIG_DIR", join(directory, "custom"));
      glabHome("custom", "custom-token");
    } else if (location !== "Application Support on macOS") {
      stubEnv("XDG_CONFIG_HOME", join(directory, "xdg"));
      glabHome("xdg/glab-cli", "xdg-token");
    }
    const platform = process.platform;
    if (location === "Application Support on macOS") {
      Object.defineProperty(process, "platform", { value: "darwin" });
      glabHome("Library/Application Support/glab-cli", "app-support-token");
    }
    try {
      await lookup();
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
    }
    expect(http).toHaveBeenCalled();
    for (const [, options] of http.mock.calls)
      expect(new Headers(options.headers).get("authorization")).toBe(`Bearer ${token}`);
  });
  it.each([
    "hosts:\n  gitlab.com: {}\n",
    "hosts:\n  gitlab.com:\n    git_protocol: ssh\n",
    "hosts:\n  gitlab.com:\n    token:\n",
    "hosts:\n  gitlab.com:\n    token: ''\n",
  ])(
    "asks the keyring for a login that glab before 1.84 saved without a token: %s",
    async (contents) => {
      seed();
      useProvider("gitlab");
      const path = gitlabConfig(`token: global-token\n${contents}`);
      cli.auth.mockImplementation(async (_command, args, options) => {
        if (args[1] === "path") return path;
        expect(args).toEqual(["config", "get", "token", "--host", "gitlab.com"]);
        const isolated = options.env?.GLAB_CONFIG_DIR;
        expect(isolated && parseYaml(readFileSync(join(isolated, "config.yml"), "utf8"))).toEqual({
          hosts: { "gitlab.com": { use_keyring: "true" } },
        });
        return "keyring-token";
      });
      await lookup();
      expect(cli.auth).toHaveBeenCalledTimes(2);
      expect(http).toHaveBeenCalled();
      for (const [, options] of http.mock.calls)
        expect(new Headers(options.headers).get("authorization")).toBe("Bearer keyring-token");
    },
  );
});

// Kimchi's "repository and branch selection" and the branch-lookup halves of the
// "lookup failure reasons" suites drive `lookupBranchPullRequest` (branch-status.ts),
// which stayed in Kimchi: it reads the live checkout for the TUI's status line.
// Only the work-lookup parts are ported below.

describe("remote repository selection", () => {
  it("does not use the SSH transport port as the GitLab API port", async () => {
    seed();
    remote("ssh://git@gitlab.com:22/team/subgroup/repo.git");
    replies(() => [mr()]);
    await lookup();
    expect(saved().at(-1).prLookup.status).toBe("linked");
    for (const [url] of http.mock.calls) expect(url.origin).toBe("https://gitlab.com");
  });
  it("preserves a configured HTTPS port", async () => {
    seed();
    remote("https://gitlab.example:8443/team/subgroup/repo.git");
    stubEnv("GITLAB_HOST", "https://gitlab.example:8443");
    replies(() => [
      mr(7, { web_url: "https://gitlab.example:8443/team/subgroup/repo/-/merge_requests/7" }),
    ]);
    await lookup();
    expect(saved().at(-1).prLookup.status).toBe("linked");
    for (const [url] of http.mock.calls) expect(url.origin).toBe("https://gitlab.example:8443");
  });
  it("identifies a self-hosted GitLab API without guessing from its hostname", async () => {
    seed();
    remote("https://code.example/team/repo.git");
    http.mockImplementation(async (url) => {
      if (url.pathname.startsWith("/api/v3/")) return new Response("not found", { status: 404 });
      if (!url.pathname.includes("/commits/"))
        return Response.json({
          id: 42,
          path_with_namespace: "team/repo",
          web_url: "https://code.example/team/repo",
        });
      return Response.json([
        mr(7, { web_url: "https://code.example/team/repo/-/merge_requests/7" }),
      ]);
    });
    await lookup();
    expect(saved().at(-1).pullRequests[0]).toMatchObject({
      provider: "gitlab",
      host: "code.example",
    });
  });
});

describe("bounded and safe HTTP lookup", () => {
  it.each(providers)(
    "rejects unknown raw %s states before persisting a link",
    async (provider: Provider) => {
      seed();
      useProvider(provider);
      replies(() =>
        provider === "github"
          ? [pull(7, { state: "unexpected", merged_at: "2026-10-02T12:00:00Z" })]
          : [mr(7, { state: "open" })],
      );
      await lookup();
      expect(saved().at(-1)).toMatchObject({ prLookup: { status: "error" }, pullRequests: [] });
    },
  );
  it.each([
    "https://elsewhere.example/steal",
    "http://api.github.com/repos/team/repo",
    "https://api.github.com:8443/repos/team/repo",
  ])("rejects redirect %s before sending another authenticated request", async (location) => {
    seed();
    cli.token.mockReturnValue("secret");
    http.mockImplementation(async () => new Response(null, { status: 302, headers: { location } }));
    await lookup();
    expect(http.mock.calls).toHaveLength(1);
    expect(saved().at(-1).prLookup.error).toContain("unsafe redirect");
    expect(JSON.stringify(saved())).not.toContain("secret");
  });
  it.each([
    "https://elsewhere.example/steal?page=2",
    "https://api.github.com/repos/other/repo/pulls?page=2",
    `https://api.github.com/repos/team/repo/commits/${sha}/pulls?page=2&per_page=100&access_token=secret`,
    `https://api.github.com/repos/team/repo/commits/${sha}/pulls?page=NaN&per_page=100`,
  ])("rejects untrusted pagination %s", async (next) => {
    seed();
    replies(() => Response.json([pull()], { headers: { link: `<${next}>; rel="next"` } }));
    await lookup();
    expect(commitCalls()).toHaveLength(1);
    expect(saved().at(-1).prLookup.status).toBe("error");
    expect(JSON.stringify(saved())).not.toContain("secret");
  });
  it("caps redirects even when each destination remains on the same origin", async () => {
    seed();
    http.mockImplementation(
      async () => new Response(null, { status: 302, headers: { location: "/again" } }),
    );
    await lookup();
    expect(http).toHaveBeenCalledTimes(4);
    expect(saved().at(-1).prLookup.error).toContain("redirect");
  });
  it("waits for an unpublished GitHub commit and links it after push", async () => {
    seed();
    replies(() => Response.json({ message: `No commit found for SHA: ${sha}` }, { status: 422 }));
    await lookup();
    expect(saved().at(-1)).toMatchObject({ prLookup: { status: "pending" }, pullRequests: [] });
    expect(saved().at(-1).prLookup).not.toHaveProperty("error");
    replies(() => [pull()]);
    await lookup();
    expect(saved().at(-1)).toMatchObject({
      prLookup: { status: "linked" },
      pullRequests: [{ number: 7 }],
    });
  });
  it.each([
    ["github", "validation error", JSON.stringify({ message: "Validation Failed: secret" })],
    [
      "github",
      "different commit",
      JSON.stringify({ message: `No commit found for SHA: ${"b".repeat(40)}` }),
    ],
    ["github", "malformed JSON", "secret invalid json"],
    [
      "gitlab",
      "GitHub-shaped error",
      JSON.stringify({ message: `No commit found for SHA: ${sha}` }),
    ],
  ] as const)("keeps %s HTTP 422 %s as an error", async (provider, _description, body) => {
    seed();
    useProvider(provider);
    replies(() => new Response(body, { status: 422 }));
    await lookup();
    expect(saved().at(-1).prLookup).toMatchObject({ status: "error" });
    expect(JSON.stringify(saved())).not.toContain("secret");
  });
  it("does not treat a missing-commit message from the repository endpoint as pending", async () => {
    seed();
    http.mockImplementation(async () =>
      Response.json({ message: `No commit found for SHA: ${sha}` }, { status: 422 }),
    );
    await lookup();
    expect(saved().at(-1).prLookup).toMatchObject({
      status: "error",
      error: expect.stringContaining("HTTP 422"),
    });
  });
  it("bounds the GitHub missing-commit error body", async () => {
    seed();
    const cancel = vi.fn();
    replies(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(4 * 1024 * 1024 + 1));
            },
            cancel,
          }),
          { status: 422 },
        ),
    );
    await lookup();
    expect(cancel.mock.calls).toHaveLength(1);
    expect(saved().at(-1).prLookup.error).toContain("lookup limit");
  });
  it("times out a stalled GitHub missing-commit error body", async () => {
    seed();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] } as never);
    const cancel = vi.fn();
    replies(() => new Response(new ReadableStream({ cancel }), { status: 422 }));
    const pending = lookup();
    await waitFor(() => expect(http).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTime(5000);
    await pending;
    expect(cancel.mock.calls).toHaveLength(1);
    expect(saved().at(-1).prLookup.error).toContain("timed out");
  });
  it.each([
    [401, "authentication failed"],
    [403, "denied access"],
    [500, "HTTP 500"],
  ])("records a safe retryable error for HTTP %i", async (status, message) => {
    seed();
    http.mockImplementation(async () => new Response("secret response body", { status }));
    await lookup();
    expect(saved().at(-1).prLookup).toMatchObject({
      status: "error",
      error: expect.stringContaining(message),
    });
    expect(JSON.stringify(saved())).not.toContain("secret");
    replies(() => [pull()]);
    await lookup();
    expect(saved().at(-1).prLookup.status).toBe("linked");
  });
  it("rejects malformed JSON without retaining the response text", async () => {
    seed();
    http.mockImplementation(async () => new Response("secret invalid json"));
    await lookup();
    expect(saved().at(-1).prLookup.error).toContain("invalid JSON");
    expect(JSON.stringify(saved())).not.toContain("secret");
  });
  it("enforces the body limit while streaming even without Content-Length", async () => {
    seed();
    const cancel = vi.fn();
    http.mockImplementation(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(4 * 1024 * 1024 + 1));
            },
            cancel,
          }),
        ),
    );
    await lookup();
    expect(cancel.mock.calls).toHaveLength(1);
    expect(saved().at(-1).prLookup.error).toContain("lookup limit");
  });
  it("times out a stalled response body after five seconds", async () => {
    seed();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] } as never);
    const cancel = vi.fn();
    http.mockImplementation(async () => new Response(new ReadableStream({ cancel })));
    const pending = lookup();
    await waitFor(() => expect(http.mock.calls).toHaveLength(1));
    await vi.advanceTimersByTime(5000);
    await pending;
    expect(cancel.mock.calls).toHaveLength(1);
    expect(saved().at(-1).prLookup.error).toContain("timed out");
  });
  it("times out waiting for response headers after five seconds", async () => {
    seed();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] } as never);
    http.mockImplementation(
      async (_url, options) =>
        new Promise((_resolve, reject) => {
          if (!options.signal) throw new Error("Missing request cancellation signal");
          options.signal.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        }),
    );
    const pending = lookup();
    await waitFor(() => expect(http.mock.calls).toHaveLength(1));
    await vi.advanceTimersByTime(5000);
    await pending;
    expect(saved().at(-1).prLookup.error).toContain("timed out");
  });
  it("aborts an unfinished body without publishing lookup state", async () => {
    seed();
    const cancel = vi.fn();
    const controller = new AbortController();
    http.mockImplementation(async () => new Response(new ReadableStream({ cancel })));
    const pending = lookup(controller.signal);
    await waitFor(() => expect(http.mock.calls).toHaveLength(1));
    controller.abort();
    // bun:test's expect(p).rejects cannot be awaited after a later rejection, so the
    // assertion follows the abort instead of preceding it; the promise is the same.
    await expect(pending).rejects.toThrow();
    expect(cancel.mock.calls).toHaveLength(1);
    expect(() => saved()).toThrow();
  });
  it("caps the combined pages instead of accepting four megabytes per page", async () => {
    seed();
    replies((url) => {
      const next = new URL(url);
      next.searchParams.set("page", "2");
      return Response.json([pull(7, { padding: "x".repeat(2 * 1024 * 1024) })], {
        headers: url.searchParams.has("page") ? undefined : { link: `<${next.href}>; rel="next"` },
      });
    });
    await lookup();
    expect(commitCalls()).toHaveLength(2);
    expect(saved().at(-1)).toMatchObject({
      prLookup: { status: "error", error: expect.stringContaining("lookup limit") },
      pullRequests: [],
    });
  });
  it("stops all same-host requests in the current pass when rate-limited, including known links", async () => {
    seed({
      pullRequests: [
        stored("github", {
          host: "limits.example",
          url: "https://limits.example/team/repo/pull/7",
        }),
      ],
    });
    seed({ sha: "b".repeat(40) });
    remote("https://limits.example/team/repo.git");
    stubEnv("GH_HOST", "limits.example");
    const now = Date.now();
    setSystemTime(now);
    replies(() => new Response(null, { status: 429, headers: { "retry-after": "60" } }));
    await lookup();
    expect(http).toHaveBeenCalledTimes(2);
    expect(saved().at(-1).prLookup.error).toContain("rate limit");
    await lookup();
    expect(http).toHaveBeenCalledTimes(2);
    setSystemTime(now + 60_001);
    replies(() => []);
    await lookup();
    expect(http.mock.calls.length).toBeGreaterThan(2);
  });
  it("uses a successful response's exhausted quota header before fetching its next page", async () => {
    seed();
    remote("https://exhausted.example/team/repo.git");
    stubEnv("GH_HOST", "exhausted.example");
    replies((url) => {
      const next = new URL(url);
      next.searchParams.set("page", "2");
      return Response.json([], {
        headers: {
          link: `<${next.href}>; rel="next"`,
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 60),
        },
      });
    });
    await lookup();
    expect(commitCalls()).toHaveLength(1);
    expect(saved().at(-1).prLookup.error).toContain("rate limit");
  });
});

describe("durable work pull request discovery", () => {
  it("does not read legacy bodies on an unchanged PR pass", async () => {
    // Unknown-age commits are deliberately checked every pass; keep this one within its normal backoff.
    seed({ recordedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString() });
    await lookup();
    await lookup();
    const reads = vi.spyOn(fs, "readSync");
    const requests = http.mock.calls.length;
    await lookup();
    expect(reads).not.toHaveBeenCalled();
    expect(http).toHaveBeenCalledTimes(requests);
  });

  it("keeps passive display DB-backed when a legacy journal cannot be opened", () => {
    seed({ pullRequests: [stored()] });
    const before = readWorkPullRequestUpdates(agentDir);
    expect(before).toHaveLength(1);
    const opens = vi.spyOn(fs, "openSync").mockImplementation(() => {
      throw new Error("legacy journal unavailable");
    });
    expect(() => readWorkPullRequestUpdates(agentDir)).not.toThrow();
    expect(readWorkPullRequestUpdates(agentDir)).toEqual(before);
    expect(opens).not.toHaveBeenCalled();
    expect(http).not.toHaveBeenCalled();
  });

  it("reads another process's saved links without network requests or ledger writes", () => {
    seed();
    expect(readWorkPullRequestUpdates(agentDir)[0]).toMatchObject({
      workId,
      sessionId: "writer",
      repository,
      sha,
      pullRequests: [],
    });
    seed({
      prLookup: { status: "linked", checkedAt: "2026-10-02T12:00:00Z" },
      pullRequests: [stored("github", { provider: undefined })],
    });
    const before = readFileSync(join(agentDir, "work-attribution", "source.jsonl"), "utf8");
    const latest = readWorkPullRequestUpdates(agentDir);
    expect(latest).toHaveLength(1);
    expect(latest[0]).toMatchObject({
      workId,
      sessionId: "writer",
      repository,
      sha,
      pullRequests: [{ provider: "github", number: 7 }],
    });
    expect(readFileSync(join(agentDir, "work-attribution", "source.jsonl"), "utf8")).toBe(before);
    expect(() => saved()).toThrow();
    expect(http).not.toHaveBeenCalled();
  });
  it("reads both journals and fans one request out to the original contributors after their worktree is deleted", async () => {
    seed();
    seed({ workId: otherWorkId, sessionId: "second" }, true);
    replies(() => [pull()]);
    await lookup();
    expect(commitCalls()).toHaveLength(1);
    expect(cli.git.mock.calls[0][1].cwd).toBe(repository);
    for (const [sessionId, expectedWork] of [
      ["writer", workId],
      ["second", otherWorkId],
    ]) {
      expect(saved(sessionId).at(-1)).toMatchObject({
        type: "commit",
        workId: expectedWork,
        sessionId,
        repository,
        sha,
        cwd: join(directory, "removed-worktree"),
        worktree: join(directory, "removed-worktree"),
        prLookup: { status: "linked" },
        pullRequests: [{ number: 7 }],
      });
    }
  });
  it.each(providers)("finds a later %s match and reads every page", async (provider: Provider) => {
    seed();
    useProvider(provider);
    await lookup();
    expect(saved().at(-1).prLookup.status).toBe("pending");
    replies((url) => {
      const values = provider === "github" ? [pull(), pull(8)] : [mr(), mr(8)];
      if (url.searchParams.has("page")) return [values[1], values[0]];
      const next = new URL(url);
      next.searchParams.set("page", "2");
      return Response.json([values[0]], {
        headers:
          provider === "github" ? { link: `<${next.href}>; rel="next"` } : { "x-next-page": "2" },
      });
    });
    await lookup();
    expect(
      saved()
        .at(-1)
        .pullRequests.map((pr: { number: number }) => pr.number),
    ).toEqual([7, 8]);
  });
  it.each(providers)(
    "retains a known %s link after squash and stops rechecking merged links",
    async (provider: Provider) => {
      seed();
      useProvider(provider);
      replies(() => (provider === "github" ? [pull()] : [mr()]));
      await lookup();
      replies((url) => {
        if (url.pathname.includes("/commits/")) return [];
        return provider === "github"
          ? pull(7, {
              state: "closed",
              merged_at: "2026-10-02T12:00:00Z",
              closed_at: "2026-10-02T12:00:00Z",
              head: { sha: "b".repeat(40) },
              merge_commit_sha: "c".repeat(40),
            })
          : mr(7, { state: "merged", sha: "b".repeat(40), merge_commit_sha: "c".repeat(40) });
      });
      await lookup();
      expect(saved().at(-1)).toMatchObject({
        prLookup: { status: "linked" },
        pullRequests: [
          { provider, state: "merged", headSha: "b".repeat(40), mergeCommitSha: "c".repeat(40) },
        ],
      });
      http.mockClear();
      await lookup();
      expect(http).not.toHaveBeenCalled();
      expect(updates.at(-1)?.pullRequests[0].state).toBe("merged");
    },
  );
  it.each(["opened", "locked", "closed", "merged"])(
    "uses GitLab's %s state even when timestamps are absent",
    async (state) => {
      seed();
      useProvider("gitlab");
      replies(() => [mr(7, { state })]);
      await lookup();
      expect(saved().at(-1).pullRequests[0]).toMatchObject({
        state: state === "opened" || state === "locked" ? "open" : state,
        mergedAt: null,
        closedAt: null,
      });
    },
  );
  it.each([
    ["github", 404],
    ["gitlab", 404],
    ["github", 422],
  ] as const)(
    "replays %s links after restart when the old SHA returns HTTP %i and a closed request reopens",
    async (provider, status) => {
      seed({
        pullRequests: [stored(provider, { state: "closed", closedAt: "2026-10-01T12:00:00Z" })],
      });
      useProvider(provider);
      replies((url) =>
        url.pathname.includes("/commits/")
          ? Response.json({ message: `No commit found for SHA: ${sha}` }, { status })
          : provider === "github"
            ? pull()
            : mr(),
      );
      const relaunched = await restartedPullRequests();
      try {
        await relaunched.reconcileWorkPullRequests(
          agentDir,
          new AbortController().signal,
          () => {},
        );
        expect(saved().at(-1)).toMatchObject({
          prLookup: { status: "linked" },
          pullRequests: [{ provider, state: "open", closedAt: null }],
        });
      } finally {
        await summaries.flushWorkSummaries();
      }
    },
  );
  it("does not publish after cancellation or loss of the reconciliation lease", async () => {
    seed();
    const controller = new AbortController();
    http.mockImplementation(async () => {
      controller.abort();
      return Response.json({});
    });
    await expect(lookup(controller.signal)).rejects.toThrow();
    expect(() => saved()).toThrow();
    replies(() => [pull()]);
    await expect(
      lookup(undefined, () => {
        throw new Error("lease lost");
      }),
    ).rejects.toThrow("lease lost");
    expect(() => saved()).toThrow();
  });
  it("catches up a contributor whose journal has an older state", async () => {
    seed({
      pullRequests: [
        stored("github", {
          state: "merged",
          mergedAt: "2026-10-02T12:00:00Z",
          checkedAt: "2026-10-02T12:00:00Z",
        }),
      ],
    });
    seed({ workId: otherWorkId, sessionId: "second", pullRequests: [stored()] });
    replies(() => []);
    await lookup();
    expect(saved("second").at(-1).pullRequests[0].state).toBe("merged");
  });
  it("does not hide one failed known-link refresh behind another successful refresh", async () => {
    seed({ pullRequests: [stored(), stored("github", { number: 8, url: pull(8).html_url })] });
    replies((url) =>
      url.pathname.endsWith("/pulls/8") ? pull(8) : new Response(null, { status: 404 }),
    );
    await lookup();
    expect(saved().at(-1).prLookup.status).toBe("error");
    expect(saved().at(-1).pullRequests).toHaveLength(2);
  });
  it("starts with waiting data and prevents overlapping network passes", async () => {
    seed();
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    replies(async () => {
      expect(updates[0]).toMatchObject({ sha, pullRequests: [] });
      expect(updates[0].prLookup).toBeUndefined();
      await gate;
      return [pull()];
    });
    const first = lookup();
    const second = lookup();
    try {
      expect(first).toBe(second);
      await waitFor(() => expect(commitCalls()).toHaveLength(1));
    } finally {
      finish();
    }
    await first;
    expect(saved()).toHaveLength(1);
  });
  it.each([
    ["pending", () => {}, { status: "pending" }],
    [
      "unsupported",
      () => {
        remote("https://git.example.com/team/repo.git");
        http.mockImplementation(async () => new Response("<html>Sign in</html>"));
      },
      {
        status: "error",
        error: expect.stringContaining("no supported GitHub or GitLab API"),
        reason: "unsupported",
      },
    ],
    [
      "missing repository",
      () =>
        http.mockImplementation(async () =>
          Response.json(
            { message: "Not Found", documentation_url: "https://docs.github.com/rest" },
            { status: 404 },
          ),
        ),
      { status: "error", error: expect.stringContaining("could not find this repository") },
    ],
  ] as const)(
    "checks an aging commit less often and stops checking one without a PR after the upload window: %s",
    async (_result, respond, result) => {
      const day = 24 * 60 * 60 * 1000;
      const old = join(directory, "old.git");
      mkdirSync(old);
      seed({ recordedAt: new Date(Date.now() - day).toISOString() });
      seed({
        sha: "b".repeat(40),
        repository: old,
        recordedAt: new Date(Date.now() - 60 * day).toISOString(),
      });
      respond();
      // Every check starts by reading its repository's remote, before any provider request.
      const checked = () =>
        cli.git.mock.calls.map(([args]) => (args[1] === old ? "old" : "recent"));
      await lookup();
      expect(checked()).toEqual(["recent", "old"]);
      expect(saved().at(-1).repository).toBe(old);
      expect(saved().at(-1).prLookup).toEqual({ ...result, checkedAt: expect.any(String) });
      later();
      await lookup();
      expect(checked()).toEqual(["recent", "old"]);
      later(2 * 60 * 60 * 1000);
      await lookup();
      later(day);
      await lookup();
      expect(checked()).toEqual(["recent", "old", "recent", "recent"]);
    },
  );
  it("keeps refreshing a known PR after the upload window", async () => {
    const day = 24 * 60 * 60 * 1000;
    seed({
      recordedAt: new Date(Date.now() - 60 * day).toISOString(),
      prLookup: { status: "linked", checkedAt: new Date(Date.now() - 2 * day).toISOString() },
      pullRequests: [stored()],
    });
    replies((url) => (url.pathname.includes("/commits/") ? [] : pull()));
    await lookup();
    later(day);
    await lookup();
    expect(
      http.mock.calls.filter(([url]) => url.pathname === "/repos/team/repo/pulls/7"),
    ).toHaveLength(2);
  });
  it("retries an actionable failure saved by an earlier process once before backing off", async () => {
    const day = 24 * 60 * 60 * 1000;
    seed({
      recordedAt: new Date(Date.now() - 20 * day).toISOString(),
      prLookup: {
        status: "error",
        checkedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
        error: "GitHub authentication failed. Check the token for github.com.",
      },
    });
    await lookup();
    expect(commitCalls()).toHaveLength(1);
    expect(updates.at(-1)?.prLookup).toMatchObject({ status: "pending" });
    later();
    await lookup();
    expect(commitCalls()).toHaveLength(1);
  });
  it("moves a slow commit behind other commits on the next bounded pass", async () => {
    seed();
    const otherSha = "b".repeat(40);
    seed({ sha: otherSha });
    setSystemTime(Date.now());
    replies((url) => {
      if (url.pathname.includes(sha)) setSystemTime(Date.now() + 10_001);
      return [];
    });
    await lookup();
    expect(commitCalls()).toHaveLength(1);
    await lookup();
    expect(commitCalls().map((url) => url.pathname)).toEqual([
      `/repos/team/repo/commits/${sha}/pulls`,
      `/repos/team/repo/commits/${otherSha}/pulls`,
      `/repos/team/repo/commits/${sha}/pulls`,
    ]);
  });
  it("deduplicates a commit request across separate clones", async () => {
    seed();
    const secondRepository = join(directory, "second.git");
    mkdirSync(secondRepository);
    seed({ repository: secondRepository, sessionId: "second", workId: otherWorkId });
    await lookup();
    expect(cli.git).toHaveBeenCalledTimes(2);
    expect(commitCalls()).toHaveLength(1);
    expect(saved("second").at(-1).repository).toBe(secondRepository);
  });
  it("retains known links after malformed pages", async () => {
    seed({ pullRequests: [stored()] });
    replies((url) => (url.pathname.includes("/commits/") ? { unexpected: "response" } : pull()));
    await lookup();
    expect(saved().at(-1)).toMatchObject({
      prLookup: { status: "error", error: expect.stringContaining("invalid pull request pages") },
      pullRequests: [{ number: 7 }],
    });
  });
  it("reads changed journals and does not advance its checkpoint after a failed source read", async () => {
    seed();
    const reads = vi.spyOn(ledger, "readRecords");
    await lookup();
    expect(reads.mock.calls[0]).toEqual([agentDir, { type: "commit", modifiedSince: undefined }]);
    later();
    reads.mockImplementationOnce(() => {
      throw new Error("ledger unavailable");
    });
    await expect(lookup()).rejects.toThrow("ledger unavailable");
    const checkpoint = reads.mock.calls[1][1]?.modifiedSince;
    expect(checkpoint).toEqual(expect.any(Number));
    await lookup();
    expect(reads.mock.calls[2]).toEqual([agentDir, { type: "commit", modifiedSince: checkpoint }]);
    expect(commitCalls()).toHaveLength(2);
  });
});

describe("PR titles and author logins", () => {
  const titled = (provider: Provider) =>
    provider === "github"
      ? pull(7, { title: "Fix the login redirect", user: { login: "octocat", id: 1 } })
      : mr(7, { title: "Fix the login redirect", author: { username: "octocat", id: 1 } });
  it.each(providers)(
    "keeps the %s title and author it already receives across a restart",
    async (provider: Provider) => {
      seed();
      useProvider(provider);
      replies(() => [titled(provider)]);
      await lookup();
      // The repository identity and the commit's associations; display metadata needs no request of its own.
      expect(http).toHaveBeenCalledTimes(2);
      expect(saved().at(-1).pullRequests).toEqual([
        expect.objectContaining({ number: 7, title: "Fix the login redirect", author: "octocat" }),
      ]);
      const relaunched = await restartedPullRequests();
      expect(relaunched.readWorkPullRequestUpdates(agentDir)[0].pullRequests).toEqual([
        expect.objectContaining({
          provider,
          number: 7,
          title: "Fix the login redirect",
          author: "octocat",
        }),
      ]);
    },
  );
  it.each([
    ["github", {}],
    ["github", { title: "", user: { login: "" } }],
    ["github", { title: 42, user: "octocat" }],
    ["github", { title: null, user: { login: "a".repeat(256) } }],
    ["gitlab", {}],
    ["gitlab", { title: "", author: { username: "" } }],
    ["gitlab", { title: 42, author: "octocat" }],
    ["gitlab", { title: null, author: { username: "a".repeat(256) } }],
  ] as const)(
    "links a %s PR and leaves out a missing or malformed title and author: %j",
    async (provider, fields) => {
      seed();
      useProvider(provider);
      replies(() => [provider === "github" ? pull(7, fields) : mr(7, fields)]);
      await lookup();
      const [link] = saved().at(-1).pullRequests;
      expect(saved().at(-1).prLookup.status).toBe("linked");
      expect(link).toMatchObject({ provider, number: 7, state: "open" });
      expect(link).not.toHaveProperty("title");
      expect(link).not.toHaveProperty("author");
    },
  );
  it.each(providers)(
    "keeps the branch keys of a %s PR across a restart, so an unchanged check adds no row",
    async (provider: Provider) => {
      seed();
      useProvider(provider);
      const branch = "feature/ABC-12-add-jira";
      replies(() => [
        provider === "github"
          ? pull(7, { head: { sha, ref: branch } })
          : mr(7, { source_branch: branch }),
      ]);
      await lookup();
      const rows = saved().length;
      const relaunched = await restartedPullRequests();
      expect(relaunched.readWorkPullRequestUpdates(agentDir)[0].pullRequests).toEqual([
        expect.objectContaining({ provider, number: 7, branchIssueKeys: ["ABC-12"] }),
      ]);
      const checks = commitCalls().length;
      later();
      await relaunched.reconcileWorkPullRequests(agentDir, new AbortController().signal, () => {});
      expect(commitCalls().length).toBeGreaterThan(checks);
      expect(saved()).toHaveLength(rows);
    },
  );
  it.each(providers)(
    "keeps the Jira keys of a %s PR's head branch, not the branch name",
    async (provider: Provider) => {
      seed();
      useProvider(provider);
      const branch = "feature/ABC-12-and-DEF-3";
      replies(() => [
        provider === "github"
          ? pull(7, { head: { sha, ref: branch } })
          : mr(7, { source_branch: branch }),
      ]);
      await lookup();
      const [link] = saved().at(-1).pullRequests;
      expect(link.branchIssueKeys).toEqual(["ABC-12", "DEF-3"]);
      expect(JSON.stringify(saved().at(-1))).not.toContain(branch);
    },
  );
  it.each(providers)(
    "keeps reading %s links saved without them and adds them on the next check",
    async (provider: Provider) => {
      const id = String(provider === "github" ? pull().id : mr().id);
      // A link saved by an earlier version.
      seed({
        prLookup: { status: "linked", checkedAt: "2026-10-01T12:00:00Z" },
        pullRequests: [stored(provider, { id, repositoryId: "42" })],
      });
      useProvider(provider);
      const [before] = readWorkPullRequestUpdates(agentDir)[0].pullRequests;
      expect(before).toMatchObject({ provider, id, number: 7, state: "open" });
      expect(before).not.toHaveProperty("title");
      expect(before).not.toHaveProperty("author");
      replies(() => [titled(provider as Provider)]);
      await lookup();
      expect(saved().at(-1)).toMatchObject({
        prLookup: { status: "linked" },
        pullRequests: [{ id, number: 7, title: "Fix the login redirect", author: "octocat" }],
      });
    },
  );
});

describe("self-managed GitLab credentials", () => {
  it.each([
    ["GITLAB_HOST", "http://gitlab.internal.example"],
    ["GITLAB_HOST", "https://example.com/gitlab"],
    ["GITLAB_URI", "https://gitlab.internal.example"],
  ])("does not send a GITLAB_TOKEN configured for %s=%s to gitlab.com", async (name, value) => {
    seed();
    useProvider("gitlab");
    stubEnv(name, value);
    stubEnv("GITLAB_TOKEN", "self-managed-token");
    replies(() => [mr()]);
    await lookup();
    const sentToGitLabCom = http.mock.calls.filter(
      ([url, options]) =>
        url.host === "gitlab.com" && new Headers(options.headers).has("authorization"),
    );
    expect(sentToGitLabCom).toEqual([]);
  });
  it.each(["GITLAB_HOST", "GL_HOST", "GITLAB_URI"])(
    "keeps %s credentials on the configured host",
    async (name) => {
      seed();
      remote("https://gitlab.internal.example/team/repo.git");
      stubEnv(name, "https://gitlab.internal.example");
      stubEnv("GITLAB_TOKEN", "self-managed-token");
      await lookup();
      expect(http).toHaveBeenCalledTimes(2);
      for (const [url, options] of http.mock.calls) {
        expect(url.host).toBe("gitlab.internal.example");
        expect(url.pathname).toMatch(/^\/api\/v4\//);
        expect(new Headers(options.headers).get("authorization")).toBe("Bearer self-managed-token");
      }
    },
  );
  it.each([
    "",
    "http://gitlab.internal.example",
    "https://example.com/gitlab",
    "https://user:pass@example.com",
  ])("does not fall back from invalid GITLAB_HOST %j to a lower-priority host", async (value) => {
    seed();
    useProvider("gitlab");
    stubEnv("GITLAB_HOST", value);
    stubEnv("GL_HOST", "gitlab.com");
    stubEnv("GITLAB_TOKEN", "self-managed-token");
    cli.token.mockReturnValue("saved-cloud-token");
    await lookup();
    expect(http).toHaveBeenCalledTimes(2);
    for (const [, options] of http.mock.calls)
      expect(new Headers(options.headers).get("authorization")).toBe("Bearer saved-cloud-token");
  });
});

describe("commits the provider has not received yet", () => {
  it.each(["404 Project Not Found", "404 Not Found"])(
    "keeps GitLab %s as an access error",
    async (message) => {
      seed();
      useProvider("gitlab");
      replies(() => Response.json({ message }, { status: 404 }));
      await lookup();
      expect(saved().at(-1).prLookup.status).toBe("error");
    },
  );
  it("does not turn a missing GitLab repository into a pending commit", async () => {
    seed();
    useProvider("gitlab");
    http.mockResolvedValue(Response.json({ message: "404 Commit Not Found" }, { status: 404 }));
    await lookup();
    expect(saved().at(-1).prLookup.status).toBe("error");
  });
  it("keeps a GitLab commit waiting when GitLab does not know the SHA yet", async () => {
    seed();
    useProvider("gitlab");
    // GitLab answers an unknown SHA on /repository/commits/:sha/merge_requests with 404 "Commit Not Found".
    replies(() => Response.json({ message: "404 Commit Not Found" }, { status: 404 }));
    await lookup();
    expect(saved().at(-1).prLookup).toMatchObject({ status: "pending" });
    expect(saved().at(-1).prLookup.error).toBeUndefined();
  });
});

describe("provider pagination links", () => {
  it.each([{ id: "other/repo" }, { sha: "b".repeat(40) }])(
    "rejects changed GitLab route parameters: %j",
    async (changed) => {
      seed();
      useProvider("gitlab");
      replies((url) => {
        const next = new URL(url);
        next.search = new URLSearchParams({
          id: "team/subgroup/repo",
          page: "2",
          per_page: "100",
          sha,
          ...changed,
        }).toString();
        return Response.json([mr()], { headers: { link: `<${next.href}>; rel="next"` } });
      });
      await lookup();
      expect(commitCalls()).toHaveLength(1);
      expect(saved().at(-1).prLookup.status).toBe("error");
    },
  );
  it("follows GitHub's /repositories/:id next link for commit associations", async () => {
    seed();
    replies((url) => {
      if (
        url.pathname === `/repositories/42/commits/${sha}/pulls` &&
        url.searchParams.get("page") === "2"
      )
        return [pull(8)];
      const next = `https://api.github.com/repositories/42/commits/${sha}/pulls?per_page=100&page=2`;
      return Response.json([pull(7)], {
        headers: { link: `<${next}>; rel="next", <${next}>; rel="last"` },
      });
    });
    await lookup();
    expect(saved().at(-1).prLookup.error).toBeUndefined();
    expect(
      saved()
        .at(-1)
        .pullRequests.map((pr: { number: number }) => pr.number),
    ).toEqual([7, 8]);
  });
  it("keeps one checkedAt per lookup response across a clock-tick boundary", async () => {
    const iso = Date.prototype.toISOString;
    let tick = Date.parse("2026-10-01T12:00:00.000Z");
    try {
      seed();
      replies(() => [pull(7), pull(8)]);
      Date.prototype.toISOString = function () {
        return iso.call(new RealDate(tick++));
      };
      await lookup();
      const links = saved().at(-1).pullRequests;
      expect(links.map((pr: { number: number }) => pr.number)).toEqual([7, 8]);
      expect(new Set(links.map((pr: { checkedAt: string }) => pr.checkedAt)).size).toBe(1);
    } finally {
      Date.prototype.toISOString = iso;
    }
  });
  it("follows GitLab's next link when it repeats route parameters in the query", async () => {
    seed();
    useProvider("gitlab");
    replies((url) => {
      if (url.searchParams.get("page") === "2") return [mr(8, { id: 98008 })];
      const next = new URL(url);
      next.search = new URLSearchParams({
        id: "team/subgroup/repo",
        page: "2",
        per_page: "100",
        sha,
      }).toString();
      return Response.json([mr(7)], {
        headers: { link: `<${next.href}>; rel="next"`, "x-next-page": "2" },
      });
    });
    await lookup();
    expect(saved().at(-1).prLookup.error).toBeUndefined();
    expect(
      saved()
        .at(-1)
        .pullRequests.map((pr: { number: number }) => pr.number),
    ).toEqual([7, 8]);
  });
});

describe("repository renames", () => {
  it("keeps one link per provider PR and stops polling its old URL after the repository is renamed", async () => {
    const merged = pull(7, {
      id: 98731,
      state: "closed",
      merged_at: "2026-10-02T12:00:00Z",
      closed_at: "2026-10-02T12:00:00Z",
    });
    seed({
      prLookup: { status: "linked", checkedAt: "2026-10-01T12:00:00Z" },
      pullRequests: [
        stored("github", {
          id: "98731",
          repositoryId: "42",
          url: "https://github.com/team/old/pull/7",
          repository: "team/old",
        }),
      ],
    });
    remote("https://github.com/team/old.git");
    http.mockImplementation(async (url) => {
      // GitHub redirects old-name API paths to /repositories/:id on the same origin.
      if (url.pathname === "/repos/team/old")
        return new Response(null, {
          status: 301,
          headers: { location: "https://api.github.com/repositories/42" },
        });
      if (url.pathname === "/repositories/42")
        return Response.json({
          id: 42,
          full_name: "team/repo",
          html_url: "https://github.com/team/repo",
        });
      if (url.pathname === "/repos/team/old/pulls/7")
        return new Response(null, {
          status: 301,
          headers: { location: "https://api.github.com/repositories/42/pulls/7" },
        });
      if (url.pathname === "/repositories/42/pulls/7") return Response.json(merged);
      if (url.pathname === `/repos/team/repo/commits/${sha}/pulls`) return Response.json([merged]);
      return new Response(null, { status: 404 });
    });
    await lookup();
    expect(
      saved()
        .at(-1)
        .pullRequests.map((pr: { id: string; url: string; state: string }) => [
          pr.id,
          pr.url,
          pr.state,
        ]),
    ).toEqual([["98731", "https://github.com/team/repo/pull/7", "merged"]]);
    http.mockClear();
    await lookup();
    expect(http).not.toHaveBeenCalled();
  });
});

describe("unchanged lookup results", () => {
  it("does not append another commit row when a pass finds the same links", async () => {
    seed();
    replies(() => [pull()]);
    for (let pass = 0; pass < 3; pass++) await lookup();
    expect(saved().filter((row) => row.type === "commit")).toHaveLength(1);
  });
  it("does not append a row per commit on every pass while the provider is rate limited", async () => {
    for (let index = 0; index < 20; index++) seed({ sha: index.toString(16).padStart(40, "0") });
    // The 429 pauses this host for the hour the response asks for, and the pause lives in
    // provider-api's module state for the rest of the run; use a host no other case touches
    // so a shuffled order cannot carry the cooldown into an unrelated lookup.
    remote("https://paused.example/team/repo.git");
    stubEnv("GH_HOST", "paused.example");
    http.mockImplementation(
      async () => new Response(null, { status: 429, headers: { "retry-after": "3600" } }),
    );
    await lookup();
    const rows = saved().length;
    for (let pass = 0; pass < 5; pass++) await lookup();
    expect(saved()).toHaveLength(rows);
  });
});

describe("saved check times", () => {
  const day = 24 * 60 * 60 * 1000;
  const checks = () => JSON.parse(ledger.getNote(agentDir, "agent", "pr-checks") ?? "null");
  // An earlier rate-limit case pauses github.com for an hour; use a host no other case touches.
  beforeEach(() => {
    remote("https://checks.example/team/repo.git");
    stubEnv("GH_HOST", "checks.example");
  });
  /** A new process: the same journals and check cache, with fresh module state. */
  async function restartedLookup(): Promise<void> {
    const restarted = await restartedPullRequests();
    try {
      await restarted.reconcileWorkPullRequests(agentDir, new AbortController().signal, () => {});
    } finally {
      await summaries.flushWorkSummaries();
    }
  }
  it("imports an unchanged legacy check without rewriting the legacy file", async () => {
    seed({
      recordedAt: new Date(Date.now() - day).toISOString(),
      prLookup: {
        status: "pending",
        checkedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      },
    });
    const path = join(agentDir, "work-attribution", "pr-checks.json");
    const body = `${JSON.stringify({ [repository]: { [sha]: new Date().toISOString() } })}\n`;
    writeFileSync(path, body);
    await lookup();
    expect(commitCalls()).toHaveLength(0);
    expect(ledger.getNote(agentDir, "agent", "pr-checks")).toBe(body);
    expect(readFileSync(path, "utf8")).toBe(body);
  });
  it("uses an authoritative empty check note instead of a later legacy cache", async () => {
    seed({
      recordedAt: new Date(Date.now() - day).toISOString(),
      prLookup: {
        status: "pending",
        checkedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      },
    });
    ledger.setNote(agentDir, "agent", "pr-checks", "{}\n");
    writeFileSync(
      join(agentDir, "work-attribution", "pr-checks.json"),
      JSON.stringify({ [repository]: { [sha]: new Date().toISOString() } }),
    );
    await restartedLookup();
    expect(commitCalls()).toHaveLength(1);
  });
  it("persists an empty first pass without creating a JSON cache", async () => {
    await lookup();
    expect(ledger.getNote(agentDir, "agent", "pr-checks")).toBe("{}\n");
    expect(existsSync(join(agentDir, "work-attribution", "pr-checks.json"))).toBe(false);
  });
  it("refuses the cache write when its lease expires while entering the transaction", async () => {
    const backend = ledger.backendFor(agentDir);
    const transaction = backend.tx;
    let expired = false;
    vi.spyOn(backend, "tx").mockImplementation(<T>(action: () => T): T => {
      expired = true;
      return transaction(action);
    });
    await expect(
      lookup(undefined, () => {
        if (expired) throw new Error("lease expired");
      }),
    ).rejects.toThrow("lease expired");
    expect(ledger.getNote(agentDir, "agent", "pr-checks")).toBeUndefined();
  });
  it("keeps the backoff of an unchanged result across a restart", async () => {
    seed({ recordedAt: new Date().toISOString() });
    await lookup();
    later(day);
    // Due a day later; the unchanged pending result is not appended.
    await lookup();
    expect(commitCalls()).toHaveLength(2);
    later(60 * 60 * 1000);
    // One hour later, this process and a new one both wait out the backoff of about 1.6 hours.
    await lookup();
    await restartedLookup();
    expect(commitCalls()).toHaveLength(2);
    expect(saved().filter((row) => row.type === "commit")).toHaveLength(1);
    expect(checks()).toEqual({ [repository]: { [sha]: expect.any(String) } });
  });
  it("keeps unchanged check times and imported commits after a legacy journal disappears", async () => {
    const other = "b".repeat(40);
    const recordedAt = new Date(Date.now() - day).toISOString();
    seed({ recordedAt });
    seed({ sha: other, sessionId: "second", recordedAt }, true);
    await lookup();
    expect(checks()).toEqual({
      [repository]: { [sha]: expect.any(String), [other]: expect.any(String) },
    });
    const writes = vi.spyOn(ledger.backendFor(agentDir), "putNote");
    later();
    // Neither commit is due again, so the cache note is not rewritten.
    await lookup();
    expect(writes).not.toHaveBeenCalled();
    rmSync(join(agentDir, "work-attribution", "transitions"), { recursive: true });
    expect(existsSync(join(agentDir, "work-attribution", "second.jsonl"))).toBe(false);
    // File removal is not retraction evidence: the accepted commit remains authoritative.
    await restartedLookup();
    expect(commitCalls()).toHaveLength(2);
    expect(
      summaries.readWorkRecords(agentDir).some((row) => row.type === "commit" && row.sha === other),
    ).toBe(true);
    expect(checks()).toEqual({
      [repository]: { [sha]: expect.any(String), [other]: expect.any(String) },
    });
  });
  it("drops a saved check time once it no longer delays a lookup", async () => {
    seed({ recordedAt: new Date(Date.now() - day).toISOString() });
    replies(() => [
      pull(7, {
        html_url: "https://checks.example/team/repo/pull/7",
        state: "closed",
        merged_at: "2026-10-02T12:00:00Z",
        closed_at: "2026-10-02T12:00:00Z",
      }),
    ]);
    await lookup();
    expect(checks()).toEqual({ [repository]: { [sha]: expect.any(String) } });
    // A merged link is settled and never checked again; its check time expires after the longest backoff.
    later(day);
    await lookup();
    expect(commitCalls()).toHaveLength(1);
    expect(checks()).toEqual({});
  });
});

describe("lookup failure reasons", () => {
  it.each([
    ["an authentication failure", () => new Response(null, { status: 401 }), undefined],
    ["a server error", () => new Response(null, { status: 503 }), "retry"],
    [
      "a rate limit",
      () => new Response(null, { status: 429, headers: { "retry-after": "60" } }),
      "retry",
    ],
    [
      "a network failure",
      () => {
        throw new TypeError("fetch failed");
      },
      "retry",
    ],
    ["an invalid response", () => new Response("not json"), "retry"],
  ] as const)("saves %s with its reason", async (name, reply, reason) => {
    // Rate limits pause a whole host; give every case its own.
    const host = `${name.replaceAll(" ", "-")}.example`;
    seed();
    remote(`https://${host}/team/repo.git`);
    stubEnv("GH_HOST", host);
    http.mockImplementation(async () => reply());
    await lookup();
    expect(saved().at(-1).prLookup).toEqual({
      status: "error",
      checkedAt: expect.any(String),
      error: expect.any(String),
      ...(reason ? { reason } : {}),
    });
    expect(readWorkPullRequestUpdates(agentDir)[0].prLookup?.reason).toBe(reason);
  });
  it("keeps the remote's own host when SSH config sends it to another address", async () => {
    seed();
    remote("git@gitlab.ssh.example:team/repo.git");
    cli.token.mockImplementation((host) =>
      host === "gitlab.ssh.example" ? "saved-token" : undefined,
    );
    cli.auth.mockImplementation(async (command, args) =>
      command === "ssh" && args.join(" ") === "-G gitlab.ssh.example"
        ? "user git\nhostname 10.0.0.5\nport 22\n"
        : undefined,
    );
    http.mockImplementation(async (url) => {
      // The HTTPS API is served only under the web host; the SSH address has no matching certificate.
      if (url.host !== "gitlab.ssh.example") throw new TypeError("fetch failed");
      if (url.pathname.startsWith("/api/v3/")) return new Response("not found", { status: 404 });
      if (!url.pathname.includes("/commits/"))
        return Response.json({
          id: 42,
          path_with_namespace: "team/repo",
          web_url: "https://gitlab.ssh.example/team/repo",
        });
      return Response.json([
        mr(7, { web_url: "https://gitlab.ssh.example/team/repo/-/merge_requests/7" }),
      ]);
    });
    await lookup();
    expect(saved().at(-1).prLookup).toMatchObject({ status: "linked" });
  });
  it("resolves an SSH host alias before choosing the provider", async () => {
    seed();
    remote("git@github-work:team/repo.git");
    // Rate limits pause a whole host; use one no other case touches.
    stubEnv("GH_HOST", "alias.github.example");
    cli.auth.mockImplementation(async (command, args) =>
      command === "ssh" && args.join(" ") === "-G github-work"
        ? "user git\nhostname alias.github.example\nport 22\n"
        : undefined,
    );
    replies(() => [pull(7, { html_url: "https://alias.github.example/team/repo/pull/7" })]);
    await lookup();
    expect(saved().at(-1).prLookup.status).toBe("linked");
    expect(commitCalls()[0].host).toBe("alias.github.example");
  });
  it("marks a repository without GitHub or GitLab as unsupported in work lookups", async () => {
    // The Kimchi original also checks the branch lookup (branch-status.ts), which stayed in Kimchi.
    seed();
    remote("https://bitbucket.org/team/repo.git");
    http.mockImplementation(async () => new Response(null, { status: 404 }));
    await lookup();
    expect(saved().at(-1).prLookup).toMatchObject({ status: "error", reason: "unsupported" });
  });
  it("keeps a Bitbucket repository unsupported when gh returns a token for its host", async () => {
    // The Kimchi original also checks the branch lookup (branch-status.ts), which stayed in Kimchi.
    seed();
    remote("https://bitbucket.org/team/repo.git");
    // gh returns GH_ENTERPRISE_TOKEN for any host that is not github.com.
    cli.auth.mockImplementation(async (command, args) =>
      command === "gh" && args.join(" ") === "auth token --hostname bitbucket.org"
        ? "enterprise-token"
        : undefined,
    );
    http.mockImplementation(async () => new Response("<html>Not Found</html>", { status: 404 }));
    await lookup();
    expect(saved().at(-1).prLookup).toMatchObject({ status: "error", reason: "unsupported" });
    expect(http.mock.calls.every(([url]) => !url.pathname.startsWith("/api/v4/"))).toBe(true);
  });
});

describe("discovery order", () => {
  // An earlier rate-limit case pauses github.com for an hour; use a host no other case touches.
  beforeEach(() => {
    remote("https://order.example/team/repo.git");
    stubEnv("GH_HOST", "order.example");
  });
  it("looks a new push up before refreshing known links when a pass runs out of time", async () => {
    const old = "b".repeat(40);
    const pushed = "c".repeat(40);
    const seconds = (value: number) => new Date(Date.now() - value * 1000).toISOString();
    seed({
      sha: old,
      recordedAt: "2026-10-01T12:00:00Z",
      prLookup: { status: "linked", checkedAt: "2026-10-01T12:00:00Z" },
      pullRequests: [stored()],
    });
    // The push was first looked up before its PR opened.
    seed({
      sha: pushed,
      recordedAt: seconds(32),
      prLookup: { status: "pending", checkedAt: seconds(30) },
    });
    replies((url) => {
      // A slow provider spends the whole pass on the known link.
      if (url.pathname.includes(old)) setSystemTime(Date.now() + 11_000);
      return url.pathname.includes(pushed)
        ? [pull(8, { head: { sha: pushed, ref: "feature" } })]
        : [pull()];
    });
    await lookup();
    expect(commitCalls().map((url) => url.pathname.split("/").at(-2))).toContain(pushed);
  });
});

describe("discovery starvation", () => {
  // An earlier rate-limit case pauses github.com for an hour; use a host no other case touches.
  beforeEach(() => {
    remote("https://starve.example/team/repo.git");
    stubEnv("GH_HOST", "starve.example");
  });
  it("eventually refreshes a known link while pending pushes keep consuming the pass budget", async () => {
    const known = "b".repeat(40);
    const first = "c".repeat(40);
    const second = "d".repeat(40);
    const seconds = (value: number) => new Date(Date.now() - value * 1000).toISOString();
    seed({
      sha: known,
      recordedAt: "2026-10-01T12:00:00Z",
      prLookup: { status: "linked", checkedAt: "2026-10-01T12:00:00Z" },
      pullRequests: [stored()],
    });
    seed({
      sha: first,
      recordedAt: seconds(63),
      prLookup: { status: "pending", checkedAt: seconds(60) },
    });
    seed({
      sha: second,
      recordedAt: seconds(63),
      prLookup: { status: "pending", checkedAt: seconds(60) },
    });
    replies((url) => {
      // Every pending-push lookup burns the whole pass budget.
      if (url.pathname.includes(first) || url.pathname.includes(second))
        setSystemTime(Date.now() + 11_000);
      return [pull()];
    });
    await lookup();
    later();
    await lookup();
    const calls = commitCalls().map((url) => url.pathname.split("/").at(-2));
    // The pending pushes are being served across passes...
    expect(calls).toContain(first);
    // ...but the known link must eventually get its turn too.
    expect(calls).toContain(known);
  });

  it("notices merges of multiple known PRs while slow pending pushes keep arriving", async () => {
    const known = ["d".repeat(40), "e".repeat(40)];
    for (const [index, sha] of known.entries())
      seed({
        sha,
        recordedAt: "2026-10-01T12:00:00Z",
        prLookup: { status: "linked", checkedAt: "2026-10-01T12:00:00Z" },
        pullRequests: [
          stored("github", {
            number: index + 7,
            host: "starve.example",
            url: `https://starve.example/team/repo/pull/${index + 7}`,
          }),
        ],
      });
    let deadline = 0;
    const advance = () => {
      // A slow provider burns a large fixed slice per request. When the remaining budget
      // cannot fit a whole slice, the clock jumps PAST the deadline before the request
      // fails: landing exactly on the deadline would leave the pass's own (a millisecond
      // later) budget check still open, so the pass would keep issuing lookups that all
      // fail and poison the known links' retry back-off for a day.
      const duration = deadline - Date.now();
      setSystemTime(Date.now() + Math.min(4900, duration) + (duration < 4900 ? 1_000 : 0));
      if (duration < 4900) throw new Error("Simulated request timeout");
    };
    replies((url) => {
      advance();
      const index = known.findIndex((knownSha) => url.pathname.includes(knownSha));
      return index < 0
        ? []
        : [
            pull(index + 7, {
              html_url: `https://starve.example/team/repo/pull/${index + 7}`,
              state: "closed",
              merged_at: new Date(Date.now() - 1000).toISOString(),
            }),
          ];
    });
    const respond = http.getMockImplementation();
    if (!respond) throw new Error("Missing provider fixture");
    http.mockImplementation(async (url, options) => {
      if (!url.pathname.includes("/commits/")) advance();
      return respond(url, options);
    });
    for (let pass = 0; pass < 4; pass++) {
      for (let index = 0; index < 2; index++)
        seed({
          sha: (pass * 2 + index + 1).toString(16).padStart(40, "0"),
          recordedAt: new Date(Date.now() - 63_000).toISOString(),
          prLookup: { status: "pending", checkedAt: new Date(Date.now() - 60_000).toISOString() },
        });
      deadline = Date.now() + 10_000;
      await lookup();
      later();
    }
    for (const knownSha of known)
      expect(
        readWorkPullRequestUpdates(agentDir).find((row) => row.sha === knownSha)?.pullRequests[0]
          .state,
      ).toBe("merged");
  });
});

describe("paged durable pull-request reads", () => {
  it("hydrates to the same snapshot as a fresh synchronous reader and then reports no changes", async () => {
    seed({
      recordedAt: "2026-10-01T12:00:00Z",
      prLookup: { status: "linked", checkedAt: "2026-10-01T12:00:00Z" },
      pullRequests: [stored()],
    });
    expect(readWorkPullRequestChanges(agentDir)).toEqual([]);
    await hydrateWorkPullRequestUpdates(agentDir);
    const hydrated = workPullRequestSnapshot(agentDir);
    const fresh = await restartedPullRequests();
    expect(hydrated).toEqual(fresh.readWorkPullRequestUpdates(agentDir));
    expect(readWorkPullRequestChanges(agentDir)).toEqual([]);
  });

  it("keeps the legacy full read complete during an in-flight hydration", async () => {
    for (let index = 0; index < 80; index++) seed({ sha: index.toString(16).padStart(40, "0") });
    const hydration = hydrateWorkPullRequestUpdates(agentDir);
    expect(readWorkPullRequestUpdates(agentDir)).toHaveLength(80);
    await hydration;
  });

  it("hands a row appended between hydration pages to the next change read", async () => {
    for (let index = 0; index < 40; index++) seed({ sha: index.toString(16).padStart(40, "0") });
    const lateSha = "f".repeat(40);
    const backend = ledger.backendFor(agentDir);
    const typedPager = backend.readRecordsTypePage;
    if (!typedPager) throw new Error("typed pager missing from the current backend");
    const original = typedPager.bind(backend);
    let appended = false;
    vi.spyOn(backend, "readRecordsTypePage").mockImplementation((...args) => {
      const page = original(...args);
      if (!appended) {
        appended = true;
        seed({ sha: lateSha });
      }
      return page;
    });
    await hydrateWorkPullRequestUpdates(agentDir);
    expect(workPullRequestSnapshot(agentDir).some((row) => row.sha === lateSha)).toBe(false);
    const changed = readWorkPullRequestChanges(agentDir);
    expect(changed.map((row) => row.sha)).toEqual([lateSha]);
    expect(workPullRequestSnapshot(agentDir)).toHaveLength(41);
    expect(readWorkPullRequestChanges(agentDir)).toEqual([]);
  });

  it("delivers a commit appended before a legacy full read to the next change read", async () => {
    seed({ recordedAt: "2026-10-01T12:00:00Z" });
    await hydrateWorkPullRequestUpdates(agentDir);
    expect(readWorkPullRequestChanges(agentDir)).toEqual([]);
    const newSha = "b".repeat(40);
    seed({ sha: newSha, recordedAt: "2026-10-01T12:00:00Z" });
    expect(readWorkPullRequestUpdates(agentDir).some((row) => row.sha === newSha)).toBe(true);
    const changed = readWorkPullRequestChanges(agentDir);
    expect(changed.map((row) => row.sha)).toEqual([newSha]);
    expect(readWorkPullRequestChanges(agentDir)).toEqual([]);
  });

  it("keeps a synchronous read made while hydration yields", async () => {
    const sharedSha = "e".repeat(40);
    seed({ sha: sharedSha, cwd: "/repo/old", recordedAt: "2026-10-01T12:00:00Z" });
    const backend = ledger.backendFor(agentDir);
    const typedPager = backend.readRecordsTypePage;
    if (!typedPager) throw new Error("typed pager missing from the current backend");
    const original = typedPager.bind(backend);
    let interfered = false;
    vi.spyOn(backend, "readRecordsTypePage").mockImplementation((...args) => {
      const page = original(...args);
      if (!interfered) {
        interfered = true;
        seed({ sha: sharedSha, cwd: "/repo/new", recordedAt: "2026-10-01T12:00:00Z" });
        readWorkPullRequestUpdates(agentDir);
      }
      return page;
    });
    await hydrateWorkPullRequestUpdates(agentDir);
    expect(workPullRequestSnapshot(agentDir).find((row) => row.sha === sharedSha)?.cwd).toBe(
      "/repo/new",
    );
  });

  it("delivers one update when two revisions arrive in one window", async () => {
    const sharedSha = "c".repeat(40);
    seed({ sha: sharedSha, cwd: "/repo/first", recordedAt: "2026-10-01T12:00:00Z" });
    await hydrateWorkPullRequestUpdates(agentDir);
    expect(readWorkPullRequestChanges(agentDir)).toEqual([]);
    seed({ sha: sharedSha, cwd: "/repo/second", recordedAt: "2026-10-01T12:00:00Z" });
    seed({ sha: sharedSha, cwd: "/repo/third", recordedAt: "2026-10-01T12:00:00Z" });
    const changed = readWorkPullRequestChanges(agentDir);
    expect(changed).toHaveLength(1);
    expect(changed[0].cwd).toBe("/repo/third");
  });

  it("lets a joining caller abort while the shared preload keeps running", async () => {
    for (let index = 0; index < 60; index++) seed({ sha: index.toString(16).padStart(40, "0") });
    const first = hydrateWorkPullRequestUpdates(agentDir);
    const controller = new AbortController();
    const joined = hydrateWorkPullRequestUpdates(agentDir, controller.signal);
    controller.abort();
    await expect(joined).rejects.toMatchObject({ name: "AbortError" });
    await first;
    expect(workPullRequestSnapshot(agentDir)).toHaveLength(60);
  });

  it("waits for a preload that starts just after the pass begins", async () => {
    for (let index = 0; index < 200; index++) seed({ sha: index.toString(16).padStart(40, "0") });
    const controller = new AbortController();
    let preloading = true;
    const backend = ledger.backendFor(agentDir);
    const readRecords = backend.readRecords.bind(backend);
    let readWhilePreloading = false;
    vi.spyOn(backend, "readRecords").mockImplementation((...args) => {
      if (preloading) readWhilePreloading = true;
      return readRecords(...args);
    });
    const pass = reconcileWorkPullRequests(agentDir, controller.signal, () => {});
    const hydration = hydrateWorkPullRequestUpdates(agentDir).finally(() => {
      preloading = false;
    });
    await Promise.all([pass, hydration]);
    expect(readWhilePreloading).toBe(false);
  });

  it("delivers only the changed commit after a durable lookup append", async () => {
    seed({ recordedAt: "2026-10-01T12:00:00Z" });
    await hydrateWorkPullRequestUpdates(agentDir);
    expect(readWorkPullRequestChanges(agentDir)).toEqual([]);
    seed({
      recordedAt: "2026-10-01T12:00:00Z",
      prLookup: { status: "linked", checkedAt: "2026-10-01T12:00:00Z" },
      pullRequests: [stored()],
    });
    const changed = readWorkPullRequestChanges(agentDir);
    expect(changed).toHaveLength(1);
    expect(changed[0].pullRequests[0]).toMatchObject({ number: 7, state: "open" });
    expect(readWorkPullRequestChanges(agentDir)).toEqual([]);
  });

  it("delivers a PR-list change even when the lookup metadata repeats", async () => {
    seed({
      recordedAt: "2026-10-01T12:00:00Z",
      prLookup: { status: "linked", checkedAt: "2026-10-01T12:00:00Z" },
      pullRequests: [stored()],
    });
    await hydrateWorkPullRequestUpdates(agentDir);
    expect(readWorkPullRequestChanges(agentDir)).toEqual([]);
    seed({
      recordedAt: "2026-10-01T12:00:00Z",
      prLookup: { status: "linked", checkedAt: "2026-10-01T12:00:00Z" },
      pullRequests: [stored("github", { checkedAt: "2026-10-01T13:00:00Z" })],
    });
    const changed = readWorkPullRequestChanges(agentDir);
    expect(changed).toHaveLength(1);
    expect(changed[0].pullRequests[0].checkedAt).toBe("2026-10-01T13:00:00Z");
  });

  it("shares one hydration between concurrent callers", async () => {
    seed();
    const backend = ledger.backendFor(agentDir);
    const pages = vi.spyOn(backend, "readRecordsTypePage");
    const first = hydrateWorkPullRequestUpdates(agentDir);
    const second = hydrateWorkPullRequestUpdates(agentDir);
    expect(second).toBe(first);
    await Promise.all([first, second]);
    expect(pages).toHaveBeenCalledTimes(1);
    expect(workPullRequestSnapshot(agentDir)).toHaveLength(1);
  });

  it("aborts a partial hydration and retries it completely", async () => {
    for (let index = 0; index < 40; index++) seed({ sha: index.toString(16).padStart(40, "0") });
    const controller = new AbortController();
    const backend = ledger.backendFor(agentDir);
    const typedPager = backend.readRecordsTypePage;
    if (!typedPager) throw new Error("typed pager missing from the current backend");
    const original = typedPager.bind(backend);
    vi.spyOn(backend, "readRecordsTypePage").mockImplementation((...args) => {
      const page = original(...args);
      controller.abort();
      return page;
    });
    await expect(hydrateWorkPullRequestUpdates(agentDir, controller.signal)).rejects.toThrow();
    expect(readWorkPullRequestChanges(agentDir)).toEqual([]);
    expect(workPullRequestSnapshot(agentDir)).toEqual([]);
    await hydrateWorkPullRequestUpdates(agentDir);
    expect(workPullRequestSnapshot(agentDir)).toHaveLength(40);
  });

  it("makes an inline pass wait for hydration instead of starting another historical scan", async () => {
    seed();
    const backend = ledger.backendFor(agentDir);
    const reads: { modifiedSince?: number }[] = [];
    const original = backend.readRecords.bind(backend);
    vi.spyOn(backend, "readRecords").mockImplementation((opts, checkBudget) => {
      reads.push(opts);
      return original(opts, checkBudget);
    });
    const hydration = hydrateWorkPullRequestUpdates(agentDir);
    const pass = lookup();
    await Promise.all([hydration, pass]);
    expect(reads.some((opts) => opts.modifiedSince !== undefined)).toBe(true);
  });

  it("stops waiting for hydration when the inline pass's own signal aborts", async () => {
    for (let index = 0; index < 80; index++) seed({ sha: index.toString(16).padStart(40, "0") });
    const backend = ledger.backendFor(agentDir);
    const pages = vi.spyOn(backend, "readRecordsTypePage");
    const hydration = hydrateWorkPullRequestUpdates(agentDir);
    const controller = new AbortController();
    const pass = reconcileWorkPullRequests(
      agentDir,
      controller.signal,
      () => {},
      () => {},
    );
    controller.abort();
    await expect(pass).rejects.toThrow();
    expect(pages).not.toHaveBeenCalled();
    await hydration;
  });

  it("falls back to the inline pass's own read after hydration fails", async () => {
    seed();
    const backend = ledger.backendFor(agentDir);
    vi.spyOn(backend, "readRecordsTypePage").mockImplementationOnce(() => {
      throw new Error("transient read failure");
    });
    const hydration = hydrateWorkPullRequestUpdates(agentDir);
    const pass = lookup();
    await expect(hydration).rejects.toThrow("transient read failure");
    await pass;
    expect(updates.length).toBeGreaterThan(0);
    expect(workPullRequestSnapshot(agentDir)).toHaveLength(1);
  });
});
