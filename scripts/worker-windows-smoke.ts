/**
 * The Windows worker smoke (reconcile-out-of-process plan, chunk B3). CI's
 * Windows runner cannot use `bun test`: bunfig's preload imports the
 * bridge-native activity code, which refuses to load outside macOS and Linux.
 * `bun run` skips the preload, so this script proves on Windows what the
 * worker suites prove everywhere else, against the built bundle:
 *
 *   - it imports, refuses a mismatched parent and exits non-zero; its own build
 *     is accepted and stdin EOF exits it cleanly;
 *   - one real pass over every channel: the parent heartbeats, answers each host
 *     request over the blocking pipe RPC, and gets a done; the pass's ledger
 *     write is read back;
 *   - a second pass canceled while the worker waits on a host request reports
 *     canceled;
 *   - parent death by KILL (not a clean stdin end), with a sibling child of that
 *     parent still alive: the worker exits within its promised bound, both when
 *     idle and when its main thread is blocked on a busy ledger writer.
 *     On Windows the sibling can die with the killed parent (seen on a windows-latest
 *     runner); the script then reports that the inherited-pipe case was not exercised
 *     and still holds the worker to its bound.
 *
 * Nothing touches the network: every endpoint is a closed local port. The
 * script runs the same checks on macOS and Linux. Exit code 0 means all held.
 */
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { buildWorkerBundle } from "./package.ts";
import { spoolFilePath } from "../src/ledger/records.js";
import { ledgerDbPath } from "../src/ledger/store.js";
import {
  PROTOCOL_VERSION,
  type DoneMessage,
  type HostRequestKind,
  type WorkerMessage,
} from "../src/worker/protocol.js";

const ROOT = join(import.meta.dir, "..");
const SELF = join(import.meta.dir, "worker-windows-smoke.ts");
const BUILD = "worker-windows-smoke-build";
const NO_NETWORK = "http://127.0.0.1:1";
const WORK = "22222222-2222-4222-8222-222222222222";
/** The entry point's promise: the worker is gone within 2 s of losing its parent. */
const PARENT_DEATH_BOUND_MS = 2_000;
/** What observing that from outside adds: the kill's delivery and one liveness poll. */
const OBSERVE_SLACK_MS = 400;

/** The fake parent's answer to each kind of host request the worker can make. */
const REPLIES: Record<HostRequestKind, unknown> = {
  credentials: { token: "kchi_smoke_fake_token_0123456789", apiUrl: NO_NETWORK },
  gitToken: {},
  endpoints: {
    llmEndpoint: NO_NETWORK,
    openAiBaseUrl: `${NO_NETWORK}/openai/v1`,
    anthropicBaseUrl: `${NO_NETWORK}/anthropic`,
    experimentalOpenAiBaseUrl: `${NO_NETWORK}/experimental`,
    platformApiUrl: NO_NETWORK,
  },
  policy: { resources: { "extensions.cost-per-pr": true } },
  consent: { consent: false },
  reportingConsent: {},
};

interface Child {
  pid: number;
  send(message: unknown): void;
  /** The parent's lease heartbeat, every 500 ms until the child exits. */
  heartbeat(): void;
  /** The next message the worker emitted; fails the smoke when none arrives in time. */
  next(timeoutMs?: number): Promise<WorkerMessage>;
  end(): void;
  exited(timeoutMs?: number): Promise<{ code: number | null; signal: string | null }>;
  kill(): void;
  gone(): Promise<void>;
  lines(): string[];
  stderrText(): string;
}

