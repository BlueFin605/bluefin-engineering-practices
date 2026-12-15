import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { matchFiles } from '../loader/index.js';

/**
 * @typedef {import('../loader/index.js').Piece} Piece
 */

/**
 * @typedef {object} CheckResult
 * @property {string} pieceId
 * @property {string} command
 * @property {string} dir Directory the command ran in.
 * @property {number|null} exitCode `null` when killed (timeout) or failed to start.
 * @property {number} durationMs
 * @property {string} output Combined stdout/stderr (untrimmed).
 * @property {boolean} timedOut
 * @property {string} [why] The piece's `why:`, when it has one.
 */

/**
 * @typedef {object} GateResult
 * @property {'allow'|'block'} decision
 * @property {string} reason
 * @property {CheckResult[]} results
 * @property {Array<{pieceId: string, command: string, dir: string}>} skipped Checks not run (or cut short) because the deadline was reached.
 * @property {Array<{pieceId: string, command: string, dir: string}>} noScript Plain `npm run <script>` / `npm test` checks not run because the package does not define that script.
 */

/**
 * @typedef {object} RunOptions
 * @property {string} root Repo root that relative changed files are relative to.
 * @property {number} [timeoutMs] Per-check timeout; default 120000.
 * @property {Record<string, string>} [env] Extra environment variables for every check, added to the hook's own.
 * @property {number} [deadline] Absolute `Date.now()` time by which all checks must finish. A check is not
 *   started with less than 5s left, and its timeout is cut to the time left; a check cut short by the
 *   deadline is reported in `skipped`, not as a failure.
 */

const DEFAULT_TIMEOUT_MS = 120000;
const MIN_CHECK_MS = 5000;
const TAIL_LINES = 60;
/** Directory of the framework's `core/`, substituted for `{core}` in a piece's `check`. */
const CORE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..').replace(/\\/g, '/');

/**
 * The line appended to a failure reason: the piece's `why:`, when it has one.
 * @param {{why?: string}} r
 * @returns {string} Empty, or a newline then `Why: <why>`.
 */
export function whyLine(r) {
  return r.why ? `\nWhy: ${r.why}` : '';
}

/**
 * Replace `{core}` in a check with the framework's core directory, so a piece can run a script that
 * ships with the framework (`node {core}/gates/pr-size.js`). The word is quoted when the path has spaces.
 * @param {string} command
 * @returns {string}
 */
export function expandCheck(command) {
  return command.replace(/(\S*)\{core\}(\S*)/g, (_m, pre, post) => {
    const word = `${pre}${CORE_DIR}${post}`;
    return /\s/.test(CORE_DIR) ? `"${word}"` : word;
  });
}

/**
 * @param {string} dir
 * @returns {boolean} true when dir holds a package.json or a *.csproj
 */
function isProjectDir(dir) {
  if (existsSync(join(dir, 'package.json'))) return true;
  try {
    return readdirSync(dir).some((n) => n.toLowerCase().endsWith('.csproj'));
  } catch {
    return false;
  }
}

/**
 * Nearest ancestor of `file` (inclusive of its own directory), bounded by `root`,
 * that holds a package.json or *.csproj, or null when there is none.
 * @param {string} file Absolute path.
 * @param {string} root Absolute root.
 * @returns {string|null}
 */
