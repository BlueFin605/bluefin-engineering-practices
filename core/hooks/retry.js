import { remaining } from './limits.js';

/** Per-call timeout for one `gh` invocation, short enough that retries fit inside the hook deadline. */
export const GH_TIMEOUT_MS = 10_000;
/** Retries after the first failed attempt (so up to 3 attempts). */
export const GH_RETRIES = 2;
/** Pause before each retry, in milliseconds. */
export const GH_BACKOFF_MS = [1000, 2000];

const TRANSIENT = /ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|timed? ?out|dial tcp|did not properly respond|connection (reset|refused|closed)|TLS handshake|temporary failure|HTTP 50[234]/i;

/** True when the error looks like a passing network fault rather than a real answer from GitHub. @param {any} err */
export function isTransient(err) {
  const text = [err?.code, err?.message, err?.stderr?.toString?.()].filter(Boolean).join(' ');
  return TRANSIENT.test(text);
}

/** Blocking sleep (hooks run `gh` synchronously). @param {number} ms */
export function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Run `exec`, retrying transient failures with a short backoff. A retry only starts when the time
 * left before `deadline` covers the backoff plus a full per-call timeout.
 * @param {import('./core-adapter.js').Exec} exec
 * @param {string} file @param {string[]} args @param {string} cwd
 * @param {{deadline?: number, sleep?: (ms: number) => void, timeoutMs?: number, backoffMs?: number[]}} [opts]
 * @returns {string}
 */
export function execWithRetry(exec, file, args, cwd, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? GH_TIMEOUT_MS;
  const backoff = opts.backoffMs ?? GH_BACKOFF_MS;
  const sleep = opts.sleep ?? sleepSync;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return exec(file, args, { cwd, timeout: timeoutMs });
    } catch (err) {
      const wait = backoff[Math.min(attempt, backoff.length - 1)] ?? 0;
      if (attempt >= GH_RETRIES || !isTransient(err) || remaining({ deadline: opts.deadline }) < wait + timeoutMs) throw err;
      sleep(wait);
    }
  }
}
