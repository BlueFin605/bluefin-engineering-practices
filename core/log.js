import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, parse, resolve } from 'node:path';

/**
 * One event-log line. `ts` is filled in by appendLog when absent.
 *
 * @typedef {object} LogEntry
 * @property {string} [ts] ISO timestamp.
 * @property {string} event Neutral event name.
 * @property {string} repo Repo the event was about (the first of `repos`); the repo the hook ran in when the handler named none.
 * @property {string[]} [repos] Every repo the event concerned, present only when there is more than one.
 * @property {string} [initiative] Initiative the event belongs to (the first of `initiatives`): the plan's own for plan events, else the repo's branch-mapped or active one from the repo config. Omitted when unknown.
 * @property {string[]} [initiatives] Every initiative the event concerned, present only when there is more than one.
 * @property {unknown[]} checks Check results run for this event.
 * @property {'allow'|'block'|'deferred'|'ask'} decision `deferred`: allowed while a still-running subagent's failing files were reported, not enforced.
 * @property {number} durationMs
 * @property {number} [contextChars] Characters of practice text this event injected into the agent's context; omitted when it injected none.
 * @property {number} [tokens]
 * @property {number} [costUsd] Reported cost of any model call made for this event.
 * @property {string} [escalation] Why a human or a stronger reviewer was needed.
 * @property {string} [reason] Why the event blocked, else the escalation text: the first {@link REASON_MAX} characters.
 */

/** Characters of a block or escalation reason kept in a log line. */
export const REASON_MAX = 300;
/** Must-fix findings kept per reviewer check in a log line; the rest are only counted (`mustFix`). */
export const FINDINGS_MAX = 5;
/** Characters kept of each logged must-fix finding message. */
export const FINDING_MESSAGE_MAX = 200;

/**
 * @param {string} text
 * @param {number} max
 * @returns {string} The text cut to `max` characters, ending in an ellipsis when it was cut.
 */
export function truncate(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}\u2026` : text;
}

/**
 * Compact form of a reviewer's must-fix findings for the log: at most {@link FINDINGS_MAX}, each message cut
 * to {@link FINDING_MESSAGE_MAX} characters, so a must-fix finding can be checked afterwards without bloating the line.
 * @param {Array<{item: string, itemId?: number|null, message: string}>} mustFix
 * @returns {Array<{item: string, itemId?: number, message: string}>}
 */
export function logFindings(mustFix) {
  return mustFix.slice(0, FINDINGS_MAX).map((f) => ({ item: truncate(String(f.item), 80), ...(Number.isInteger(f.itemId) && { itemId: f.itemId }), message: truncate(String(f.message), FINDING_MESSAGE_MAX) }));
}

/**
 * Append one JSONL line. No-op when `file` is falsy. Creates the parent directory.
 * @param {string|undefined} file
 * @param {LogEntry} entry
 */
export function appendLog(file, entry) {
  if (!file) return;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`);
}

/**
 * Repo name from a remote URL (`git@host:owner/name.git`, `https://host/owner/name`).
 * @param {string} url
 * @returns {string|undefined}
 */
function nameFromUrl(url) {
  const last = url.trim().replace(/\/+$/, '').split(/[/:\\]/).pop() ?? '';
  const name = last.replace(/\.git$/, '');
  return name || undefined;
}

/**
 * The `origin` remote's repo name from a git config file, if it has one.
 * @param {string} gitDir
 * @returns {string|undefined}
 */
function originName(gitDir) {
  try {
    const m = /\[remote "origin"\][^[]*?\burl\s*=\s*(.+)/.exec(readFileSync(join(gitDir, 'config'), 'utf8'));
    return m ? nameFromUrl(m[1]) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Name of the real repo for a checkout root. A plain checkout (`.git` directory) is its own
 * basename. A linked worktree (`.git` file whose gitdir has a `commondir`) resolves to its main
 * working tree's basename, or to the origin remote's name when the common dir is not a plain
 * `<repo>/.git` (a submodule's worktree). A submodule checkout keeps its own basename.
 * @param {string} root Directory holding `.git`.
 * @returns {string}
 */
function realRepoName(root) {
  const own = basename(root) || parse(root).root;
  try {
    const dotGit = join(root, '.git');
    if (statSync(dotGit).isDirectory()) return own;
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'));
    if (!m) return own;
    const gitDir = resolve(root, m[1].trim());
    const common = resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim());
    return basename(common) === '.git' ? basename(dirname(common)) : (originName(common) ?? own);
  } catch {
    return own;
  }
}

/**
 * Real repo containing `path` (a directory or a file, which need not exist): the nearest ancestor
 * holding `.git`, with linked worktrees resolved to their main repo. Null outside any repo.
 * Walks the filesystem rather than spawning git, as the Stop hook fires every turn.
 * @param {string} path
 * @returns {string|null}
 */
export function repoOf(path) {
  let dir = resolve(path);
  for (;;) {
    if (existsSync(join(dir, '.git'))) return realRepoName(dir);
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Name of the repo containing `cwd` (see {@link repoOf}); falls back to the basename of cwd.
 * @param {string} cwd
 * @returns {string}
 */
export function repoName(cwd) {
  return repoOf(cwd) ?? (basename(cwd) || parse(cwd).root);
}

/**
 * Repo name from a GitHub `owner/name` string.
 * @param {string} nameWithOwner
 * @returns {string|undefined}
 */
export function repoFromSlug(nameWithOwner) {
  return /^[^/\s]+\/([^/\s]+)$/.exec(nameWithOwner)?.[1];
}

/**
 * Current branch of the checkout containing `path`, read from `HEAD` without spawning git
 * (linked worktrees and submodules, whose `.git` is a file, are followed). Undefined when
 * detached, outside a repo, or unreadable.
 * @param {string} path
 * @returns {string|undefined}
 */
export function branchOf(path) {
  let dir = resolve(path);
  for (;;) {
    const dotGit = join(dir, '.git');
    if (existsSync(dotGit)) {
      try {
        let gitDir = dotGit;
        if (!statSync(dotGit).isDirectory()) {
          const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'));
          if (!m) return undefined;
          gitDir = resolve(dir, m[1].trim());
        }
        return /^ref:\s*refs\/heads\/(.+?)\s*$/m.exec(readFileSync(join(gitDir, 'HEAD'), 'utf8'))?.[1];
      } catch {
        return undefined;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}
