import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import {
  importJournals,
  importSessionJournal,
  importSpool,
  spoolQuarantineDirectory,
} from "../../src/ledger/import.js";
import { createMemoryRecords } from "../../src/ledger/memory-records.js";
import {
  backendFor,
  closeBackends,
  type JournalCursor,
  readRecords,
  spoolFilePath,
  useBackendFactory,
} from "../../src/ledger/records.js";

/**
 * An agent directory reached through a symbolic link: the host passes the link's spelling, the
 * ledger works on the real tree. A journal's cursor and notes must be read, written and deleted
 * under one spelling whichever one the caller used, and a cursor an earlier release stored
 * under the link's spelling must still be found.
 */

const WORK = "11111111-1111-4111-8111-111111111111";
const SESSION = "session-alias";
/** More than two import windows (512 KB each), so the import needs its cursor to advance. */
const RECORDS = 3000;
const NOTES = ["journal-coverage", "journal-tail", "journal-reverify"];

const roots: string[] = [];
afterEach(() => {
  useBackendFactory(null);
  closeBackends();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A real agent directory holding one large journal, and a symbolic link to that directory. */
function linkedAgentDir(): {
  real: string;
  link: string;
  realJournal: string;
  linkJournal: string;
} {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kimchi-alias-")));
  roots.push(root);
  const real = join(root, "real");
  const link = join(root, "link");
  mkdirSync(join(real, "work-attribution"), { recursive: true });
  symlinkSync(real, link, "dir");
  const lines: string[] = [];
  for (let index = 0; index < RECORDS; index++)
    lines.push(
      JSON.stringify({
        version: 1,
        type: "request",
        workId: WORK,
        sessionId: SESSION,
        requestId: `req-${index}`,
        startedAt: "2026-10-01T00:01:00.000Z",
        recordedAt: "2026-10-01T00:30:00.000Z",
        padding: "x".repeat(400),
      }),
    );
  const realJournal = join(real, "work-attribution", "session.jsonl");
  writeFileSync(realJournal, `${lines.join("\n")}\n`);
  expect(statSync(realJournal).size).toBeGreaterThan(2 * 512 * 1024);
  return { real, link, realJournal, linkJournal: join(link, "work-attribution", "session.jsonl") };
}

/** Fails the test instead of hanging it when an import stops advancing: a session journal of
 *  three windows needs a handful of cursor writes, never dozens. */
function countCursorWrites(agentDir: string): () => number {
  const backend = backendFor(agentDir);
  const put = backend.putJournalCursor;
  let writes = 0;
  backend.putJournalCursor = (cursor: JournalCursor) => {
    writes++;
    if (writes > 50) throw new Error("the journal import is not advancing its cursor");
    put(cursor);
  };
  return () => writes;
}

/** The full scan to its end: each call imports one window of the journal. */
async function importEverything(agentDir: string): Promise<number> {
  let imported = 0;
  for (let pass = 0; pass < 20; pass++) {
    const result = await importJournals(agentDir);
    imported += result.imported;
    if (!result.pending) return imported;
  }
  throw new Error("the full scan did not finish");
}

function requestIds(agentDir: string): string[] {
  return readRecords(agentDir).map((record) => String(record.requestId));
}

for (const [name, factory] of [
  ["memory backend", () => createMemoryRecords()],
  ["SQLite backend", null],
] as const) {
  describe(`a journal reached through a linked agent directory (${name})`, () => {
    it("imports a session journal larger than one window and returns", () => {
      useBackendFactory(factory);
      const { link, realJournal, linkJournal } = linkedAgentDir();
      const writes = countCursorWrites(link);
      importSessionJournal(link, linkJournal);
      expect(writes()).toBeLessThan(10);
      const ids = requestIds(link);
      expect(ids).toHaveLength(RECORDS);
      expect(new Set(ids).size).toBe(RECORDS);
      const cursors = backendFor(link).listJournalCursors();
      expect(cursors.map((cursor) => cursor.path)).toEqual([realJournal]);
      expect(cursors[0].offset).toBe(statSync(realJournal).size);
    });

    it("continues from a cursor the full scan stored, whichever spelling asks", async () => {
      useBackendFactory(factory);
      const { link, realJournal, linkJournal } = linkedAgentDir();
      // The full scan stops after its first window; its cursor is keyed by the real path.
      const first = await importJournals(link);
      expect(first.pending).toBe(true);
      const imported = requestIds(link).length;
      expect(imported).toBeGreaterThan(0);
      expect(imported).toBeLessThan(RECORDS);
      const writes = countCursorWrites(link);
      importSessionJournal(link, linkJournal);
      expect(writes()).toBeLessThan(10);
      expect(requestIds(link)).toHaveLength(RECORDS);
      expect(
        backendFor(link)
          .listJournalCursors()
          .map((cursor) => cursor.path),
      ).toEqual([realJournal]);
    });

    it("adopts a cursor and its notes stored under the link's spelling by an earlier release", async () => {
      useBackendFactory(factory);
      const { link, realJournal, linkJournal } = linkedAgentDir();
      expect(await importEverything(link)).toBe(RECORDS);
      // An earlier release keyed the journal's cursor and notes by the spelling its host used.
      const backend = backendFor(link);
      const cursor = backend.getJournalCursor(realJournal) as JournalCursor;
      expect(cursor.offset).toBe(statSync(realJournal).size);
      const notes = new Map<string, string>();
      backend.tx(() => {
        backend.putJournalCursor({ ...cursor, path: linkJournal });
        backend.deleteJournalCursor(realJournal);
        for (const note of NOTES) {
          const body = backend.getNote(note, realJournal);
          if (body === undefined) continue;
          notes.set(note, body);
          backend.putNote(note, linkJournal, body);
          backend.deleteNote(note, realJournal);
        }
      });
      expect(notes.has("journal-coverage")).toBe(true);
      expect(backend.listJournalCursors().map((stored) => stored.path)).toEqual([linkJournal]);

      // The full scan lists the journal by its real path: nothing is read again.
      const again = await importJournals(link);
      expect(again.imported).toBe(0);
      expect(again.skipped).toBe(0);
      expect(again.anomalies).toEqual([]);
      const stored = backend.listJournalCursors();
      expect(stored.map((entry) => entry.path)).toEqual([realJournal]);
      expect(stored[0].offset).toBe(cursor.offset);
      for (const note of NOTES) {
        expect(backend.getNote(note, linkJournal)).toBeUndefined();
        expect(backend.getNote(note, realJournal)).toBe(notes.get(note));
      }
      expect(requestIds(link)).toHaveLength(RECORDS);
    });

    it("returns for a fully imported session journal whose cursor an earlier release keyed by the link", async () => {
      useBackendFactory(factory);
      const { link, realJournal, linkJournal } = linkedAgentDir();
      expect(await importEverything(link)).toBe(RECORDS);
      const backend = backendFor(link);
      const cursor = backend.getJournalCursor(realJournal) as JournalCursor;
      backend.tx(() => {
        backend.putJournalCursor({ ...cursor, path: linkJournal });
        backend.deleteJournalCursor(realJournal);
      });
      const writes = countCursorWrites(link);
      importSessionJournal(link, linkJournal);
      expect(writes()).toBeLessThan(10);
      expect(backend.listJournalCursors().map((stored) => stored.path)).toEqual([realJournal]);
      expect(requestIds(link)).toHaveLength(RECORDS);
    });
  });
}

/** An agent directory whose `work-attribution` folder is itself a symbolic link: the spool
 *  files the scan lists are then spelled through the link, not by their real path. */
function agentDirWithLinkedJournalFolder(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kimchi-alias-")));
  roots.push(root);
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  mkdirSync(join(root, "elsewhere"));
  symlinkSync(join(root, "elsewhere"), join(agentDir, "work-attribution"), "dir");
  return agentDir;
}

function parkInSpool(agentDir: string, lines: string[]): string {
  const path = spoolFilePath(agentDir, SESSION);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, lines.map((line) => `\n${line}\n`).join(""), { mode: 0o600 });
  return path;
}

const parked = JSON.stringify({
  version: 1,
  type: "request",
  workId: WORK,
  sessionId: SESSION,
  requestId: "req-parked",
  recordedAt: "2026-10-01T00:30:00.000Z",
});

describe("a spool reached through a linked journal folder", () => {
  it("imports a parked record once and retires its file with its cursor", () => {
    const agentDir = agentDirWithLinkedJournalFolder();
    const path = parkInSpool(agentDir, [parked]);
    const first = importSpool(agentDir);
    expect(first.imported).toBe(1);
    expect(existsSync(path)).toBe(false);
    expect(backendFor(agentDir).listJournalCursors()).toEqual([]);
    const second = importSpool(agentDir);
    expect(second.imported).toBe(0);
    expect(second.anomalies).toEqual([]);
    expect(requestIds(agentDir)).toEqual(["req-parked"]);
  });

  it("quarantines a file with a line it cannot parse instead of deleting it", () => {
    const agentDir = agentDirWithLinkedJournalFolder();
    const path = parkInSpool(agentDir, [parked, "not json{{{"]);
    expect(importSpool(agentDir).imported).toBe(1);
    expect(existsSync(path)).toBe(false);
    expect(readdirSync(spoolQuarantineDirectory(agentDir))).toHaveLength(1);
    expect(backendFor(agentDir).listJournalCursors()).toEqual([]);
    expect(importSpool(agentDir).anomalies).toEqual([]);
  });
});
