import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "bun:test";
import { importJournals, importSpool } from "../../src/ledger/import.js";
import { createMemoryRecords } from "../../src/ledger/memory-records.js";
import {
  capture,
  closeBackends,
  ledgerSessionInfo,
  readRecords,
  spoolFilePath,
  useBackendFactory,
} from "../../src/ledger/records.js";
import type { WorkRecord } from "../../src/ledger/work-record.js";

/**
 * Which work a session resumes on. A capture that found the writer busy parks its record in
 * the spool, and the next pass imports it after records the session captured later, so the
 * stored order no longer is the capture order. The session's current work is the one it
 * recorded last, not the one that reached the ledger last.
 */

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const DRIVER = join(ROOT, "test/ledger/ledger-driver.ts");

const WORK_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const WORK_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SESSION = "session-order";

const work = (workId: string, recordedAt: string | undefined): WorkRecord => ({
  version: 1,
  type: "work",
  workId,
  sessionId: SESSION,
  cwd: "/src/app",
  ...(recordedAt === undefined ? {} : { recordedAt }),
});

const dirs: string[] = [];
function agentDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kimchi-session-order-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  useBackendFactory(null);
  closeBackends();
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

/** Parks a record in the session's spool exactly as a capture under a busy writer leaves it. */
function spool(dir: string, record: WorkRecord): void {
  const path = spoolFilePath(dir, SESSION);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `\n${JSON.stringify(record)}\n`, { flag: "a", mode: 0o600 });
}

function journal(dir: string, records: WorkRecord[]): void {
  const folder = join(dir, "work-attribution");
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "session.jsonl"),
    records.map((record) => `${JSON.stringify(record)}\n`).join(""),
  );
}

const storedWorkIds = (dir: string) => readRecords(dir, { type: "work" }).map((row) => row.workId);

for (const [name, factory] of [
  ["memory backend", () => createMemoryRecords()],
  ["SQLite backend", null],
] as const) {
  describe(`the session's current work (${name})`, () => {
    it("stays the later capture when an earlier one arrives from the spool afterwards", () => {
      useBackendFactory(factory);
      const dir = agentDir();
      readRecords(dir);
      spool(dir, work(WORK_A, "2026-10-01T00:00:00.000Z"));
      capture(dir, work(WORK_B, "2026-10-01T00:05:00.000Z"), "/captured");
      expect(importSpool(dir).imported).toBe(1);
      // The spooled record is stored behind the capture that followed it.
      expect(storedWorkIds(dir)).toEqual([WORK_B, WORK_A]);
      const info = ledgerSessionInfo(dir, SESSION);
      expect(info.work?.workId).toBe(WORK_B);
      expect(info.recordCount).toBe(2);
    });

    it("stays the later capture when a legacy journal line arrives afterwards", async () => {
      useBackendFactory(factory);
      const dir = agentDir();
      capture(dir, work(WORK_B, "2026-10-01T00:05:00.000Z"), "/captured");
      journal(dir, [work(WORK_A, "2026-10-01T00:00:00.000Z")]);
      expect((await importJournals(dir)).imported).toBe(1);
      expect(storedWorkIds(dir)).toEqual([WORK_B, WORK_A]);
      expect(ledgerSessionInfo(dir, SESSION).work?.workId).toBe(WORK_B);
    });

    it("moves to a spooled record that was recorded after the last direct capture", () => {
      useBackendFactory(factory);
      const dir = agentDir();
      capture(dir, work(WORK_A, "2026-10-01T00:00:00.000Z"), "/captured");
      spool(dir, work(WORK_B, "2026-10-01T00:05:00.000Z"));
      expect(importSpool(dir).imported).toBe(1);
      expect(ledgerSessionInfo(dir, SESSION).work?.workId).toBe(WORK_B);
    });

    it("keeps capture order between direct captures whatever their clocks say", () => {
      useBackendFactory(factory);
      const dir = agentDir();
      capture(dir, work(WORK_A, "2026-10-01T00:05:00.000Z"), "/captured");
      capture(dir, work(WORK_B, "2026-10-01T00:00:00.000Z"), "/captured");
      expect(ledgerSessionInfo(dir, SESSION).work?.workId).toBe(WORK_B);
    });

    it("keeps file order between imported records whatever their clocks say", async () => {
      useBackendFactory(factory);
      const dir = agentDir();
      journal(dir, [
        work(WORK_A, "2026-10-01T00:05:00.000Z"),
        work(WORK_B, "2026-10-01T00:00:00.000Z"),
      ]);
      expect((await importJournals(dir)).imported).toBe(2);
      expect(ledgerSessionInfo(dir, SESSION).work?.workId).toBe(WORK_B);
    });

    it("keeps stored order when a record carries no usable time", () => {
      useBackendFactory(factory);
      const dir = agentDir();
      readRecords(dir);
      spool(dir, work(WORK_A, undefined));
      capture(dir, work(WORK_B, "2026-10-01T00:05:00.000Z"), "/captured");
      expect(importSpool(dir).imported).toBe(1);
      expect(ledgerSessionInfo(dir, SESSION).work?.workId).toBe(WORK_A);
    });
  });
}

/** A ledger-driver child holding the writer lock; resolves once the transaction is open. */
async function holdWriter(dir: string, ms: number): Promise<{ done: Promise<number | null> }> {
  const child = spawn("bun", [DRIVER, "hold-writer", dir, String(ms)], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout! });
  const first = await lines[Symbol.asyncIterator]().next();
  if (first.done || (JSON.parse(first.value) as { held?: boolean }).held !== true)
    throw new Error("holder did not report a held writer");
  return { done: new Promise<number | null>((resolve) => child.once("exit", resolve)) };
}

it("a work recorded under a writer held by another process does not displace the next one", async () => {
  const dir = agentDir();
  expect(readRecords(dir)).toHaveLength(0);
  const holder = await holdWriter(dir, 2500);
  try {
    // The writer is busy: this capture returns inside its window with the record in the spool.
    capture(dir, { ...work(WORK_A, new Date().toISOString()) }, "/captured");
    expect(existsSync(spoolFilePath(dir, SESSION))).toBe(true);
    expect(readRecords(dir)).toHaveLength(0);
  } finally {
    await holder.done;
  }
  await new Promise((resolve) => setTimeout(resolve, 5));
  // The writer is free again: the session's next work commits directly.
  capture(dir, { ...work(WORK_B, new Date().toISOString()) }, "/captured");
  expect(storedWorkIds(dir)).toEqual([WORK_B]);
  expect(importSpool(dir).imported).toBe(1);
  expect(storedWorkIds(dir)).toEqual([WORK_B, WORK_A]);
  expect(ledgerSessionInfo(dir, SESSION).work?.workId).toBe(WORK_B);
}, 20_000);
