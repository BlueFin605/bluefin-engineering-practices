import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

// Hook state files. PostToolUse hooks can run in parallel, so a reader must never see a
// half-written file: writes go to a temp file in the same directory and are renamed into place.

/**
 * The directory hook state and relative event paths are anchored to: the Claude Code project
 * directory when known (so a `cd` into a submodule does not move state), else the payload cwd.
 * @param {{projectDir?: string, cwd: string}} ctx
 * @returns {string}
 */
export const projectRoot = (ctx) => ctx.projectDir || ctx.cwd;

/** @type {Map<string, string>} */
const rootCache = new Map();

/**
 * The project root for a hook that runs without CLAUDE_PROJECT_DIR: the outermost repository holding
 * `start`, so a hook run from a submodule (or a subdirectory) still anchors state and `source:` paths at
 * the superproject. It walks up the file system, without running git: a `.git` directory is a repository
 * root; a `.git` file whose `gitdir:` points into a `modules/` directory is a submodule, so the walk goes
 * on to its superproject; any other `.git` file (a linked worktree) is a root. With no repository above
 * `start`, `start` itself. Cached per process.
 * @param {string} start
 * @returns {string}
 */
export function findProjectRoot(start) {
  const from = resolve(start);
  const cached = rootCache.get(from);
  if (cached !== undefined) return cached;
  /** @type {string|undefined} */
  let submodule;
  let root;
  for (let dir = from; root === undefined; dir = dirname(dir)) {
    const git = join(dir, '.git');
    let kind;
    try {
      kind = statSync(git).isDirectory() ? 'dir' : 'file';
    } catch {
      kind = undefined;
    }
    if (kind === 'dir') root = dir;
    else if (kind === 'file') {
      let gitdir = '';
      try {
        gitdir = (/^gitdir:[ \t]*(.+)$/m.exec(readFileSync(git, 'utf8'))?.[1] ?? '').trim().replace(/\\/g, '/');
      } catch {
        // unreadable: treat as a root
      }
      if (/(^|\/)modules\//.test(gitdir)) submodule = dir;
      else root = dir;
    }
    if (root === undefined && dirname(dir) === dir) root = submodule ?? from;
  }
  rootCache.set(from, root);
  return root;
}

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

/** A lock directory older than this belongs to a crashed holder and is broken. */
export const LOCK_STALE_MS = 5000;
/** Longest a caller waits for the lock before proceeding without it. */
export const LOCK_WAIT_MS = 2000;

/**
 * Run `fn` holding a short mkdir-based lock (`<file>.lock`), so read-modify-write cycles on a
 * shared state file from parallel hooks do not lose updates. A lock older than `staleMs` is broken;
 * waiting is bounded by `waitMs`. Fails open: if the lock cannot be taken in time (or its directory
 * cannot be created at all) `fn` runs unlocked and a line goes to stderr; it never throws for lock reasons.
 * @template T
 * @param {string} file The state file being protected.
 * @param {() => T} fn
 * @param {{staleMs?: number, waitMs?: number}} [opts]
 * @returns {T}
 */
export function withFileLock(file, fn, opts = {}) {
  const staleMs = opts.staleMs ?? LOCK_STALE_MS;
  const waitMs = opts.waitMs ?? LOCK_WAIT_MS;
  const lock = `${file}.lock`;
  let held = false;
  try {
    mkdirSync(dirname(file), { recursive: true });
    const deadline = Date.now() + waitMs;
    for (let attempt = 0; ; attempt += 1) {
      try {
        mkdirSync(lock);
        held = true;
        break;
      } catch (err) {
        if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'EEXIST') throw new Error(String(/** @type {Error} */ (err).message), { cause: err });
        try {
          if (Date.now() - statSync(lock).mtimeMs > staleMs) {
            rmSync(lock, { recursive: true, force: true });
            continue;
          }
        } catch {
          continue; // the holder released between our mkdir and stat
        }
        if (Date.now() >= deadline) throw new Error(`timed out after ${waitMs}ms`, { cause: err });
        pause(Math.min(5 + attempt * 2, 25));
      }
    }
  } catch (err) {
    process.stderr.write(`bep: state lock ${basename(lock)} unavailable (${err instanceof Error ? err.message : err}); continuing unlocked\n`);
  }
  try {
    return fn();
  } finally {
    if (held) rmSync(lock, { recursive: true, force: true });
  }
}
