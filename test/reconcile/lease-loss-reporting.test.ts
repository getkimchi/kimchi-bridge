import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { backendFor, closeBackends } from "../../src/ledger/records.js";
import { ledgerDbPath } from "../../src/ledger/store.js";
import type { HostPorts } from "../../src/reconcile/host.js";
import { setDefaultHostPorts, withHostPorts } from "../../src/reconcile/host-ports.js";
import { ReconcileLeaseLostError, runReconciliationPass } from "../../src/reconcile/pass.js";
import {
  reportingStatePath,
  reportingStateVersionPath,
  setReportingConsent,
} from "../../src/reconcile/pr-cost-reporting/queue.js";
import { resetReportingPassGates } from "../../src/reconcile/pr-cost-reporting/worker.js";
import golden from "../ledger/protocol-golden.json";

/**
 * A lease lost while the reporting channel runs. The reporting code does not rethrow a failed
 * lease assertion: it catches the failure and decides from its signal whether to go on, so the
 * pass has to abort that signal the moment the lease is lost. Otherwise the channel records an
 * error in `state.json`, bumps `state.version` and goes on to deliver. The pass is run once per
 * lease assertion it makes, losing the lease at that assertion; whichever one it is, nothing in
 * the agent directory or the ledger may change afterwards and nothing may be sent.
 */

const ORG = "30000000-0000-4000-8000-000000000003";
const USER = "40000000-0000-4000-8000-000000000004";
const ENDPOINT = "https://account.example";

const dirs: string[] = [];
function agentDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kimchi-lease-reporting-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  closeBackends();
  resetReportingPassGates();
  setDefaultHostPorts(undefined);
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

/** A host that may upload: reporting follows telemetry, which is on. */
function host(agentDir: string, fetches: string[]): HostPorts {
  return {
    agentDir,
    e2eSeam: (name) => process.env[name],
    now: () => Date.now(),
    credentials: () => ({ token: "api-key", organizationId: undefined, apiUrl: ENDPOINT }),
    gitToken: () => undefined,
    endpoints: () => ({
      llmEndpoint: "https://llm.example",
      openAiBaseUrl: "https://llm.example/openai/v1",
      anthropicBaseUrl: "https://llm.example/anthropic",
      experimentalOpenAiBaseUrl: "https://llm.example/experimental/openai/v1",
      platformApiUrl: ENDPOINT,
    }),
    orgPolicy: () => ({ resourceEnabled: (id: string) => id === "extensions.cost-per-pr" }),
    telemetryConsent: () => true,
    metric: () => {},
    async fetch(input, init) {
      const url = String(input);
      fetches.push(url);
      if (url.endsWith("/api-keys:verify"))
        return Response.json({ organizationId: ORG, userId: USER });
      // The event batch upload: acknowledge exactly the batch that was sent.
      const wire = JSON.parse(String(init?.body ?? "{}")) as {
        batch?: { id: string; events: Array<{ id: string; revision: string }> };
      };
      const batch = wire.batch ?? { id: "", events: [] };
      return Response.json({
        batchId: batch.id,
        receipts: batch.events.map((event) => ({
          id: event.id,
          revision: event.revision,
          status: "accepted",
        })),
      });
    },
  };
}

/** A due outbox event for the reporting account, so the reporting channel has work to deliver. */
function seedOutboxEvent(dir: string): void {
  const seeded = {
    ...(golden.events[0].input as Record<string, unknown>),
    id: "88888888-8888-4888-8888-888888888888",
    entityId: "99999999-9999-4999-8999-999999999999",
    deviceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  };
  const body = Buffer.from(JSON.stringify(seeded));
  backendFor(dir).insertOutboxEvent({
    id: seeded.id as string,
    accountKey: JSON.stringify([ENDPOINT, ORG, USER]),
    entityId: seeded.entityId as string,
    kind: "work",
    body,
    hash: createHash("sha256").update(body).digest("hex"),
    createdAt: 0,
    ackedAt: null,
    blocked: "",
  });
}

