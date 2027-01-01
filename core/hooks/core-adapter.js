import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { parseShell, shellCommands } from './git-command.js';
import { GH_TIMEOUT_MS, execWithRetry } from './retry.js';

/**
 * Synchronous command runner: returns stdout, throws on failure. Injectable for tests.
 * @typedef {(file: string, args: string[], opts: {cwd: string, timeout?: number}) => string} Exec
 */

/**
 * Node reports a missing working directory as the program missing (`spawnSync gh ENOENT`): say which it was.
 * @param {unknown} err @param {string} cwd @returns {unknown}
 */
export function explainExecError(err, cwd) {
  if (/** @type {any} */ (err)?.code !== 'ENOENT' || existsSync(cwd)) return err;
  return new Error(`the folder ${cwd} does not exist`, { cause: err });
}

/** @type {Exec} */
export const defaultExec = (file, args, { cwd, timeout = GH_TIMEOUT_MS }) => {
  // Test guard (vitest config sets BEP_TEST): a test that reaches the real runner forgot to inject `exec`.
  // The adapter swallows exec errors, so also record the hit for the vitest setup file to fail the test.
  if (process.env.BEP_TEST) {
    /** @type {any} */ (globalThis).__bepRealExec = `${file} ${args.join(' ')}`;
    throw new Error(`defaultExec reached under test (${file} ${args.join(' ')}): inject exec`);
  }
  try {
    return execFileSync(file, args, { cwd, encoding: 'utf8', windowsHide: true, timeout, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    throw explainExecError(err, cwd);
  }
};

/** `gh pr view` on a branch that simply has no pull request. */
const NO_PR = /no pull requests? found/i;

/** Tools whose `command` input is a shell line. */
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

const PR_URL = /https:\/\/[^\s/]+\/([^\s/]+\/[^\s/]+)\/pull\/(\d+)/;
/** `gh pr create` prints the URL of the new pull request on a line of its own. */
const PR_URL_LINE = new RegExp(`^${PR_URL.source}\\s*$`, 'gm');

/** `owner/repo` in a pull request URL. @param {unknown} url @returns {string|undefined} */
export const slugOfPrUrl = (url) => (typeof url === 'string' ? PR_URL.exec(url)?.[1] : undefined);

/** `git push` options that take the next word as their value (when not written `--opt=value`). */
const PUSH_VALUE_OPTIONS = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec']);

/** A redirection left in the arguments (`2>&1`, `>out`, `&>x`). */
const REDIRECTION = /^(\d*[<>]|&>|>&)/;

/** @typedef {{kind: 'push', dir: string, refs: string[], deleting?: boolean, all?: boolean, mirror?: boolean}} PushCommand */

/**
 * Every `git push` in the command, in order, with `cd` tracking. Dry runs and tags-only pushes are skipped.
 * Each carries its non-flag arguments (`refs`: remote, then refspecs; option values and redirections are skipped),
 * `deleting` when it removes a remote branch (`--delete`, `-d`, `:x`), and `all` / `mirror` for `--all` (`--branches`) / `--mirror`.
 * A repository given as `--repo=x` or `--repo x` becomes `refs[0]`, so every positional word is a refspec.
 * @param {string} command
 * @param {string} cwd
 * @param {{dialect?: import('./git-command.js').Dialect}} [opts]
 * @returns {PushCommand[]}
 */
export function findPushCommands(command, cwd, opts = {}) {
  /** @type {PushCommand[]} */
  const pushes = [];
  for (const c of shellCommands(command, cwd, opts)) {
    if (c.program !== 'git' || c.sub !== 'push') continue;
    pushes.push(...parsePush(c));
  }
  return pushes;
}

/** @param {import('./git-command.js').ShellCommand} c @returns {PushCommand[]} */
function parsePush(c) {
  /** @type {string[]} */
  const flags = [];
  /** @type {string[]} */
  const refs = [];
  /** @type {string|undefined} */
  let repo;
  let options = true;
  for (let i = 0; i < c.args.length; i += 1) {
    const t = c.args[i];
    if (REDIRECTION.test(t)) continue;
    if (options && t === '--') options = false;
    else if (options && t.startsWith('-') && t.length > 1) {
      flags.push(t);
      if (t.startsWith('--repo=')) repo = t.slice('--repo='.length);
      else if (PUSH_VALUE_OPTIONS.has(t)) {
        if (t === '--repo') repo = c.args[i + 1];
        i += 1;
      }
    } else refs.push(t);
  }
  if (repo !== undefined) refs.unshift(repo);
  const tagsOnly = flags.includes('--tags') && refs.length <= 1;
  if (flags.some((f) => f === '--dry-run' || f === '-n') || tagsOnly) return [];
  const deleting = flags.some((f) => f === '--delete' || f === '-d') || refs.slice(1).some((r) => r.startsWith(':'));
  const all = flags.some((f) => f === '--all' || f === '--branches');
  const mirror = flags.includes('--mirror');
  return [{ kind: 'push', dir: c.dir, refs, ...(deleting && { deleting }), ...(all && { all }), ...(mirror && { mirror }) }];
}

/**
 * Walk the command's segments tracking `cd <dir>`, and find a PR-affecting git/gh invocation.
 * @param {string} command
 * @param {string} cwd
 * @param {{dialect?: import('./git-command.js').Dialect}} [opts] Shell dialect: `powershell` for the PowerShell tool.
 * @returns {CreateCommand|PushCommand|undefined} `create` wins over `push`; of several the first is returned (see `findCreateCommands` and `findPushCommands` for all).
 */
export function findPrCommand(command, cwd, opts = {}) {
  return findCreateCommands(command, cwd, opts)[0] ?? findPushCommands(command, cwd, opts)[0];
}

/** @typedef {{kind: 'create', dir: string, otherRepo?: boolean}} CreateCommand `otherRepo` when it names a repo with `-R` / `--repo`. */

/**
 * Every `gh pr create` in the command, in order.
 * @param {string} command @param {string} cwd @param {{dialect?: import('./git-command.js').Dialect}} [opts]
 * @returns {CreateCommand[]}
 */
function findCreateCommands(command, cwd, opts = {}) {
  return shellCommands(command, cwd, opts)
    .filter((c) => c.program === 'gh' && c.args[0] === 'pr' && c.args[1] === 'create')
    .map((c) => ({ kind: 'create', dir: c.dir, ...(c.args.some((a) => /^(-R|--repo(=|$))/.test(a)) && { otherRepo: true }) }));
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
 * Bash and PowerShell tool calls are handled alike, each parsed in its own shell dialect.
 * - `PreToolUse` running `git push` (same exclusions) becomes `push.requested {repoDir, refs, deleting?, all?, mirror?}`; its handler may deny.
 * - `PreToolUse` becomes `action.requested {commands: [{tokens}], hidden?, computed?, parseError?}` (every parsed command, program
 *   first, including those inside substitutions; `hidden` is text that runs but could not be parsed, such as `eval` arguments;
 *   `computed` is a command whose program is a variable; `parseError` when the line could not be parsed at all),
 *   which the human-only check may deny.
 * - `PostToolUse` Bash running `gh pr create` (one event for each URL printed; `unavailable` when the URLs do not match the number created), or `git push` on a branch with an open PR,
 *   becomes `pr.changed {repoDir, pr, url}`. The PR can be in another repo than `repoDir`: `url` says which. Never throws. Transient `gh` failures are retried; a branch with no PR emits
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
  if ((hookType !== 'PostToolUse' && hookType !== 'PreToolUse') || !SHELL_TOOLS.has(payload.tool_name)) return [];
  const command = payload.tool_input?.command;
  if (typeof command !== 'string') return [];
  const dialect = payload.tool_name === 'PowerShell' ? 'powershell' : 'bash';
  const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
  /** @type {Array<{event: string, data: Record<string, any>}>} */
  const requested = [];
  if (hookType === 'PreToolUse') {
    // Every command is offered to the human-only check (config can name any program), so it is not limited to gh/git.
    // A line that cannot be parsed is still offered, so the check fails closed.
    let parsed;
    try {
      parsed = parseShell(command, cwd, { dialect });
    } catch (err) {
      return [{ event: 'action.requested', data: { commands: [], parseError: err instanceof Error ? err.message : String(err) } }];
    }
    const commands = parsed.commands
      .filter((c) => c.program)
      .map((c) => ({ tokens: [c.program, ...(c.sub === undefined ? [] : [c.sub]), ...c.args] }));
    if (commands.length > 0 || parsed.hidden.length > 0 || parsed.computed.length > 0) {
      requested.push({ event: 'action.requested', data: { commands, ...(parsed.hidden.length > 0 && { hidden: parsed.hidden }), ...(parsed.computed.length > 0 && { computed: parsed.computed }) } });
    }
  }
  if (!/\b(gh|git)\b/i.test(command)) return requested;
  const exec = opts.exec ?? defaultExec;
  try {
    if (hookType === 'PreToolUse') {
      return [...requested, ...findPushCommands(command, cwd, { dialect }).map((p) => ({ event: 'push.requested', data: { repoDir: p.dir, refs: p.refs, ...(p.deleting && { deleting: true }), ...(p.all && { all: true }), ...(p.mirror && { mirror: true }) } }))];
    }
    const found = findPrCommand(command, cwd, { dialect });
    if (!found) return requested;
    if (found.kind === 'create') {
      const stdout = stdoutOf(payload.tool_response);
      const lines = [...stdout.matchAll(PR_URL_LINE)];
      const first = PR_URL.exec(stdout);
      const urls = new Map((lines.length > 0 ? lines : first ? [first] : []).map((m) => [m[0].trim(), Number(m[2])]));
      const creates = findCreateCommands(command, cwd, { dialect });
      if (urls.size > 0) {
        const mismatch = { event: 'pr.changed', data: { repoDir: found.dir, unavailable: `the output has ${urls.size} pull request URL${urls.size > 1 ? 's' : ''} for ${creates.length} gh pr create` } };
        // Another command printed some of them, and a review comments on what it reviews.
        if (urls.size > creates.length) return [mismatch];
        const events = [...urls].map(([url, pr], i) => ({ event: 'pr.changed', data: { repoDir: (creates.length === urls.size ? creates[i] : found).dir, pr, url } }));
        return urls.size < creates.length ? [...events, mismatch] : events;
      }
      // The branch checked out here says nothing about a pull request in another repo.
      const others = creates.filter((c) => c.otherRepo).map((c) => ({ event: 'pr.changed', data: { repoDir: c.dir, unavailable: 'gh pr create named another repo and printed no URL' } }));
      const dirsHere = [...new Set(creates.filter((c) => !c.otherRepo).map((c) => c.dir))];
      return [...dirsHere.flatMap((dir) => prChanged(dir, exec, opts)), ...others];
    }
    // One pr.changed per directory: pushes from the same directory share a branch and so a pull request;
    // deleting a branch changes no pull request.
    const dirs = [...new Set(findPushCommands(command, cwd, { dialect }).filter((p) => !p.deleting).map((p) => p.dir))];
    return dirs.flatMap((dir) => prChanged(dir, exec, opts));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    process.stderr.write(`bep: pr.changed detection failed: ${reason}\n`);
    // A PreToolUse push that cannot be read must not pass unchecked: hand the guard an event it will ask on.
    return hookType === 'PreToolUse' ? [...requested, { event: 'push.requested', data: { repoDir: cwd, refs: [], parseError: reason.split(/\r?\n/)[0] } }] : [];
  }
}

/**
 * `pr.changed` for the branch checked out in `dir`: its open PR, `unavailable` when `gh` fails, nothing when it has no PR.
 * @param {string} dir
 * @param {Exec} exec
 * @param {{deadline?: number, sleep?: (ms: number) => void}} opts
 * @returns {Array<{event: string, data: Record<string, any>}>}
 */
function prChanged(dir, exec, opts) {
  let view;
  try {
    view = JSON.parse(execWithRetry(exec, 'gh', ['pr', 'view', '--json', 'number,url,state'], dir, opts));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const stderr = String(/** @type {any} */ (err)?.stderr ?? '');
    // A branch with no PR is the normal case for most pushes: nothing to review, nothing to report.
    if (NO_PR.test(`${reason} ${stderr}`)) return [];
    process.stderr.write(`bep: pr.changed detection failed: ${reason}\n`);
    return [{ event: 'pr.changed', data: { repoDir: dir, unavailable: reason.split(/\r?\n/)[0] } }];
  }
  if (view?.state !== 'OPEN' || !Number.isInteger(view.number)) return [];
  return [{ event: 'pr.changed', data: { repoDir: dir, pr: view.number, url: typeof view.url === 'string' ? view.url : undefined } }];
}
