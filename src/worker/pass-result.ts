/**
 * The translation from a finished pass's result to the worker's wire result
 * (reconcile-out-of-process plan, chunk B3). B2's runReconciliationPass
 * returns a JSON-only PassResult with an outcome for every pass channel —
 * files, pull-requests, costs, continuations, reporting — and this module maps
 * it onto the wire's channel set: `pull-requests` becomes `pullRequests`, and
 * the continuation repair the files request runs reports as its own
 * `continuations` result, so its failure is named even when files fails too.
 *
 * Nothing here infers a channel outcome from host request traffic or any
 * other side channel: the pass's own result decides, and the worker's direct
 * knowledge of its own cancellation or deadline only overrides it. The module
 * is separate from the worker entry so the parent's client and the tests can
 * import the mapping without starting the worker's main loop.
 */
import type { PassRun } from "../reconcile/pass.js";
import type { ReconcileChannel } from "../reconcile/pass.js";
import type { TxDurations as LedgerTxDurations } from "../ledger/store.js";
import type { PassChannels, PassMessage, PassResult, TxDurations } from "./protocol.js";

/** Why the pass in flight was aborted. */
export type AbortCause = "cancel" | "deadline" | "parent-gone";

/** One wire result channel, the pass channel it reports, and the requested channel that runs it:
 *  a `files` request also runs the continuation repair. */
const WIRE_CHANNELS: {
  wire: keyof PassResult["channels"];
  pass: ReconcileChannel;
  requestedBy: keyof PassChannels;
}[] = [
  { wire: "files", pass: "files", requestedBy: "files" },
  { wire: "pullRequests", pass: "pull-requests", requestedBy: "pullRequests" },
  { wire: "costs", pass: "costs", requestedBy: "costs" },
  { wire: "continuations", pass: "continuations", requestedBy: "files" },
  { wire: "reporting", pass: "reporting", requestedBy: "reporting" },
];

/** The pass-side state of one finished pass the wire result is built from. */
export interface PassRunForWire {
  /** The repository the next files channel starts from. */
  nextRepository?: string;
  /** Every pass channel's outcome, as the pass reported it. */
  channels: PassRun["channels"];
  /** The pass's measured write-transaction durations, when the backend measures them. */
  txDurations?: LedgerTxDurations;
}

/** Maps the ledger's bucketed histogram onto the wire's cumulative buckets. */
export function wireTxDurations(measured: LedgerTxDurations): TxDurations {
  // The ledger's buckets sit under TX_DURATION_EDGES = [1, 2, 5, 10, 25, 50, 100, 250, ...];
  // the wire reports the plan's checkpoints cumulatively, counting every transaction at or
  // under each ceiling, and everything past 250 ms as the hard-maximum overflow.
  const buckets = measured.buckets;
  const upTo = (edgeIndex: number): number => {
    let total = 0;
    for (let index = 0; index <= edgeIndex && index < buckets.length; index++)
      total += buckets[index];
    return total;
  };
  const upTo25Ms = upTo(4);
  const upTo50Ms = upTo(5);
  const upTo100Ms = upTo(6);
  const upTo250Ms = upTo(7);
  return {
    count: measured.count,
    maxMs: measured.maxMs,
    upTo25Ms,
    upTo50Ms,
    upTo100Ms,
    upTo250Ms,
    over250Ms: Math.max(0, measured.count - upTo250Ms),
  };
}

/**
 * Builds the wire result for one finished pass from what the pass itself
 * reported. The pass's own cancellation and deadline win over everything
 * (the worker knows them directly), a failure that escaped the pass fails
 * every requested channel, and otherwise each wire channel reports the
 * outcome the pass recorded. No channel outcome is inferred from host
 * request traffic.
 */
export function passResultFromRun(
  message: PassMessage,
  state: { aborted: boolean; reason?: AbortCause },
  run: PassRunForWire | undefined,
  passError: unknown,
  redact: (text: string) => string,
): PassResult {
  const aborted = state.aborted;
  const canceled = aborted && state.reason !== "deadline";
  const describeError = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);
  const channels: PassResult["channels"] = {};
  for (const { wire: name, pass, requestedBy } of WIRE_CHANNELS) {
    if (!message.channels[requestedBy]) continue;
    if (canceled) {
      channels[name] = { outcome: "canceled" };
      continue;
    }
    if (aborted) {
      channels[name] = {
        outcome: "failed",
        error: "the pass exceeded its deadline",
      };
      continue;
    }
    // A failure that escaped the pass fails every requested channel: the
    // pass never reached the point where a channel could report for itself.
    // A lost lease arrives here as ReconcileLeaseLostError, and the worker's
    // own startup failures (an unwritable agent directory) as plain errors.
    if (passError !== undefined) {
      channels[name] = {
        outcome: "failed",
        error: redact(describeError(passError)),
      };
      continue;
    }
    const reported = run?.channels[pass];
    if (reported !== undefined) {
      if (reported.outcome === "failed")
        channels[name] = {
          outcome: "failed",
          ...(reported.error === undefined ? {} : { error: redact(reported.error) }),
        };
      // A channel the pass never ran (a skipped one) or one it stopped on
      // its own signal reports as not-run on the wire: no error, no ok.
      else if (reported.outcome !== "ok") channels[name] = { outcome: "canceled" };
      else channels[name] = { outcome: "ok" };
      continue;
    }
    channels[name] = {
      outcome: "failed",
      error: "the pass ended without reporting the channel",
    };
  }
  const results = Object.values(channels);
  const outcome = canceled
    ? "canceled"
    : aborted || passError !== undefined
      ? "failed"
      : results.some((channel) => channel?.outcome === "failed")
        ? "failed"
        : results.some((channel) => channel?.outcome === "canceled")
          ? "canceled"
          : "ok";
  return {
    outcome,
    channels,
    ...(run?.nextRepository === undefined ? {} : { nextRepository: run.nextRepository }),
    ...(run?.txDurations === undefined ? {} : { txDurations: wireTxDurations(run.txDurations) }),
  };
}
