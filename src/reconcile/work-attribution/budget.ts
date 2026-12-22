/**
 * Raised when a reconcile channel's pass budget runs out. `madeProgress` is true when the
 * interrupted work left durable progress (a saved checkpoint, index or append) that a later pass
 * resumes from, so a starving-but-converging channel is not reported as a failure.
 */
export class ReconciliationBudgetError extends Error {
  constructor(
    message: string,
    readonly madeProgress: boolean,
  ) {
    super(message);
    this.name = "ReconciliationBudgetError";
  }
}