function spawnBundle(bundle: string, agentDir: string): Child {
  const proc = Bun.spawn({
    cmd: [process.execPath, bundle],
    cwd: ROOT,
    env: { ...process.env, KIMCHI_CODING_AGENT_DIR: agentDir },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const lines: string[] = [];
  let taken = 0;
  let stderr = "";
  let heartbeats: ReturnType<typeof setInterval> | undefined;
  const read = (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of proc.stdout) {
      buffer += decoder.decode(chunk as Uint8Array, { stream: true });
      let index;
      while ((index = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line !== "") lines.push(line);
      }
    }
  })();
  const readErr = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of proc.stderr) stderr += decoder.decode(chunk as Uint8Array);
  })();
  void proc.exited.then(() => clearInterval(heartbeats));
  const send = (message: unknown): void => {
    proc.stdin.write(`${JSON.stringify(message)}\n`);
    proc.stdin.flush();
  };
  return {
    pid: proc.pid,
    send,
    heartbeat() {
      send({ type: "heartbeat", at: Date.now() });
      heartbeats = setInterval(() => {
        if (proc.exitCode === null) send({ type: "heartbeat", at: Date.now() });
      }, 500);
    },
    async next(timeoutMs = 15_000) {
      const started = Date.now();
      for (;;) {
        if (taken < lines.length) return JSON.parse(lines[taken++]) as WorkerMessage;
        if (proc.exitCode !== null)
          fail(`the worker exited (${proc.exitCode}) before its next message: ${stderr}`);
        if (Date.now() - started > timeoutMs)
          fail(`the worker sent nothing for ${timeoutMs} ms: ${stderr}`);
        await Bun.sleep(10);
      }
    },
    end() {
      clearInterval(heartbeats);
      proc.stdin.end();
    },
    async exited(timeoutMs = 10_000): Promise<{ code: number | null; signal: string | null }> {
      const exited = Promise.all([read, readErr, proc.exited]);
      const timedOut = await Promise.race([
        exited.then(() => false),
        Bun.sleep(timeoutMs).then(() => true),
      ]);
      if (timedOut) {
        proc.kill();
        await exited;
        fail(`the worker did not exit within ${timeoutMs} ms`);
      }
      // A signal death is never a clean exit: Bun leaves exitCode null.
      return { code: proc.exitCode, signal: proc.signalCode };
    },
    kill() {
      clearInterval(heartbeats);
      proc.kill();
    },
    async gone() {
      await read;
      await readErr;
      await proc.exited;
    },
    lines: () => lines,
    stderrText: () => stderr,
  };
}

async function firstLine(child: Child, timeoutMs = 15000): Promise<string> {
  const started = Date.now();
  for (;;) {
    if (child.lines().length > 0) return child.lines()[0];
    if (Date.now() - started > timeoutMs) throw new Error("the worker bundle never spoke");
    await Bun.sleep(20);
  }
}

function fail(message: string): never {
  // Throwing (not exiting here) lets every child's try/finally kill-and-reap
  // cleanup and the outer stage teardown run before the process exits.
  throw new Error(`worker-windows smoke failed: ${message}`);
}

/** Sends hello and expects ready. */
async function handshake(child: Child, helloAgentDir: string): Promise<void> {
  child.send({ type: "hello", v: PROTOCOL_VERSION, build: BUILD, agentDir: helloAgentDir });
  const ready = await child.next();
  if (ready.type !== "ready" || ready.v !== PROTOCOL_VERSION || ready.build !== BUILD)
    fail(`expected a ready handshake, got ${JSON.stringify(ready)}`);
}

/** Answers host requests until pass `id` is done; records which kinds were asked. */
async function answerUntilDone(child: Child, id: number, asked: Set<string>): Promise<DoneMessage> {
  for (;;) {
    const message = await child.next(30_000);
    if (message.type === "request") {
      asked.add(message.kind);
      child.send({ type: "reply", rid: message.rid, result: REPLIES[message.kind] });
      continue;
    }
    if (message.type === "error") fail(`the worker reported an error: ${message.message}`);
    if (message.type === "done" && message.id === id) return message;
  }
}

function record(requestId: string) {
  return {
    version: 1,
    type: "request",
    workId: WORK,
    sessionId: "session",
    requestId,
    scope: null,
    recordedAt: "2026-10-01T00:00:00.000Z",
  };
}

/** A fresh agent directory with one journal line for the files channel to import. */
function seededAgentDir(stage: string, name: string): string {
  const dir = join(stage, name);
  mkdirSync(join(dir, "work-attribution"), { recursive: true });
  writeFileSync(join(dir, "work-attribution", "legacy.jsonl"), `${JSON.stringify(record("r1"))}\n`);
  return dir;
}

/** How many work records the ledger holds, read through a connection of this process. */
function storedRecords(agentDir: string): number {
  const db = new Database(ledgerDbPath(agentDir), { readonly: true });
  try {
    return (db.query("SELECT COUNT(*) AS n FROM work_records").get() as { n: number }).n;
  } finally {
    db.close();
  }
}

/** A heartbeat refusal from the worker's write fence, whatever channel reported it. */
function heartbeatRefused(result: DoneMessage["result"]): boolean {
  const failed = Object.values(result.channels).filter((channel) => channel?.outcome === "failed");
  return (
    failed.length > 0 &&
    failed.every(
      (channel) =>
        channel?.error?.includes("the parent lease heartbeat was last seen") === true &&
        channel.error.includes("refusing ledger writes"),
    )
  );
}

