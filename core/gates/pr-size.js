import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import picomatch from 'picomatch';

// pr-size check: counts the added + deleted lines a pull request brings and fails when the total is over
// the limit. Run as `node {core}/gates/pr-size.js` by practices/definition-of-done/pr-size.md on
// pr.changed; the hook passes its settings in BEP_PR, BEP_PR_SIZE_LIMIT, BEP_PR_SIZE_EXCLUDE (a JSON list)
// and BEP_PR_SIZE_LABEL.

export const DEFAULT_PR_SIZE_LIMIT = 400;
export const DEFAULT_PR_SIZE_LABEL = 'size-exception';
/** @type {readonly string[]} */
export const DEFAULT_PR_SIZE_EXCLUDE = Object.freeze([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'packages.lock.json',
  '*.snap',
  '*.svg',
  '*.Designer.cs',
  '*ModelSnapshot.cs',
  'dist/**',
]);

const LARGEST = 5;

/**
 * @callback Runner
 * @param {string} cmd
 * @param {string[]} args
 * @param {string} cwd
 * @returns {string} stdout; throws on a non-zero exit.
 */

/** @type {Runner} */
const defaultRun = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });

/**
 * The new path of a `git diff --numstat` path column (`a => b`, `dir/{a => b}/f`).
 * @param {string} p
 * @returns {string}
 */
function newPath(p) {
  if (p.includes('{')) return p.replace(/\{([^}]*) => ([^}]*)\}/, '$2').replace(/\/{2,}/g, '/');
  const i = p.indexOf(' => ');
  return i === -1 ? p : p.slice(i + 4);
}

/**
 * Parse `git diff --numstat` output into counted files; binary files (`-` counts) are dropped.
 * @param {string} text
 * @returns {Array<{file: string, lines: number}>}
 */
export function parseNumstat(text) {
  /** @type {Array<{file: string, lines: number}>} */
  const out = [];
  for (const line of text.split('\n')) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line.trim() ? line : '');
    if (!m || m[1] === '-' || m[2] === '-') continue;
    out.push({ file: newPath(m[3]), lines: Number(m[1]) + Number(m[2]) });
  }
  return out;
}

/**
 * @param {Runner} run @param {string} cwd @param {string} ref
 * @returns {boolean}
 */
function refExists(run, cwd, ref) {
  try {
    run('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd);
    return true;
  } catch {
    return false;
  }
}

/**
 * The commit to diff from: the merge base of HEAD and the PR's base branch (the PR's own base from
 * `gh pr view` when a PR number is known, else the remote's default branch). Null when none is found.
 * @param {{cwd: string, pr?: string, run: Runner}} o
 * @returns {string|null}
 */
function findMergeBase({ cwd, pr, run }) {
  /** @type {string[]} */
  const names = [];
  if (pr) {
    try {
      const name = JSON.parse(run('gh', ['pr', 'view', pr, '--json', 'baseRefName'], cwd)).baseRefName;
      if (typeof name === 'string' && name) names.push(name);
    } catch {
      // Fall through to the remote default branch.
    }
  }
  if (names.length === 0) {
    try {
      const head = run('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], cwd).trim();
      if (head) names.push(head.replace(/^origin\//, ''));
    } catch {
      // No remote default branch.
    }
  }
  for (const name of names) {
    for (const ref of [`origin/${name}`, name]) {
      if (!refExists(run, cwd, ref)) continue;
      try {
        const base = run('git', ['merge-base', ref, 'HEAD'], cwd).trim();
        if (base) return base;
      } catch {
        // Try the next candidate.
      }
    }
  }
  return null;
}

/**
 * True when the PR carries `label`. A `gh` failure means no exception, never a crash.
 * @param {{cwd: string, pr?: string, label: string, run: Runner}} o
 * @returns {boolean}
 */
function hasExceptionLabel({ cwd, pr, label, run }) {
  if (!pr) return false;
  try {
    const labels = JSON.parse(run('gh', ['pr', 'view', pr, '--json', 'labels'], cwd)).labels;
    return Array.isArray(labels) && labels.some((l) => l?.name === label);
  } catch {
    return false;
  }
}

/**
 * @typedef {object} PrSizeResult
 * @property {boolean} ok
 * @property {string} message
 * @property {number} total Counted lines (0 when no base was found).
 */

/**
 * @param {object} o
 * @param {string} o.cwd Repo directory.
 * @param {string} [o.pr] PR number; without one only the base lookup falls back to the remote default and no label is read.
 * @param {number} [o.limit]
 * @param {readonly string[]} [o.exclude] Globs for files that do not count (replaces the defaults).
 * @param {string} [o.label]
 * @param {Runner} [o.run] Command runner (tests).
 * @returns {PrSizeResult}
 */
export function checkPrSize({ cwd, pr, limit = DEFAULT_PR_SIZE_LIMIT, exclude = DEFAULT_PR_SIZE_EXCLUDE, label = DEFAULT_PR_SIZE_LABEL, run = defaultRun }) {
  const base = findMergeBase({ cwd, pr, run });
  if (!base) return { ok: true, message: 'pr-size: no base branch found; not checked.', total: 0 };
  let text;
  try {
    text = run('git', ['diff', '--numstat', base, 'HEAD'], cwd);
  } catch {
    return { ok: true, message: 'pr-size: cannot read the diff; not checked.', total: 0 };
  }
  // A pattern without a slash matches at any depth; one with a slash is matched against the whole path.
  const matchers = exclude.map((g) => picomatch(g, { matchBase: !g.includes('/'), dot: true }));
  const isExcluded = (/** @type {string} */ f) => matchers.some((m) => m(f));
  const files = parseNumstat(text).filter((f) => !isExcluded(f.file));
  const total = files.reduce((n, f) => n + f.lines, 0);
  if (total <= limit) return { ok: true, message: `pr-size: ${total} changed lines, within the limit of ${limit}.`, total };
  if (hasExceptionLabel({ cwd, pr, label, run })) {
    return { ok: true, message: `pr-size: ${total} changed lines is over the limit of ${limit}, allowed by the "${label}" label.`, total };
  }
  const largest = [...files].sort((a, b) => b.lines - a.lines).slice(0, LARGEST);
  const message = [
    `pr-size: this pull request changes ${total} lines (added + deleted), over the limit of ${limit}.`,
    `Largest files:`,
    ...largest.map((f) => `  ${f.lines}  ${f.file}`),
    `Split the pull request into smaller ones. If it cannot be split, say why in the PR description and add the "${label}" label.`,
  ].join('\n');
  return { ok: false, message, total };
}

/**
 * @param {string|undefined} v @returns {string[]|undefined}
 */
function parseList(v) {
  if (!v) return undefined;
  try {
    const a = JSON.parse(v);
    return Array.isArray(a) && a.every((x) => typeof x === 'string') ? a : undefined;
  } catch {
    return undefined;
  }
}

/** CLI entry: settings from the environment, result on stdout, exit 1 when over the limit. */
function main() {
  const env = process.env;
  const limit = Number(env.BEP_PR_SIZE_LIMIT);
  const r = checkPrSize({
    cwd: process.cwd(),
    pr: env.BEP_PR || undefined,
    limit: Number.isInteger(limit) && limit > 0 ? limit : undefined,
    exclude: parseList(env.BEP_PR_SIZE_EXCLUDE),
    label: env.BEP_PR_SIZE_LABEL || undefined,
  });
  process.stdout.write(`${r.message}\n`);
  process.exit(r.ok ? 0 : 1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
