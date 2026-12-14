import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { basename, dirname, join, parse } from 'node:path';

/**
 * One event-log line. `ts` is filled in by appendLog when absent.
 *
 * @typedef {object} LogEntry
 * @property {string} [ts] ISO timestamp.
 * @property {string} event Neutral event name.
 * @property {string} repo Repo name the hook ran in.
 * @property {unknown[]} checks Check results run for this event.
 * @property {'allow'|'block'|'deferred'} decision `deferred`: allowed while a still-running subagent's failing files were reported, not enforced.
 * @property {number} durationMs
 * @property {number} [tokens]
 * @property {number} [costUsd] Reported cost of any model call made for this event.
 * @property {string} [escalation] Why a human or a stronger reviewer was needed.
 */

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
 * Name of the repo containing `cwd`: basename of the nearest ancestor holding `.git`
 * (a directory, or a file for worktrees and submodules); falls back to basename of cwd.
 * Walks the filesystem rather than spawning git, as the Stop hook fires every turn.
 * @param {string} cwd
 * @returns {string}
 */
export function repoName(cwd) {
  let dir = cwd;
  for (;;) {
    if (existsSync(join(dir, '.git'))) return basename(dir);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return basename(cwd) || parse(cwd).root;
}