/** One real pass over every channel, then a pass canceled while it waits on the parent. */
async function realPassAndCancel(bundle: string, agentDir: string): Promise<string> {
  const worker = spawnBundle(bundle, agentDir);
  try {
    await handshake(worker, agentDir);
    worker.heartbeat();
    const asked = new Set<string>();
    let realPassId = 1;
    worker.send({
      type: "pass",
      id: realPassId,
      channels: { files: true, pullRequests: true, costs: true, reporting: true },
      reportingCwd: agentDir,
      deadlineMs: 60_000,
      epoch: 0,
    });
    let done = await answerUntilDone(worker, realPassId, asked);
    // A loaded runner can hold the worker's main thread past the 2 s heartbeat window during
    // the first pass, making the fence refuse every write although the parent kept heartbeating.
    // Kimchi's supervisor reruns such a pass; let a fresh heartbeat anchor, then retry once.
    if (heartbeatRefused(done.result)) {
      await Bun.sleep(100);
      worker.send({ type: "heartbeat", at: Date.now() });
      await Bun.sleep(100);
      realPassId = 2;
      worker.send({
        type: "pass",
        id: realPassId,
        channels: { files: true, pullRequests: true, costs: true, reporting: true },
        reportingCwd: agentDir,
        deadlineMs: 60_000,
        epoch: 0,
      });
      done = await answerUntilDone(worker, realPassId, asked);
    }
    if (done.result.outcome !== "ok")
      fail(`the real pass ended ${JSON.stringify(done.result)}: ${worker.stderrText()}`);
    for (const channel of ["files", "pullRequests", "costs", "reporting"] as const)
      if (done.result.channels[channel]?.outcome !== "ok")
        fail(`channel ${channel} ended ${JSON.stringify(done.result.channels[channel])}`);
    if (asked.size === 0) fail("the real pass made no host request");
    // The pass's write crossed the process boundary: the journal line is in the ledger.
    if (storedRecords(agentDir) !== 1)
      fail(`the pass imported ${storedRecords(agentDir)} records, expected 1`);

    // The second pass reaches a credentials request and the parent holds its answer: the
    // worker's main thread is blocked in the pipe RPC when the cancel arrives.
    const cancelPassId = realPassId + 1;
    worker.send({
      type: "pass",
      id: cancelPassId,
      channels: { reporting: true },
      reportingCwd: agentDir,
      deadlineMs: 60_000,
      epoch: 0,
    });
    for (;;) {
      const message = await worker.next(30_000);
      if (message.type === "done")
        fail(`the second pass finished before it could be canceled: ${JSON.stringify(message)}`);
      if (message.type !== "request") continue;
      asked.add(message.kind);
      if (message.kind === "credentials") break;
      const reply = message.kind === "consent" ? { consent: true } : REPLIES[message.kind];
      worker.send({ type: "reply", rid: message.rid, result: reply });
    }
    const canceledAt = Date.now();
    worker.send({ type: "cancel", id: cancelPassId });
    let canceled: DoneMessage | undefined;
    while (!canceled) {
      const message = await worker.next(10_000);
      if (message.type === "done" && message.id === cancelPassId) canceled = message;
    }
    if (canceled.result.outcome !== "canceled")
      fail(`the canceled pass ended ${JSON.stringify(canceled.result)}`);
    if (Date.now() - canceledAt > 2_000)
      fail(`the cancel took ${Date.now() - canceledAt} ms to end the pass`);

    worker.end();
    const exit = await worker.exited(2_000);
    if (exit.code !== 0 || exit.signal !== null)
      fail(`the worker exited ${exit.code} (signal ${exit.signal}): ${worker.stderrText()}`);
    return [...asked].sort().join(", ");
  } finally {
    worker.kill();
    await worker.gone();
  }
}

/** Windows only: the same directory spelled with a trailing separator is still this worker's. */
async function alternateSpelling(bundle: string, agentDir: string): Promise<string> {
  const trailing = spawnBundle(bundle, agentDir);
  try {
    await handshake(trailing, `${agentDir}${sep}`);
    trailing.end();
    await trailing.exited(2_000);
  } finally {
    trailing.kill();
    await trailing.gone();
  }
  // Reported, not required: path resolution keeps the drive letter's case as written, so
  // whether a parent may spell it differently from the inherited variable is recorded here.
  const flipped =
    agentDir[0] === agentDir[0].toLowerCase()
      ? agentDir[0].toUpperCase() + agentDir.slice(1)
      : agentDir[0].toLowerCase() + agentDir.slice(1);
  const cased = spawnBundle(bundle, agentDir);
  try {
    cased.send({ type: "hello", v: PROTOCOL_VERSION, build: BUILD, agentDir: flipped });
    const answer = await cased.next();
    cased.end();
    return answer.type === "ready"
      ? "a differently cased drive letter is accepted"
      : "a differently cased drive letter is REFUSED";
  } finally {
    cased.kill();
    await cased.gone();
  }
}