/** Everything the reporting channel can write: the queue state, its version sidecar, and the
 *  ledger. The ledger is read through a connection of its own, so a snapshot taken while the
 *  pass has a transaction open sees what is committed, not what that transaction will roll
 *  back when the lost lease ends it. */
function written(dir: string): string {
  const file = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : null);
  const ledger = new Database(ledgerDbPath(dir), { readonly: true });
  try {
    const tables = ledger
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all();
    return JSON.stringify({
      state: file(reportingStatePath(dir)),
      version: file(reportingStateVersionPath(dir)),
      ledger: tables.map(({ name }) => [
        name,
        ledger
          .query(`SELECT * FROM "${name}"`)
          .values()
          .map((row) => JSON.stringify(row))
          .sort(),
      ]),
    });
  } finally {
    ledger.close();
  }
}

interface Run {
  /** How many lease assertions the pass made. */
  assertions: number;
  /** What was stored at the moment the lease was lost; undefined when it never was. */
  atLoss: string | undefined;
  fetchesAtLoss: number;
  fetches: string[];
  after: string;
  outcome: unknown;
}

/** One reporting pass on a fresh agent directory; the lease is lost at assertion `loseAt`. */
async function reportingPass(loseAt: number): Promise<Run> {
  const dir = agentDir();
  const fetches: string[] = [];
  const ports = host(dir, fetches);
  // A user who chose reporting earlier: the queue state and its version sidecar exist.
  await withHostPorts(ports, () => setReportingConsent(dir, "on"));
  seedOutboxEvent(dir);
  resetReportingPassGates();
  const run: Run = {
    assertions: 0,
    atLoss: undefined,
    fetchesAtLoss: 0,
    fetches,
    after: "",
    outcome: undefined,
  };
  run.outcome = await runReconciliationPass({ reporting: { cwd: "/project" } }, ports, {
    signal: new AbortController().signal,
    assertLease: () => {
      run.assertions++;
      if (run.assertions < loseAt) return;
      if (run.atLoss === undefined) {
        run.atLoss = written(dir);
        run.fetchesAtLoss = fetches.length;
      }
      throw new Error("lease lost inside reporting");
    },
  }).catch((error: unknown) => error);
  // Anything the channel still had in flight when the pass settled gets time to land.
  await new Promise((resolve) => setTimeout(resolve, 50));
  run.after = written(dir);
  return run;
}

test("a lease lost inside the reporting channel stops every later write and upload", async () => {
  // The shape is real work: with the lease held, the pass uploads the queued event and stores
  // the acknowledgement.
  const whole = await reportingPass(Number.POSITIVE_INFINITY);
  expect(whole.outcome).toMatchObject({ channels: { reporting: { outcome: "ok" } } });
  expect(whole.fetches.some((url) => url.endsWith("/pr-cost-events:batchIngest"))).toBe(true);
  expect(whole.assertions).toBeGreaterThan(2);

  // Every assertion the channel makes is tried as the one that fails, the ones after it froze
  // its queue state included. Wherever the channel caught the failure, the pass rejects with
  // the lost lease (it never resolves, and so never reports the channel as ok), and it neither
  // writes nor sends.
  for (let loseAt = 1; loseAt <= whole.assertions; loseAt++) {
    const run = await reportingPass(loseAt);
    if (run.atLoss === undefined) throw new Error(`assertion ${loseAt} was never reached`);
    expect({ loseAt, lost: run.outcome instanceof ReconcileLeaseLostError }).toEqual({
      loseAt,
      lost: true,
    });
    // Compared as one value per assertion point, so a failure names the point.
    expect({ loseAt, written: run.after }).toEqual({ loseAt, written: run.atLoss });
    expect({ loseAt, fetches: run.fetches.length }).toEqual({ loseAt, fetches: run.fetchesAtLoss });
  }
}, 120_000);
