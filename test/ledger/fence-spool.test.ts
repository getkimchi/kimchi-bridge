import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { afterEach, expect, it } from "bun:test";
import { importSpool } from "../../src/ledger/import.js";
import { capture, closeBackends, readRecords, spoolFilePath } from "../../src/ledger/records.js";
import {
  acquireWriterEpoch,
  LedgerFencedError,
  openStore,
  withLedgerWriteFence,
} from "../../src/ledger/store.js";
import type { WorkRecord } from "../../src/ledger/work-record.js";

/**
 * The write fence against the capture spool. A capture that cannot take the writer inside its
 * busy window parks its record in the spool, a plain file append that no transaction surrounds.
 * A pass that was fenced out must not reach that append: the writer is busy precisely when a new
 * lease holder is at work, and the new holder's next spool import would commit the stale pass's
 * record for it. The session's own capture has no fence and keeps spooling.
 */

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const DRIVER = join(ROOT, "test/ledger/ledger-driver.ts");
const WORK = "00000000-0000-4000-8000-000000000001";

const dirs: string[] = [];
function agentDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kimchi-ledger-fence-spool-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  closeBackends();
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function record(requestId: string, sessionId: string): WorkRecord {
  return {
    version: 1,
    type: "request",
    workId: WORK,
    sessionId,
    requestId,
    scope: null,
    recordedAt: "2026-10-01T00:00:00.000Z",
  };
}

/** Another process holding the writer lock; `done` settles when it has released it. */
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

/** The epoch a pass was granted, and the one the ledger carries after a later holder took over. */
function handover(dir: string): { granted: number; current: number } {
  const store = openStore(dir);
  try {
    const granted = acquireWriterEpoch(store);
    return { granted, current: acquireWriterEpoch(store) };
  } finally {
    store.close();
  }
}

it("a pass whose epoch moved does not park a record in the spool while the writer is busy", async () => {
  const dir = agentDir();
  // The backend is open before the contention starts, as it is for a pass mid-flight.
  expect(readRecords(dir)).toHaveLength(0);
  const { granted } = handover(dir);
  const holder = await holdWriter(dir, 1500);
  let thrown: unknown;
  try {
    withLedgerWriteFence({ agentDir: dir, epoch: granted, assertWritable: () => {} }, () => {
      try {
        capture(dir, record("req-stale", "stale-pass"), "summary-native");
      } catch (error) {
        thrown = error;
      }
    });
    expect(thrown).toBeInstanceOf(LedgerFencedError);
    expect(existsSync(spoolFilePath(dir, "stale-pass"))).toBe(false);
  } finally {
    await holder.done;
  }
  // The new holder's import finds nothing of the stale pass to commit.
  expect(importSpool(dir).imported).toBe(0);
  expect(readRecords(dir)).toHaveLength(0);
}, 20_000);

it("a pass whose writable hook throws does not park a record in the spool while the writer is busy", async () => {
  const dir = agentDir();
  expect(readRecords(dir)).toHaveLength(0);
  // The epoch never moved: an old release took the lease, so only the hook can stop this pass.
  const store = openStore(dir);
  const epoch = acquireWriterEpoch(store);
  store.close();
  const lost = new Error("parent heartbeat lost");
  const holder = await holdWriter(dir, 1500);
  let thrown: unknown;
  try {
    withLedgerWriteFence(
      {
        agentDir: dir,
        epoch,
        assertWritable: () => {
          throw lost;
        },
      },
      () => {
        try {
          capture(dir, record("req-silent", "silent-parent"), "summary-native");
        } catch (error) {
          thrown = error;
        }
      },
    );
    expect(thrown).toBe(lost);
    expect(existsSync(spoolFilePath(dir, "silent-parent"))).toBe(false);
  } finally {
    await holder.done;
  }
  expect(importSpool(dir).imported).toBe(0);
  expect(readRecords(dir)).toHaveLength(0);
}, 20_000);

it("a pass that still holds its epoch, and the session's own capture, keep spooling under a busy writer", async () => {
  const dir = agentDir();
  expect(readRecords(dir)).toHaveLength(0);
  const { current } = handover(dir);
  const holder = await holdWriter(dir, 1500);
  const held = record("req-held", "lease-holder");
  const session = record("req-session", "session");
  try {
    withLedgerWriteFence({ agentDir: dir, epoch: current, assertWritable: () => {} }, () => {
      capture(dir, held, "summary-native");
    });
    // No fence at all: the session's capture, in the same process as a stale pass or not.
    capture(dir, session, "summary-native");
    expect(readFileSync(spoolFilePath(dir, "lease-holder"), "utf8")).toBe(
      `\n${JSON.stringify(held)}\n`,
    );
    expect(readFileSync(spoolFilePath(dir, "session"), "utf8")).toBe(
      `\n${JSON.stringify(session)}\n`,
    );
  } finally {
    await holder.done;
  }
  expect(importSpool(dir).imported).toBe(2);
  expect(readRecords(dir)).toHaveLength(2);
}, 20_000);