function alive(pid: number): boolean {
  if (process.platform === "win32") {
    // The task list is the platform's own answer; a signal-0 probe is not relied on here.
    const listed = Bun.spawnSync(["tasklist", "/FI", `PID eq ${pid}`, "/NH", "/FO", "CSV"]);
    return listed.stdout.toString().includes(`"${pid}"`);
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === "EPERM";
  }
}

function killPid(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

/** The first line a child prints on stdout, or an empty string when it prints none in time. */
async function firstStdoutLine(
  stdout: ReadableStream<Uint8Array>,
  timeoutMs: number,
): Promise<string> {
  const reader = stdout.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
  });
  try {
    for (;;) {
      const chunk = await Promise.race([reader.read(), deadline]);
      if (chunk === undefined || chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
      if (text.includes("\n")) break;
    }
  } finally {
    // A pending timer would keep this process alive long after the checks finished.
    clearTimeout(timer);
    reader.releaseLock();
  }
  return text.split("\n")[0].trim();
}

/**
 * Parent death. A separate process plays the parent (this script's `--parent` role): it
 * starts the worker, then a sibling child, and is then killed outright. The sibling outlives
 * it, so a pipe end the sibling inherited would keep the worker's stdin open; the worker
 * must still be gone within its bound. With `blocked`, the worker's main thread is inside
 * SQLite's busy wait on a writer this process holds when the parent dies.
 */