export function resolveProjectDir(file, root) {
  let dir = dirname(file);
  for (;;) {
    if (isProjectDir(dir)) return dir;
    if (dir === root) return null;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * The script a plain npm check would run: `npm run <script>` gives `<script>`, and `npm test` / `npm t`
 * give `test`. Anything else (extra arguments, other commands, other package managers) gives null,
 * so only the simple forms are ever treated as skippable.
 * @param {string} command
 * @returns {string|null}
 */
function npmScriptOf(command) {
  const m = /^npm\s+(?:run(?:-script)?\s+([A-Za-z0-9:_.-]+)|(test|t))\s*$/.exec(command.trim());
  return m ? (m[1] ?? 'test') : null;
}

/**
 * True when `command` is a plain npm script check and the package.json in `dir` exists, parses and does not
 * define that script. Such a package has nothing to run: failing it would block work in a package that
 * deliberately has no such script (for example a Playwright-only package with no `lint` or `test`).
 * An unreadable package.json is not treated as missing, so a broken file still fails loudly.
 * @param {string} command
 * @param {string} dir
 * @returns {boolean}
 */
function lacksNpmScript(command, dir) {
  const script = npmScriptOf(command);
  if (script === null) return false;
  const file = join(dir, 'package.json');
  if (!existsSync(file)) return false;
  try {
    const pkg = JSON.parse(readFileSync(file, 'utf8'));
    const scripts = pkg && typeof pkg === 'object' ? pkg.scripts : undefined;
    return !(scripts && typeof scripts === 'object' && Object.prototype.hasOwnProperty.call(scripts, script));
  } catch {
    return false;
  }
}

/**
 * Last `n` lines of text.
 * @param {string} text
 * @param {number} n
 * @returns {string}
 */
function tail(text, n) {
  const lines = text.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n');
  return lines.length <= n ? lines.join('\n') : lines.slice(-n).join('\n');
}

/**
 * Kill a spawned shell and its children.
 * @param {import('node:child_process').ChildProcess} child
 */
function killTree(child) {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }
}

/**
 * Run one shell command in `dir`.
 * @param {string} pieceId
 * @param {string} command
 * @param {string} dir
 * @param {number} timeoutMs
 * @param {Record<string, string>} [env]
 * @returns {Promise<CheckResult>}
 */
function runCommand(pieceId, command, dir, timeoutMs, env) {
  return new Promise((resolvePromise) => {
    const started = Date.now();
    let output = '';
    let timedOut = false;
    let settled = false;
    const child = spawn(expandCheck(command), {
      cwd: dir,
      env: env ? { ...process.env, ...env } : process.env,
      shell: true,
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    const finish = (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ pieceId, command, dir, exitCode, durationMs: Date.now() - started, output, timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    child.on('error', (err) => {
      output += `${err.message}\n`;
      finish(null);
    });
    child.on('close', (code) => finish(timedOut ? null : code));
  });
}

/**
 * Run each piece's `check` command in the project directory above each matching
 * changed file (a piece with no `paths` runs once at `root`), sequentially, de-duplicated
 * per (command, dir).
 * @param {Piece[]} pieces
 * @param {string[]} changedFiles Relative to `opts.root`, or absolute.
 * @param {RunOptions} opts
 * @returns {Promise<GateResult>}
 */
export async function runChecks(pieces, changedFiles, opts) {
  const root = resolve(opts.root);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const relFiles = changedFiles.map((f) => (isAbsolute(f) ? relative(root, f) : f));

  /** @type {Map<string, {pieceId: string, command: string, dir: string, why?: string}>} */
  const jobs = new Map();
  for (const piece of pieces) {
    if (!piece.check) continue;
    for (const rel of matchFiles(piece, relFiles)) {
      // A path-scoped check (e.g. `npm test` for *.js) is a project check: it runs in the project
      // above each matching file, and a file outside any project has nothing to run it in, so it
      // is skipped. A repo-wide piece (no paths) runs once, at root.
      const dir = piece.paths.length ? resolveProjectDir(resolve(root, rel), root) : root;
      if (dir === null) continue;
      const key = `${piece.check}\u0000${dir}`;
      if (!jobs.has(key)) jobs.set(key, { pieceId: piece.id, command: piece.check, dir, why: piece.why });
    }
  }

  /** @type {CheckResult[]} */
  const results = [];
  /** @type {GateResult['skipped']} */
  const skipped = [];
  /** @type {GateResult['noScript']} */
  const noScript = [];
  for (const job of jobs.values()) {
    if (lacksNpmScript(job.command, job.dir)) {
      noScript.push(job);
      continue;
    }
    const left = opts.deadline === undefined ? Infinity : opts.deadline - Date.now();
    if (left < MIN_CHECK_MS) {
      skipped.push(job);
      continue;
    }
    const capped = left < timeoutMs;
    const r = await runCommand(job.pieceId, job.command, job.dir, capped ? left : timeoutMs, opts.env);
    if (job.why) r.why = job.why;
    if (r.timedOut && capped) skipped.push(job);
    else results.push(r);
  }

  const failed = results.filter((r) => r.exitCode !== 0);
  if (failed.length === 0) {
    const base = results.length ? 'All checks passed.' : 'No checks apply.';
    const note = noScript.length
      ? ` Not run (the package defines no such script): ${noScript.map((n) => `\`${n.command}\` in ${n.dir}`).join('; ')}.`
      : '';
    return { decision: 'allow', reason: base + note, results, skipped, noScript };
  }
  const reason = failed
    .map((r) => {
      const why = r.timedOut ? `timed out after ${timeoutMs}ms` : `exited with code ${r.exitCode}`;
      return `Check failed (${r.pieceId}): \`${r.command}\` in ${r.dir} ${why}.\n${tail(r.output, TAIL_LINES)}${whyLine(r)}`;
    })
    .join('\n\n');
  return { decision: 'block', reason, results, skipped, noScript };
}
