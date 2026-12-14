import { execFileSync } from 'node:child_process';
import { basename, resolve } from 'node:path';
import { shellCommands } from './git-command.js';
import { GH_TIMEOUT_MS, execWithRetry } from './retry.js';

/**
 * Synchronous command runner: returns stdout, throws on failure. Injectable for tests.
 * @typedef {(file: string, args: string[], opts: {cwd: string, timeout?: number}) => string} Exec
 */

/** @type {Exec} */
export const defaultExec = (file, args, { cwd, timeout = GH_TIMEOUT_MS }) => {
  // Test guard (vitest config sets BEP_TEST): a test that reaches the real runner forgot to inject `exec`.
  // The adapter swallows exec errors, so also record the hit for the vitest setup file to fail the test.
  if (process.env.BEP_TEST) {
    /** @type {any} */ (globalThis).__bepRealExec = `${file} ${args.join(' ')}`;
    throw new Error(`defaultExec reached under test (${file} ${args.join(' ')}): inject exec`);
  }
  return execFileSync(file, args, { cwd, encoding: 'utf8', windowsHide: true, timeout, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
};

/** `gh pr view` on a branch that simply has no pull request. */
const NO_PR = /no pull requests? found/i;

const PR_URL = /https:\/\/[^\s/]+\/([^\s/]+\/[^\s/]+)\/pull\/(\d+)/;

/**
 * Walk the command's segments tracking `cd <dir>`, and find a PR-affecting git/gh invocation.
 * @param {string} command
 * @param {string} cwd
 * @returns {{kind: 'create'|'push', dir: string, refs?: string[], deleting?: boolean}|undefined} `create` wins over `push`; a push carries its non-flag arguments (`refs`: remote, then refspecs) and `deleting` when it removes a remote branch (`--delete`, `-d`, `:x`). Dry runs and tags-only pushes are skipped.
 */
export function findPrCommand(command, cwd) {
  /** @type {{kind: 'create'|'push', dir: string, refs: string[], deleting?: boolean}|undefined} */
  let push;
  for (const c of shellCommands(command, cwd)) {
    if (c.program === 'gh' && c.args[0] === 'pr' && c.args[1] === 'create') {
      return { kind: 'create', dir: c.dir };
    } else if (c.program === 'git' && c.sub === 'push' && !push) {
      const flags = c.args.filter((t) => t.startsWith('-'));
      const refs = c.args.filter((t) => !t.startsWith('-'));
      const tagsOnly = flags.includes('--tags') && refs.length <= 1;
      if (flags.some((f) => f === '--dry-run' || f === '-n') || tagsOnly) continue;
      const deleting = flags.some((f) => f === '--delete' || f === '-d') || refs.slice(1).some((r) => r.startsWith(':'));
      push = { kind: 'push', dir: c.dir, refs, ...(deleting && { deleting }) };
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
 * - `PreToolUse` Bash becomes `action.requested {commands: [{tokens}]}` (every parsed command, program first), which the human-only check may deny.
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
  if (typeof command !== 'string') return [];
  /** @type {Array<{event: string, data: Record<string, any>}>} */
  const requested = [];
  if (hookType === 'PreToolUse') {
    // Every command is offered to the human-only check (config can name any program), so it is not limited to gh/git.
    const commands = shellCommands(command, typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd())
      .filter((c) => c.program)
      .map((c) => ({ tokens: [c.program, ...(c.sub === undefined ? [] : [c.sub]), ...c.args] }));
    if (commands.length > 0) requested.push({ event: 'action.requested', data: { commands } });
  }
  if (!/\b(gh|git)\b/.test(command)) return requested;
  const exec = opts.exec ?? defaultExec;
  try {
    const found = findPrCommand(command, typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd());
    if (!found) return requested;
    if (hookType === 'PreToolUse') return found.kind === 'push' ? [...requested, { event: 'push.requested', data: { repoDir: found.dir, refs: found.refs ?? [], ...(found.deleting && { deleting: true }) } }] : requested;
    if (found.kind === 'push' && found.deleting) return []; // deleting a branch changes no pull request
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