async function parentDeath(
  bundle: string,
  agentDir: string,
  blocked: boolean,
): Promise<{ elapsedMs: number; siblingSurvived: boolean }> {
  const state = blocked ? "blocked on the ledger writer" : "idle";
  let holder: Database | undefined;
  if (blocked) {
    // A record parked in the spool gives the pass a first write, and the held writer makes
    // that write wait inside one synchronous call for longer than the bound.
    const spool = spoolFilePath(agentDir, "session");
    mkdirSync(dirname(spool), { recursive: true });
    writeFileSync(spool, `\n${JSON.stringify(record("r2"))}\n`);
    holder = new Database(ledgerDbPath(agentDir));
    holder.exec("BEGIN IMMEDIATE");
  }
  const parent = Bun.spawn({
    cmd: [process.execPath, SELF, "--parent", bundle, agentDir, blocked ? "pass" : "idle"],
    cwd: ROOT,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  let pids: { worker?: number; sibling?: number } = {};
  try {
    const line = await firstStdoutLine(parent.stdout, 30_000);
    if (!line.startsWith("{"))
      fail(`the parent process did not report its children: ${JSON.stringify(line)}`);
    pids = JSON.parse(line) as { worker: number; sibling: number };
    const worker = pids.worker as number;
    const sibling = pids.sibling as number;
    if (!alive(worker) || !alive(sibling))
      fail("the worker or its sibling was not running before the parent was killed");
    // Inside the busy wait, far short of its end.
    if (blocked) await Bun.sleep(700);
    const killedAt = Date.now();
    parent.kill(9);
    while (alive(worker)) {
      if (Date.now() - killedAt > 8_000)
        fail(`the worker outlived its killed parent by more than 8 s (${state})`);
      await Bun.sleep(20);
    }
    const elapsed = Date.now() - killedAt;
    const siblingSurvived = alive(sibling);
    if (!siblingSurvived && process.platform !== "win32")
      fail("the sibling child died with the parent, so the check did not cover its case");
    if (elapsed > PARENT_DEATH_BOUND_MS + OBSERVE_SLACK_MS)
      fail(`the worker took ${elapsed} ms to exit after its parent was killed (${state})`);
    return { elapsedMs: elapsed, siblingSurvived };
  } finally {
    parent.kill(9);
    killPid(pids.worker);
    killPid(pids.sibling);
    await parent.exited;
    if (holder) {
      try {
        holder.exec("ROLLBACK");
      } catch {
        // Nothing was written under it.
      }
      holder.close();
    }
  }
}

/** The `--parent` role: start the worker and a sibling, report their pids, then serve. */
async function parentRole(bundle: string, agentDir: string, mode: string): Promise<void> {
  const worker = spawnBundle(bundle, agentDir);
  let sibling: ReturnType<typeof Bun.spawn> | undefined;
  try {
    // Started after the worker, so the worker's pipes exist when this child is created.
    sibling = Bun.spawn({
      cmd: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    await handshake(worker, agentDir);
    worker.heartbeat();
    if (mode === "pass") {
      worker.send({ type: "pass", id: 7, channels: { files: true }, deadlineMs: 60_000, epoch: 0 });
      for (;;) {
        const message = await worker.next();
        if (message.type === "progress" && message.note === "pass-started") break;
      }
    }
    process.stdout.write(`${JSON.stringify({ worker: worker.pid, sibling: sibling.pid })}\n`);
  } catch (error) {
    worker.kill();
    sibling?.kill();
    await Promise.all([worker.gone(), sibling?.exited]);
    throw error;
  }
  for (;;) {
    const message = await worker.next(600_000);
    if (message.type === "request")
      worker.send({ type: "reply", rid: message.rid, result: REPLIES[message.kind] });
  }
}

async function main(): Promise<void> {
  const stage = mkdtempSync(join(tmpdir(), "kimchi-worker-windows-"));
  try {
    const bundle = join(stage, "worker.mjs");
    await buildWorkerBundle(BUILD, bundle);

    // A parent built from a different commit must be refused, with nothing but
    // the refusal emitted, and no secret-shaped field in it.
    const refused = spawnBundle(bundle, stage);
    try {
      refused.send({
        type: "hello",
        v: PROTOCOL_VERSION,
        build: "a-different-build",
        agentDir: stage,
      });
      const refusal = JSON.parse(await firstLine(refused));
      if (refusal.type !== "error" || !String(refusal.message).includes("build mismatch"))
        fail(`expected a build-mismatch refusal, got ${JSON.stringify(refusal)}`);
      refused.end();
      const exit = await refused.exited();
      if (exit.code === 0 && exit.signal === null) fail("the refused worker exited zero");
      if (refused.lines().length !== 1) fail("the refusal emitted more than one line");
      const emitted = JSON.stringify(refused.lines()).toLowerCase();
      if (emitted.includes("token") || emitted.includes("bearer "))
        fail("the refusal mentions a token");
    } finally {
      refused.kill();
      await refused.gone();
    }

    // Its own build is accepted, and stdin EOF exits it cleanly within two seconds.
    const accepted = spawnBundle(bundle, stage);
    try {
      accepted.send({ type: "hello", v: PROTOCOL_VERSION, build: BUILD, agentDir: stage });
      const ready = JSON.parse(await firstLine(accepted));
      if (ready.type !== "ready" || ready.v !== PROTOCOL_VERSION || ready.build !== BUILD)
        fail(`expected a ready handshake, got ${JSON.stringify(ready)}`);
      accepted.end();
      const started = Date.now();
      const exit = await accepted.exited(2_000);
      if (exit.code !== 0 || exit.signal !== null)
        fail(
          `the accepted worker exited ${exit.code} (signal ${exit.signal}): ${accepted.stderrText()}`,
        );
      if (Date.now() - started > 2_000)
        fail("the accepted worker took longer than two seconds to exit");
    } finally {
      accepted.kill();
      await accepted.gone();
    }
    console.log(
      "worker-windows smoke: refused a mismatched build, accepted its own, exited on EOF",
    );

    const agentDir = seededAgentDir(stage, "agent");
    const asked = await realPassAndCancel(bundle, agentDir);
    console.log(
      `worker-windows smoke: one real pass done (host requests: ${asked}), a second canceled mid-request`,
    );

    if (process.platform === "win32")
      console.log(
        `worker-windows smoke: a trailing separator is accepted; ${await alternateSpelling(bundle, agentDir)}`,
      );

    const { elapsedMs: idle, siblingSurvived: idleSiblingSurvived } = await parentDeath(
      bundle,
      agentDir,
      false,
    );
    const { elapsedMs: blocked, siblingSurvived: blockedSiblingSurvived } = await parentDeath(
      bundle,
      agentDir,
      true,
    );
    if (idleSiblingSurvived && blockedSiblingSurvived)
      console.log(
        `worker-windows smoke: a killed parent with a live sibling ended the worker in ${idle} ms idle, ${blocked} ms blocked on the ledger writer`,
      );
    else
      console.log(
        `worker-windows smoke: a killed parent ended the worker in ${idle} ms idle, ${blocked} ms blocked on the ledger writer; the sibling child died with the parent, so the inherited-pipe case was not exercised on this platform`,
      );
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

const run =
  process.argv[2] === "--parent"
    ? parentRole(process.argv[3], process.argv[4], process.argv[5])
    : main();
run.catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
