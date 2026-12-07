// Time limits for one hook run. Claude Code kills a hook at its configured timeout (300s in the
// Home settings); a killed hook fails open, saves no state and orphans its children, and then the
// same thing happens again next turn. So every hook run carries a total deadline that sits inside
// the hook timeout, and each slow step (Jira calls, the reviewer, each check) is capped by it.

/** Per-check timeout for Definition-of-Done and pull-request checks (BEP_CONFIG `checkTimeoutMs`). */
export const DEFAULT_CHECK_TIMEOUT_MS = 120_000;
/** Total time one hook run may spend (BEP_CONFIG `deadlineMs`). Keep it below the hook timeout. */
export const DEFAULT_DEADLINE_MS = 270_000;
/** Do not start a review with less time than this left. */
export const MIN_REVIEW_MS = 20_000;
/** Do not start a check, or a Jira sync step, with less time than this left. */
export const MIN_STEP_MS = 5_000;

/**
 * Milliseconds left before the run's deadline (Infinity when there is none).
 * @param {{deadline?: number}} ctx `deadline` is an absolute `Date.now()` value.
 * @returns {number}
 */
export function remaining(ctx) {
  return typeof ctx.deadline === 'number' ? ctx.deadline - Date.now() : Infinity;
}
