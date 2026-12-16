import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "bun:test";
import { createMemoryRecords } from "../../src/ledger/memory-records.js";
import {
  backendFor,
  closeBackends,
  readRecords,
  readRecordsTypeAsync,
  readRecordsTypedSinceSql,
  useBackendFactory,
} from "../../src/ledger/records.js";
import { openStore } from "../../src/ledger/store.js";
import type { WorkRecord } from "../../src/ledger/work-record.js";

const dirs: string[] = [];
function agentDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kimchi-typed-since-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  closeBackends();
  useBackendFactory(null);
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

interface Seeded {
  bodies: WorkRecord[];
  importedAt: number[];
}

function body(index: number, type: WorkRecord["type"]): WorkRecord {
  if (type === "commit")
    return {
      version: 1,
      type,
      workId: `work-${index % 5}`,
      sessionId: `session-${index % 3}`,
      cwd: `/repo/${index % 2}`,
      repository: `/repo/${index % 2}`,
      worktree: `/repo/${index % 2}`,
      sha: (index % 2 ? "a" : "b").repeat(40),
      message: `commit ${index}`,
      recordedAt: new Date(1_700_000_000_000 + index).toISOString(),
      ...(index % 4 === 0
        ? {
            prLookup: {
              status: "pending" as const,
              checkedAt: new Date(1_700_000_100_000).toISOString(),
            },
          }
        : {}),
    };
  if (type === "tool_execution")
    return {
      version: 1,
      type,
      workId: `work-${index % 5}`,
      sessionId: `session-${index % 3}`,
      toolCallId: `tool-${index}`,
      toolName: "bash",
      path: `src/${index}.ts`,
      input: {},
      recordedAt: new Date(1_700_000_000_000 + index).toISOString(),
    };
  return {
    version: 1,
    type,
    workId: `work-${index % 5}`,
    sessionId: `session-${index % 3}`,
    requestId: `request-${index}`,
    scope: null,
    recordedAt: new Date(1_700_000_000_000 + index).toISOString(),
  };
}

function seed(dir: string, count = 300, randomSeed = 1): Seeded {
  let randomState = randomSeed >>> 0 || 1;
  const random = () => {
    randomState = (Math.imul(randomState, 1_664_525) + 1_013_904_223) >>> 0;
    return randomState;
  };
  const store = openStore(dir);
  const bodies: WorkRecord[] = [];
  const importedAt: number[] = [];
  try {
    const types: WorkRecord["type"][] = ["commit", "request", "tool_execution"];
    const insert = store.db.query(
      "INSERT INTO work_records (record_hash, type, work_id, session_id, body, source_path, source_generation, source_offset, imported_at) VALUES (?, ?, ?, ?, ?, '', 1, ?, ?)",
    );
    store.tx(() => {
      for (let index = 0; index < count; index++) {
        const type = types[random() % types.length];
        const record = body(index, type);
        // Seeded shapes cover non-monotonic import times interleaved with rowid order, with
        // one guaranteed equality boundary for the test's modifiedSince value.
        const imported = index === 0 ? 3000 : random() % 7000;
        insert.run(
          `hash-${index}`,
          type,
          record.workId,
          record.sessionId,
          JSON.stringify(record),
          index,
          imported,
        );
        bodies.push(record);
        importedAt.push(imported);
      }
    });
  } finally {
    store.close();
  }
  return { bodies, importedAt };
}

function expected(
  seeded: Seeded,
  opts: {
    type?: WorkRecord["type"];
    modifiedSince?: number;
    workId?: string;
    sessionId?: string;
  },
): WorkRecord[] {
  const rows: WorkRecord[] = [];
  for (let index = 0; index < seeded.bodies.length; index++) {
    const record = seeded.bodies[index];
    if (
      (opts.workId === undefined || record.workId === opts.workId) &&
      (opts.sessionId === undefined || record.sessionId === opts.sessionId) &&
      (opts.type === undefined || record.type === opts.type) &&
      (opts.modifiedSince === undefined || seeded.importedAt[index] >= opts.modifiedSince)
    )
      rows.push(record);
  }
  return rows;
}

it("a typed incremental read returns exactly the type scan's rows, in rowid order", () => {
  for (const randomSeed of [1, 17, 91]) {
    const dir = agentDir();
    const seeded = seed(dir, 300, randomSeed);
    const since = 3000; // Includes rows exactly on the boundary.
    expect(readRecords(dir, { type: "commit", modifiedSince: since })).toEqual(
      expected(seeded, { type: "commit", modifiedSince: since }),
    );
    expect(
      readRecords(dir, {
        type: "commit",
        modifiedSince: since,
        workId: "work-2",
      }),
    ).toEqual(
      expected(seeded, {
        type: "commit",
        modifiedSince: since,
        workId: "work-2",
      }),
    );
    expect(
      backendFor(dir)
        .readRecords({ type: "commit", modifiedSince: since, sessionId: "session-1" })
        .map((row) => JSON.parse(row.body)),
    ).toEqual(expected(seeded, { type: "commit", modifiedSince: since, sessionId: "session-1" }));
    expect(readRecords(dir, { type: "commit" })).toEqual(expected(seeded, { type: "commit" }));
    expect(readRecords(dir, { modifiedSince: since })).toEqual(
      expected(seeded, { modifiedSince: since }),
    );
  }
});

