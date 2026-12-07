import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { tokenize } from '../shell.js';

/**
 * Synchronous command runner: returns stdout, throws on failure. Injectable for tests.
 * @typedef {(file: string, args: string[], opts: {cwd: string}) => string} Exec
 */

/** @type {Exec} */
export const defaultExec = (file, args, { cwd }) =>
  execFileSync(file, args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });

const PR_URL = /https:\/\/[^\s/]+\/([^\s/]+\/[^\s/]+)\/pull\/(\d+)/;

/** Git Bash style `/c/x` paths become `c:/x` on Windows so they resolve. @param {string} p */
const nativePath = (p) => (process.platform === 'win32' ? p.replace(/^\/([a-zA-Z])(?=\/|$)/, '$1:') : p);

/**
 * Walk the command's segments tracking `cd <dir>`, and find a PR-affecting git/gh invocation.
 * @param {string} command
 * @param {string} cwd
 * @returns {{kind: 'create'|'push', dir: string}|undefined} `create` wins over `push`.
 */
export function findPrCommand(command, cwd) {
  let dir = cwd;
  /** @type {{kind: 'create'|'push', dir: string}|undefined} */
  let push;
  for (const tokens of tokenize(command)) {
    if (tokens[0] === 'cd' && tokens[1] && tokens[1] !== '-') {
      dir = resolve(dir, nativePath(tokens[1]));
    } else if (tokens[0] === 'gh' && tokens[1] === 'pr' && tokens[2] === 'create') {
      return { kind: 'create', dir };
    } else if (tokens[0] === 'git' && !push) {
      let at = 1;
      let where = dir;
      while (at < tokens.length && tokens[at].startsWith('-')) {
        if (tokens[at] === '-C' && tokens[at + 1]) {
          where = resolve(where, nativePath(tokens[at + 1]));
          at += 2;
        } else if (tokens[at] === '-c') {
          at += 2;
        } else {
          at += 1;
        }
      }
      const rest = tokens.slice(at);
      if (rest[0] !== 'push') continue;
      const flags = rest.slice(1).filter((t) => t.startsWith('-'));
      const refs = rest.slice(1).filter((t) => !t.startsWith('-'));
      const tagsOnly = flags.includes('--tags') && refs.length <= 1;
      if (flags.some((f) => f === '--delete' || f === '-d' || f === '--dry-run' || f === '-n') || tagsOnly || refs.slice(1).some((r) => r.startsWith(':'))) continue;
      push = { kind: 'push', dir: where };
    }
  }
  return push;
}

/** @param {unknown} response Bash tool_response @returns {string} */
function stdoutOf(response) {
  if (typeof response === 'string') return response;
  if (response && typeof response === 'object' && typeof (/** @type {any} */ (response)).stdout === 'string') return /** @type {any} */ (response).stdout;
  return '';
}

/**
 * Built-in adapter: maps Claude Code hook types to the neutral events every
 * project shares. Project adapters (e.g. plan lifecycle) are loaded alongside via `--adapter`.
 *
 * - `Stop` becomes `task.closing`.
 * - `PostToolUse` Bash running `gh pr create`, or `git push` on a branch with an open PR,
 *   becomes `pr.changed {repoDir, pr, url}`. Never throws: a `gh` failure emits nothing.
 *
 * @param {string} hookType `Stop` or `PostToolUse`.
 * @param {Record<string, any>} payload Hook JSON from stdin.
 * @param {{exec?: Exec}} [opts] `exec` runs `gh` synchronously (tests inject it).
 * @returns {Array<{event: string, data: Record<string, any>}>}
 */
export function mapEvents(hookType, payload, opts = {}) {
  if (hookType === 'Stop') {
    return [{ event: 'task.closing', data: { stopHookActive: payload.stop_hook_active === true } }];
  }
  if (hookType !== 'PostToolUse' || payload.tool_name !== 'Bash') return [];
  const command = payload.tool_input?.command;
  if (typeof command !== 'string' || !/\b(gh|git)\b/.test(command)) return [];
  const exec = opts.exec ?? defaultExec;
  try {
    const found = findPrCommand(command, typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd());
    if (!found) return [];
    if (found.kind === 'create') {
      const m = PR_URL.exec(stdoutOf(payload.tool_response));
      if (m) return [{ event: 'pr.changed', data: { repoDir: found.dir, pr: Number(m[2]), url: m[0] } }];
    }
    const view = JSON.parse(exec('gh', ['pr', 'view', '--json', 'number,url,state'], { cwd: found.dir }));
    if (view?.state !== 'OPEN' || !Number.isInteger(view.number)) return [];
    return [{ event: 'pr.changed', data: { repoDir: found.dir, pr: view.number, url: typeof view.url === 'string' ? view.url : undefined } }];
  } catch (err) {
    process.stderr.write(`bep: pr.changed detection failed: ${err instanceof Error ? err.message : err}\n`);
    return [];
  }
}
