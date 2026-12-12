import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import { createMemoryRecords } from "../../src/ledger/memory-records.js";
import {
  backendFor,
  capture,
  closeBackends,
  importBatchInTx,
  type ImportEntry,
  type RecordBackend,
  readRecordsTypeAsync,
  readWorkHead,
  useBackendFactory,
} from "../../src/ledger/records.js";
import type { WorkRecord } from "../../src/ledger/work-record.js";

/**
 * Backend-factory compatibility (contracts-002): hasDirty and headBodyBytes were added to
 * RecordBackend after round 6, and making them required breaks every backend written against
 * round 6 — a TypeError at runtime (capture calls the missing member) and a typecheck failure.
 * They are optional members: internal callers go through backendHasDirty and
 * backendHeadBodyBytes, which fall back to dirtyWorks() and
 * Buffer.byteLength(JSON.stringify(getHead())) when the backend predates the members, so a
 * round-6-shaped backend passes capture, import and readWorkHead unchanged.
 */

const WORK = "11111111-1111-4111-8111-111111111111";
const SESSION = "session-backend-compat";

const record = (requestId: string): WorkRecord => ({
  version: 1,
  type: "request",
  workId: WORK,
  sessionId: SESSION,
  requestId,
  startedAt: "2026-10-01T00:01:00.000Z",
  recordedAt: "2026-10-01T00:30:00.000Z",
});

const entry = (requestId: string): ImportEntry => ({
  line: JSON.stringify(record(requestId)),
  record: record(requestId),
  sourcePath: "/journal",
  sourceGeneration: 1,
  sourceOffset: 0,
});

/** The RecordBackend surface as round 6 defined it: every required member present, the
 *  optional members added by later rounds absent. */
type RoundSixBackend = Omit<RecordBackend, "hasDirty" | "headBodyBytes" | "readRecordsTypePage">;

/** Strips the optional later members from a backend, exactly as a round-6 implementation
 *  would be missing them. */
function roundSixShape(backend: RecordBackend): RoundSixBackend {
  const stripped: RecordBackend = { ...backend };
  delete stripped.hasDirty;
  delete stripped.headBodyBytes;
  delete stripped.readRecordsTypePage;
  return stripped;
}

function agentDir(): string {
  return mkdtempSync(join(tmpdir(), "kimchi-backend-compat-"));
}

describe("round-6 shaped backends stay valid RecordBackends", () => {
  const dirs: string[] = [];
  afterEach(() => {
    useBackendFactory(null);
    closeBackends();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("a backend without hasDirty and headBodyBytes captures, imports and reads", async () => {
    const dir = agentDir();
    dirs.push(dir);
    const roundSix = roundSixShape(createMemoryRecords());
    // The round-6 shape must satisfy the RecordBackend contract without the later members:
    // this assignment is the typecheck half of the proof, the exercise below is the runtime half.
    const asContract: RecordBackend = roundSix;
    useBackendFactory(() => asContract);
    // Capture: the planned fold's oversize/dirty gate reads the stored head's byte length and
    // the dirty marker — the first member a round-6 backend lacks.
    capture(dir, record("req-1"), "/ignored/source");
    // Import: the batch's touched-works gate reads the same members; req-2 is new, req-1 is a
    // duplicate of the captured record, so the fold path runs with one inserted row.
    asContract.tx(() => {
      expect(importBatchInTx(asContract, [entry("req-2"), entry("req-1")])).toBe(1);
    });
    // Read: the clean head is served without repair, the dirty one is rebuilt — the dirty
    // check falls back to dirtyWorks() on a backend without the cheap routing member.
    const head = readWorkHead(dir, WORK);
    expect(head?.logs.requests?.rows).toBe(2);
    asContract.markDirty(WORK);
    const repaired = readWorkHead(dir, WORK);
    expect(repaired?.logs.requests?.rows).toBe(2);
    expect(asContract.dirtyWorks()).toEqual([]);
    expect(backendFor(dir)).toBe(asContract);
    const typed = await readRecordsTypeAsync(dir, "request", () => {});
    expect(typed.map(({ record }) => record.requestId).sort()).toEqual(["req-1", "req-2"]);
  });

  it("yields between raw fallback pages even when they contain no matching type", async () => {
    const dir = agentDir();
    dirs.push(dir);
    const asContract = roundSixShape(createMemoryRecords());
    useBackendFactory(() => asContract);
    for (let index = 0; index < 96; index++) {
      const type = index === 95 ? "commit" : "request";
      asContract.insertRecord({
        recordHash: `sparse-${index}`,
        type,
        workId: WORK,
        sessionId: SESSION,
        body: JSON.stringify({ version: 1, type }),
        sourcePath: "/journal",
        sourceGeneration: 1,
        sourceOffset: index,
        importedAt: index,
      });
    }
    let rawPages = 0;
    const readRaw = asContract.readRecordPage.bind(asContract);
    asContract.readRecordPage = (after, through, limit, checkBudget) => {
      rawPages++;
      return readRaw(after, through, limit, checkBudget);
    };
    let stretches = 0;
    const rows = await readRecordsTypeAsync(
      dir,
      "commit",
      () => {},
      async () => {
        stretches++;
      },
    );
    expect(rawPages).toBe(3);
    expect(stretches).toBe(3);
    expect(rows).toHaveLength(1);
  });
});
