import { execFileSync } from 'node:child_process';
import { basename, resolve } from 'node:path';
import { tokenize } from '../shell.js';
import { GH_TIMEOUT_MS, execWithRetry } from './retry.js';

/**
 * Synchronous command runner: returns stdout, throws on failure. Injectable for tests.
 * @typedef {(file: string, args: string[], opts: {cwd: string, timeout?: number}) => string} Exec
 */

/** @type {Exec} */
export const defaultExec = (file, args, { cwd, timeout = GH_TIMEOUT_MS }) =>
  execFileSync(file, args, { cwd, encoding: 'utf8', windowsHide: true, timeout, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });

/** `gh pr view` on a branch that simply has no pull request. */
const NO_PR = /no pull requests? found/i;

const PR_URL = /https:\/\/[^\s/]+\/([^\s/]+\/[^\s/]+)\/pull\/(\d+)/;

/** Git Bash style `/c/x` paths become `c:/x` on Windows so they resolve. @param {string} p */
const nativePath = (p) => (process.platform === 'win32' ? p.replace(/^\/([a-zA-Z])(?=\/|$)/, '$1:') : p);

/**
 * Walk the command's segments tracking `cd <dir>`, and find a PR-affecting git/gh invocation.
 * @param {string} command
 * @param {string} cwd
 * @returns {{kind: 'create'|'push', dir: string, refs?: string[]}|undefined} `create` wins over `push`; a push carries its non-flag arguments (`refs`: remote, then refspecs).
 */
export function findPrCommand(command, cwd) {
  let dir = cwd;
  /** @type {{kind: 'create'|'push', dir: string, refs: string[]}|undefined} */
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
      push = { kind: 'push', dir: where, refs };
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
 * - `SessionStart` becomes `session.started {source, repoDir}`.
 * - `Stop` becomes `task.closing`; `SubagentStop` becomes `task.closing {agentId, agentType}` (gate that subagent's files only).
 *   `SubagentStart` maps to nothing (it only registers the running subagent).
 * - `PreToolUse` Bash running `git push` (same exclusions) becomes `push.requested {repoDir, refs}`; its handler may deny.
 * - `PostToolUse` Bash running `gh pr create`, or `git push` on a branch with an open PR,
 *   becomes `pr.changed {repoDir, pr, url}`. Never throws. Transient `gh` failures are retried; a branch with no PR emits
 *   nothing, but any other `gh` failure emits `pr.changed {repoDir, unavailable: reason}` so the handler can say the review was skipped.
 *
 * @param {string} hookType `Stop`, `PostToolUse` or `PreToolUse`.
 * @param {Record<string, any>} payload Hook JSON from stdin.
 * @param {{exec?: Exec, deadline?: number, sleep?: (ms: number) => void}} [opts] `exec` runs `gh` synchronously and `sleep`
 *   paces its retries (tests inject both); `deadline` is the hook's absolute deadline.
 * @returns {Array<{event: string, data: Record<string, any>}>}
 */
export function mapEvents(hookType, payload, opts = {}) {
  if (hookType === 'SessionStart') {
    const repoDir = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
    return [{ event: 'session.started', data: { repoDir, ...(typeof payload.source === 'string' && { source: payload.source }) } }];
  }
  if (hookType === 'Stop') {
    return [{ event: 'task.closing', data: { stopHookActive: payload.stop_hook_active === true } }];
  }
  if (hookType === 'SubagentStop') {
    // A subagent finishing closes its own task: same event, scoped to that subagent's files by `agentId`.
    const agentId = typeof payload.agent_id === 'string' && payload.agent_id ? payload.agent_id : undefined;
    if (!agentId) return [];
    return [{ event: 'task.closing', data: { stopHookActive: payload.stop_hook_active === true, agentId, ...(typeof payload.agent_type === 'string' && { agentType: payload.agent_type }) } }];
  }
  if (hookType === 'PostToolUse' && ['Write', 'Edit', 'MultiEdit'].includes(payload.tool_name)) {
    // A written plan.yaml is validated, synced and reviewed at once; the handler ignores files that are not pending.
    const p = payload.tool_input?.file_path;
    if (typeof p !== 'string' || basename(p.replace(/\\/g, '/')) !== 'plan.yaml') return [];
    const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
    return [{ event: 'plan.written', data: { file: resolve(cwd, p).replace(/\\/g, '/') } }];
  }
  if ((hookType !== 'PostToolUse' && hookType !== 'PreToolUse') || payload.tool_name !== 'Bash') return [];
  const command = payload.tool_input?.command;
  if (typeof command !== 'string' || !/\b(gh|git)\b/.test(command)) return [];
  const exec = opts.exec ?? defaultExec;
  try {
    const found = findPrCommand(command, typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd());
    if (!found) return [];
    if (hookType === 'PreToolUse') return found.kind === 'push' ? [{ event: 'push.requested', data: { repoDir: found.dir, refs: found.refs ?? [] } }] : [];
    if (found.kind === 'create') {
      const m = PR_URL.exec(stdoutOf(payload.tool_response));
      if (m) return [{ event: 'pr.changed', data: { repoDir: found.dir, pr: Number(m[2]), url: m[0] } }];
    }
    let view;
    try {
      view = JSON.parse(execWithRetry(exec, 'gh', ['pr', 'view', '--json', 'number,url,state'], found.dir, opts));
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const stderr = String(/** @type {any} */ (err)?.stderr ?? '');
      // A branch with no PR is the normal case for most pushes: nothing to review, nothing to report.
      if (NO_PR.test(`${reason} ${stderr}`)) return [];
      process.stderr.write(`bep: pr.changed detection failed: ${reason}\n`);
      return [{ event: 'pr.changed', data: { repoDir: found.dir, unavailable: reason.split(/\r?\n/)[0] } }];
    }
    if (view?.state !== 'OPEN' || !Number.isInteger(view.number)) return [];
    return [{ event: 'pr.changed', data: { repoDir: found.dir, pr: view.number, url: typeof view.url === 'string' ? view.url : undefined } }];
  } catch (err) {
    process.stderr.write(`bep: pr.changed detection failed: ${err instanceof Error ? err.message : err}\n`);
    return [];
  }
}
