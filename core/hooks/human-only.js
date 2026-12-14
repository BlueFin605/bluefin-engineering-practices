import { humanOnlyCommands } from './config.js';

/** A `gh api` path that triggers a workflow or event dispatch, with or without a trailing slash or query string. */
const DISPATCHES = /\/dispatches\/?(?:\?.*)?$/;
/** A `gh api` path that merges a pull request (`PUT repos/o/r/pulls/N/merge`). */
const PR_MERGE = /(?:^|\/)pulls\/\d+\/merge\/?(?:\?.*)?$/;
/** GraphQL mutations that merge a pull request or arm auto-merge. */
const GRAPHQL_MERGE = /mergePullRequest|enablePullRequestAutoMerge/i;
/** `gh` global flags that take the next word as their value. */
const GH_VALUE_FLAGS = new Set(['-R', '--repo', '--hostname']);
/** Command text cut to fit a denial reason. */
const short = (/** @type {string} */ t) => (t.length > 80 ? `${t.slice(0, 77)}...` : t);
/** Hidden text that mentions gh, or git with push, is refused: it would run unchecked. */
const mentionsGuarded = (/** @type {string} */ t) => /\bgh\b/i.test(t) || (/\bgit\b/i.test(t) && /\bpush\b/i.test(t));

/**
 * Drop `gh`'s leading global flags (`-R owner/repo`, `--repo=owner/repo`, `--hostname h`) so `gh -R x pr merge` still reads `gh pr merge`.
 * @param {string[]} tokens
 * @returns {string[]}
 */
function withoutGhFlags(tokens) {
  if (tokens[0] !== 'gh') return tokens;
  let at = 1;
  while (at < tokens.length && tokens[at].startsWith('-')) at += GH_VALUE_FLAGS.has(tokens[at]) ? 2 : 1;
  return ['gh', ...tokens.slice(at)];
}

/**
 * The human-only rule a parsed command breaks, if any: `gh api` to a path ending in `/dispatches` or
 * `/pulls/N/merge` (any method or flags), `gh api graphql` with a merge or auto-merge mutation, or a
 * command whose leading words equal a built-in or configured prefix.
 * @param {string[]} rawTokens Program first, then its arguments.
 * @param {string[][]} prefixes
 * @returns {string|undefined} The matched command, for the denial reason.
 */
export function humanOnlyMatch(rawTokens, prefixes) {
  const tokens = withoutGhFlags(rawTokens);
  if (tokens[0] === 'gh' && tokens[1] === 'api') {
    const rest = tokens.slice(2);
    if (rest.some((t) => DISPATCHES.test(t))) return 'gh api .../dispatches';
    if (rest.some((t) => PR_MERGE.test(t))) return 'gh api .../pulls/N/merge';
    if (rest.includes('graphql') && rest.some((t) => GRAPHQL_MERGE.test(t))) return 'gh api graphql (merge mutation)';
  }
  const hit = prefixes.find((p) => p.every((word, i) => tokens[i] === word));
  return hit?.join(' ');
}

/**
 * @param {import('./handlers.js').HandlerContext} ctx
 * @returns {import('./handlers.js').HandlerResult}
 */
function check(ctx) {
  if (typeof ctx.data.parseError === 'string') throw new Error(`cannot parse the command: ${ctx.data.parseError}`);
  const strings = (/** @type {unknown} */ v) => (Array.isArray(v) ? v : []).filter((/** @type {unknown} */ t) => typeof t === 'string');
  const computed = strings(ctx.data.computed)[0];
  if (computed !== undefined) {
    return {
      decision: 'block',
      reason: `This command runs \`${short(computed)}\`, whose program is a variable or substitution worked out when it runs, which the guard cannot check; run it unwrapped so the guard can check it.`,
      checks: [{ name: 'human-only-action', computed: true }],
    };
  }
  const unchecked = strings(ctx.data.hidden).find(mentionsGuarded);
  if (unchecked !== undefined) {
    return {
      decision: 'block',
      reason: `This command runs \`${short(unchecked)}\` inside eval, Invoke-Expression or Start-Process, which the guard cannot check; run it unwrapped so the guard can check it.`,
      checks: [{ name: 'human-only-action', hidden: true }],
    };
  }
  const commands = Array.isArray(ctx.data.commands) ? ctx.data.commands : [];
  const prefixes = humanOnlyCommands(ctx);
  for (const c of commands) {
    const tokens = Array.isArray(c?.tokens) ? c.tokens.filter((/** @type {unknown} */ t) => typeof t === 'string') : [];
    const hit = humanOnlyMatch(tokens, prefixes);
    if (hit) {
      const owner = ctx.humanOwner ?? 'a human';
      return {
        decision: 'block',
        reason: `\`${hit}\` is a human-only action; ${owner} runs it. Do not run it yourself: raise a human task for ${owner} (labelled for human work, status waiting for the human) and carry on with other work.`,
        checks: [{ name: 'human-only-action', command: hit }],
      };
    }
  }
  return { decision: 'allow' };
}

/**
 * action.requested (PreToolUse): deny a command only the human may run (merging a PR, starting or re-running
 * a workflow or deploy). The commands arrive parsed, with wrappers such as `env`, `sudo` and `bash -c`
 * unwrapped and the commands inside substitutions included, so quoted text such as `echo "gh pr merge"` is an
 * argument and never matches. A command whose program is a variable (`$g push`, `& $g`) is always denied;
 * text that runs but could not be parsed (`eval`, `Invoke-Expression`) is denied when it mentions `gh`, or
 * `git` with `push`. Needing no network, the check fails closed: if it throws, the command is denied.
 * @param {import('./handlers.js').HandlerContext} ctx
 * @returns {import('./handlers.js').HandlerResult}
 */
export function actionRequested(ctx) {
  try {
    return check(ctx);
  } catch (err) {
    const reason = err instanceof Error ? err.message.split(/\r?\n/)[0] : String(err);
    process.stderr.write(`bep: action.requested check failed closed: ${reason}\n`);
    return {
      decision: 'block',
      reason: `bep: could not check this command against the human-only actions (${reason}); it was denied. Run it in a simpler form.`,
      escalation: `human-only check failed closed: ${reason}`,
      checks: [{ name: 'human-only-action', error: reason }],
    };
  }
}
