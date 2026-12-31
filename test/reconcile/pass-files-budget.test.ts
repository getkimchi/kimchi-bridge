import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryRecords } from "../../src/ledger/memory-records.js";
import { closeBackends, useBackendFactory } from "../../src/ledger/records.js";
import type { HostPorts } from "../../src/reconcile/host.js";
import { setDefaultHostPorts } from "../../src/reconcile/host-ports.js";
import {
  FILES_BUDGET_MAX_MS,
  runReconciliationPass,
  type PassProgress,
} from "../../src/reconcile/pass.js";
import { ReconciliationBudgetError } from "../../src/reconcile/work-attribution/budget.js";
import * as fileTransitions from "../../src/reconcile/work-attribution/file-transitions.js";

let root: string;
let agentDir: string;
let now = 0;
let cursor: string | undefined;
const host: HostPorts = {
  get agentDir() {
    return agentDir;
  },
  e2eSeam: () => undefined,
  now: () => Date.now(),
  credentials: () => ({ token: "api-key", apiUrl: "https://account.example" }),
  gitToken: () => undefined,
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
  fetch: async () => new Response("{}", { status: 200 }),
};

beforeEach(() => {
  useBackendFactory(() => createMemoryRecords());
  root = realpathSync(mkdtempSync(join(tmpdir(), "kimchi-files-budget-")));
  agentDir = join(root, "agent");
  mkdirSync(agentDir);
  now = 1_000_000;
  cursor = undefined;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  setDefaultHostPorts(host);
  vi.spyOn(fileTransitions, "knownTransitionRepositories").mockResolvedValue([
    "/repo/a",
    "/repo/b",
  ]);
});

afterEach(() => {
  closeBackends();
  useBackendFactory(null);
  vi.restoreAllMocks();
  setDefaultHostPorts(undefined);
  rmSync(root, { recursive: true, force: true });
});

async function runPass(
  progress: PassProgress,
  input: { filesBudgetMaxMs?: number } = {},
): Promise<Awaited<ReturnType<typeof runReconciliationPass>>> {
  const result = await runReconciliationPass(
    { files: true, progress, nextRepository: cursor, ...input },
    host,
    { signal: new AbortController().signal, assertLease: () => {} },
  );
  cursor = result.nextRepository;
  return result;
}

it("resumes an interrupted repository and doubles its slice until it completes", async () => {
  const visits: string[] = [];
  let aInterrupts = 0;
  let bInterrupts = 0;
  vi.spyOn(fileTransitions, "reconcileRepositoryTransitions").mockImplementation(
    async (repository, _signal, checkBudget, _assertLease, _shared, onProgress) => {
      visits.push(repository);
      if (repository === "/repo/a" && aInterrupts < 2) {
        aInterrupts++;
        now += 50_000;
        checkBudget?.();
        return;
      }
      if (repository === "/repo/a") {
        onProgress?.();
        return;
      }
      if (bInterrupts < 1) {
        bInterrupts++;
        onProgress?.();
        now += 50_000;
        checkBudget?.();
        return;
      }
      onProgress?.();
    },
  );
  const progress: PassProgress = {};
  const settings = { filesBudgetMaxMs: FILES_BUDGET_MAX_MS };

  // First attempt: no durable progress, so the channel fails, the cursor stays on /repo/a and
  // the next slice is doubled.
  const first = await runPass(progress, settings);
  expect(first.channels.files).toEqual({
    outcome: "failed",
    error: "Work attribution reconciliation time limit exceeded",
  });
  expect(first.nextRepository).toBe("/repo/a");
  expect(progress.filesInterrupted).toBe("/repo/a");
  expect(progress.filesBudgetMs).toBe(6000);

  // Second attempt: still interrupted, so the slice doubles again from the resumed budget.
  const second = await runPass(progress, settings);
  expect(second.channels.files.outcome).toBe("failed");
  expect(second.nextRepository).toBe("/repo/a");
  expect(progress.filesBudgetMs).toBe(12000);

  // Third attempt: /repo/a completes (progress is durable), /repo/b runs out after saving a
  // checkpoint, so the outcome is ok and the cursor resumes /repo/b next time.
  const third = await runPass(progress, settings);
  expect(third.channels.files).toEqual({ outcome: "ok" });
  expect(third.nextRepository).toBe("/repo/b");
  expect(progress.filesInterrupted).toBe("/repo/b");
  expect(progress.filesBudgetMs).toBe(6000);
  expect(visits).toEqual(["/repo/a", "/repo/a", "/repo/a", "/repo/b"]);

  // Fourth attempt: /repo/b completes and the interruption state resets.
  const fourth = await runPass(progress, settings);
  expect(fourth.channels.files).toEqual({ outcome: "ok" });
  expect(progress.filesInterrupted).toBeUndefined();
  expect(progress.filesBudgetMs).toBeUndefined();
});

it("treats a budget stop after a saved checkpoint as ok, not a channel failure", async () => {
  vi.spyOn(fileTransitions, "reconcileRepositoryTransitions").mockImplementation(
    async (_repository, _signal, checkBudget, _assertLease, _shared, onProgress) => {
      onProgress?.();
      now += 50_000;
      checkBudget?.();
    },
  );
  const progress: PassProgress = {};
  const result = await runPass(progress, { filesBudgetMaxMs: FILES_BUDGET_MAX_MS });
  expect(result.channels.files).toEqual({ outcome: "ok" });
  expect(result.nextRepository).toBe("/repo/a");
  expect(progress.filesInterrupted).toBe("/repo/a");
});

it("keeps inline passes at the base budget without a worker cap", async () => {
  vi.spyOn(fileTransitions, "reconcileRepositoryTransitions").mockImplementation(
    async (_repository, _signal, checkBudget) => {
      now += 50_000;
      checkBudget?.();
    },
  );
  const progress: PassProgress = {};
  const result = await runPass(progress);
  expect(result.channels.files.outcome).toBe("failed");
  expect(progress.filesBudgetMs).toBe(3000);
});
