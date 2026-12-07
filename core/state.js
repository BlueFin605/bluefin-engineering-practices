import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

// Hook state files. PostToolUse hooks can run in parallel, so a reader must never see a
// half-written file: writes go to a temp file in the same directory and are renamed into place.

/**
 * The directory hook state and relative event paths are anchored to: the Claude Code project
 * directory when known (so a `cd` into a submodule does not move state), else the payload cwd.
 * @param {{projectDir?: string, cwd: string}} ctx
 * @returns {string}
 */
export const projectRoot = (ctx) => ctx.projectDir || ctx.cwd;

/**
 * Directory for hook state files: `ctx.stateDir` (the log's directory), else `<project root>/.bep`.
 * @param {{stateDir?: string, projectDir?: string, cwd: string}} ctx
 * @returns {string}
 */
export const stateDirOf = (ctx) => ctx.stateDir ?? join(projectRoot(ctx), '.bep');

/** Rename retries on Windows, where a reader holding the target open makes rename fail. */
const RENAME_ATTEMPTS = 10;
const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

/** @param {number} ms */
function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Read a JSON file. A missing, unreadable or corrupt file returns `fallback`.
 * @template T
 * @param {string} file
 * @param {T} fallback
 * @returns {any}
 */
export function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/**
 * Write a JSON file atomically: temp file in the same directory, then rename. Creates the
 * directory. Retries the rename briefly on Windows EPERM/EBUSY/EACCES; throws if it never succeeds.
 * @param {string} file
 * @param {unknown} value
 * @param {{rename?: typeof renameSync}} [opts] `rename` is injectable for tests.
 */
export function writeJsonAtomic(file, value, opts = {}) {
  const rename = opts.rename ?? renameSync;
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${basename(file)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  for (let attempt = 1; ; attempt += 1) {
    try {
      rename(tmp, file);
      return;
    } catch (err) {
      const code = /** @type {NodeJS.ErrnoException} */ (err).code;
      if (attempt >= RENAME_ATTEMPTS || !RETRY_CODES.has(code ?? '')) {
        rmSync(tmp, { force: true });
        throw err;
      }
      pause(10 * attempt);
    }
  }
}
