import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import { importJournals } from "../../src/ledger/import.js";
import { createMemoryRecords } from "../../src/ledger/memory-records.js";
import {
  capture,
  closeBackends,
  readWorkHead,
  readWorkSummary,
  rebuildWork,
  useBackendFactory,
} from "../../src/ledger/records.js";
import { pinAgentDir } from "../../src/ledger/store.js";
import type { WorkRecord } from "../../src/ledger/work-record.js";

/**
 * One import batch that holds several records of the same projection row: the request, its
 * dispatch and its response, or a commit and its later pull-request lookup. Each record adds
 * fields to the row, so the batch's fold must merge every record onto the row the earlier
 * records of the same batch produced. The reference is the same records captured one at a
 * time, and the whole-work rebuild from the stored records.
 */

const WORK = "11111111-1111-4111-8111-111111111111";
const SESSION = "session-batch-fold";

const base = { version: 1 as const, workId: WORK, sessionId: SESSION };

const RECORDS: WorkRecord[] = [
  { ...base, type: "work", cwd: "/src/app", recordedAt: "2026-10-01T00:00:00.000Z" },
  {
    ...base,
    type: "request",
    requestId: "req-1",
    provider: "example-provider",
    model: "example-model",
    modelSource: "catalog",
    scope: { organization: "org-1", account: "account-1" },
    startedAt: "2026-10-01T00:01:00.000Z",
    recordedAt: "2026-10-01T00:01:00.000Z",
  },
  {
    ...base,
    type: "request_dispatch",
    requestId: "req-1",
    dispatchId: "dispatch-1",
    dispatchedAt: "2026-10-01T00:01:01.000Z",
    recordedAt: "2026-10-01T00:01:01.000Z",
  },
  {
    ...base,
    type: "request_response",
    requestId: "req-1",
    responseId: "resp-1",
    status: 200,
    recordedAt: "2026-10-01T00:01:05.000Z",
  },
  {
    ...base,
    type: "commit",
    sha: "a".repeat(40),
    repository: "/src/app/.git",
    worktree: "/src/app",
    paths: ["src/one.ts", "src/two.ts"],
    transitionIds: ["transition-1", "transition-2"],
    recordedAt: "2026-10-01T00:02:00.000Z",
  },
  {
    ...base,
    type: "commit",
    sha: "a".repeat(40),
    repository: "/src/app/.git",
    worktree: "/src/app",
    pullRequests: [
      {
        provider: "github",
        host: "github.com",
        id: "PR_kwDOExampleExample1",
        url: "https://github.com/example/repo/pull/7",
        number: 7,
        state: "open",
        checkedAt: "2026-10-01T00:03:00.000Z",
      },
    ],
    prLookup: { status: "found", checkedAt: "2026-10-01T00:03:00.000Z" },
    recordedAt: "2026-10-01T00:03:00.000Z",
  },
];

const dirs: string[] = [];
function agentDir(): string {
  const dir = pinAgentDir(mkdtempSync(join(tmpdir(), "kimchi-batch-fold-")));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  useBackendFactory(null);
  closeBackends();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The projection without its publication time, which differs between any two folds. */
function projection(dir: string) {
  const head = readWorkHead(dir, WORK);
  return {
    summary: readWorkSummary(dir, WORK),
    logs: head?.logs,
    latest: head?.latest,
    pullRequests: head?.pullRequests,
  };
}

async function importedInOneBatch(): Promise<string> {
  const dir = agentDir();
  const folder = join(dir, "work-attribution");
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "session.jsonl"),
    RECORDS.map((record) => `${JSON.stringify(record)}\n`).join(""),
  );
  const result = await importJournals(dir);
  expect(result.imported).toBe(RECORDS.length);
  return dir;
}

function capturedOneByOne(): string {
  const dir = agentDir();
  for (const record of RECORDS) capture(dir, structuredClone(record), "/captured");
  return dir;
}

for (const [name, factory] of [
  ["memory backend", () => createMemoryRecords()],
  ["SQLite backend", null],
] as const) {
  describe(`several records of one row in one import batch (${name})`, () => {
    it("keeps every field of the request row and of the commit row", async () => {
      useBackendFactory(factory);
      const dir = await importedInOneBatch();
      const summary = readWorkSummary(dir, WORK);
      expect(summary?.requests).toEqual([
        {
          sessionId: SESSION,
          requestId: "req-1",
          provider: "example-provider",
          model: "example-model",
          modelSource: "catalog",
          scope: { organization: "org-1", account: "account-1" },
          startedAt: "2026-10-01T00:01:00.000Z",
          dispatchId: "dispatch-1",
          dispatchedAt: "2026-10-01T00:01:01.000Z",
          responseId: "resp-1",
          status: 200,
          recordedAt: "2026-10-01T00:01:05.000Z",
        },
      ]);
      expect(summary?.commits).toHaveLength(1);
      expect(summary?.commits[0]).toMatchObject({
        paths: ["src/one.ts", "src/two.ts"],
        transitionIds: ["transition-1", "transition-2"],
        prLookup: { status: "found", checkedAt: "2026-10-01T00:03:00.000Z" },
      });
      expect(summary?.commits[0].pullRequests).toHaveLength(1);
    });

    it("publishes the projection that capturing the same records one at a time does", async () => {
      useBackendFactory(factory);
      const imported = projection(await importedInOneBatch());
      const captured = projection(capturedOneByOne());
      expect(imported).toEqual(captured);
    });

    it("publishes the projection the whole-work rebuild derives from the stored records", async () => {
      useBackendFactory(factory);
      const dir = await importedInOneBatch();
      const folded = projection(dir);
      rebuildWork(dir, WORK);
      expect(folded).toEqual(projection(dir));
    });
  });
}