it("the typed incremental statement uses the import-time index", () => {
  const dir = agentDir();
  seed(dir, 3);
  const store = openStore(dir);
  try {
    const plan = store.db
      .query(`EXPLAIN QUERY PLAN ${readRecordsTypedSinceSql(true)}`)
      .all(0, "commit") as { detail: string }[];
    expect(plan.map((row) => row.detail).join("\n")).toContain("work_records_imported");
  } finally {
    store.close();
  }
});

it("an interrupted typed incremental iterator resets before the next read", () => {
  const dir = agentDir();
  const seeded = seed(dir);
  let calls = 0;
  expect(() =>
    readRecords(dir, { type: "commit", modifiedSince: 0 }, () => {
      calls++;
      if (calls === 2) throw new Error("interrupted");
    }),
  ).toThrow("interrupted");
  expect(readRecords(dir, { type: "commit", modifiedSince: 0 })).toEqual(
    expected(seeded, { type: "commit", modifiedSince: 0 }),
  );
});

it("paged type reads match SQLite and the memory backend without retaining callback rows", async () => {
  const dir = agentDir();
  const seeded = seed(dir, 80);
  const callbackRows: WorkRecord[] = [];
  const returned = await readRecordsTypeAsync(
    dir,
    "commit",
    () => {},
    async () => {},
    ({ record }) => {
      callbackRows.push(record);
    },
  );
  expect(returned).toEqual([]);
  expect(callbackRows).toEqual(expected(seeded, { type: "commit" }));

  const memory = createMemoryRecords();
  for (let index = 0; index < seeded.bodies.length; index++) {
    const record = seeded.bodies[index];
    memory.insertRecord({
      recordHash: `hash-${index}`,
      type: record.type,
      workId: record.workId,
      sessionId: record.sessionId,
      body: JSON.stringify(record),
      sourcePath: "",
      sourceGeneration: 1,
      sourceOffset: index,
      importedAt: seeded.importedAt[index],
    });
  }
  useBackendFactory(() => memory);
  const memoryRows = await readRecordsTypeAsync(
    dir,
    "commit",
    () => {},
    async () => {},
  );
  expect(memoryRows.map(({ record }) => record)).toEqual(callbackRows);
  expect(readRecords(dir, { type: "commit", modifiedSince: 3000 })).toEqual(
    expected(seeded, { type: "commit", modifiedSince: 3000 }),
  );
});

it("a paged type read pins its watermark and advances over malformed bodies", async () => {
  const dir = agentDir();
  seed(dir, 40); // More than one 32-row page across all types.
  const valid = body(998, "commit");
  const store = openStore(dir);
  try {
    store.tx(() => {
      store.db
        .query(
          "INSERT INTO work_records (record_hash, type, work_id, session_id, body, source_path, source_generation, imported_at) VALUES ('damaged', 'commit', 'w', 's', '{', '', 1, 999999)",
        )
        .run();
      store.db
        .query(
          "INSERT INTO work_records (record_hash, type, work_id, session_id, body, source_path, source_generation, imported_at) VALUES ('valid-in-range', 'commit', ?, ?, ?, '', 1, 999999)",
        )
        .run(valid.workId, valid.sessionId, JSON.stringify(valid));
    });
  } finally {
    store.close();
  }
  const before = readRecords(dir, { type: "commit" });
  let appended = false;
  const records = await readRecordsTypeAsync(
    dir,
    "commit",
    () => {},
    async () => {
      if (appended) return;
      appended = true;
      const extra = body(999, "commit");
      const store = openStore(dir);
      try {
        store.tx(() => {
          store.db
            .query(
              "INSERT INTO work_records (record_hash, type, work_id, session_id, body, source_path, source_generation, imported_at) VALUES ('extra', 'commit', ?, ?, ?, '', 1, 999999)",
            )
            .run(extra.workId, extra.sessionId, JSON.stringify(extra));
        });
      } finally {
        store.close();
      }
    },
  );
  expect(records.map(({ record }) => record)).toEqual(before);
  expect(
    before.some(
      (record) =>
        record.workId === valid.workId &&
        record.recordedAt === valid.recordedAt &&
        record.sha === valid.sha,
    ),
  ).toBe(true);
  expect(records.length).toBeGreaterThan(0);
});
