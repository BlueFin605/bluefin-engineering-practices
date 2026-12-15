import { variants } from './command-normalise.js';
import { askCommands, humanOnlyCommands, protectedBranches } from './config.js';

/** A `gh api` path that triggers a workflow or event dispatch, with or without a trailing slash or query string. */
const DISPATCHES = /\/dispatches\/?(?:\?.*)?$/;
/** A `gh api` path that merges a pull request (`PUT repos/o/r/pulls/N/merge`). */
const PR_MERGE = /(?:^|\/)pulls\/\d+\/merge\/?(?:\?.*)?$/;
/** A `gh api` path that re-runs a workflow run (`POST repos/o/r/actions/runs/N/rerun` or `/rerun-failed-jobs`). */
const RUN_RERUN = /\/actions\/runs\/\d+\/(?:rerun|rerun-failed-jobs)\/?(?:\?.*)?$/;
/** A `gh api` path that merges a branch (`POST repos/o/r/merges`). */
const BRANCH_MERGE = /(?:^|\/)repos\/[^/]+\/[^/]+\/merges\/?(?:\?.*)?$/;
/** A `gh api` path to a branch ref (`git/refs/heads/<name>`), whose writes move or delete the branch. */
const REF_HEAD = /\/git\/refs\/heads\/([^?]+?)\/?(?:\?.*)?$/;
/** GraphQL mutations that merge a pull request or arm auto-merge. */
const GRAPHQL_MERGE = /mergePullRequest|enablePullRequestAutoMerge/i;
/** `gh` global flags that take the next word as their value. */
const GH_VALUE_FLAGS = new Set(['-R', '--repo', '--hostname']);
/** Does hidden text contain the prefix's words in order, separated by whitespace, quotes or other punctuation? @param {string} text @param {string[]} prefix */
const hiddenMentions = (text, prefix) => {
  const esc = (/** @type {string} */ w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const gap = '[\\s"\'`,;]+';
  return new RegExp('(?:^|[^\\w.-])' + prefix.map(esc).join(gap) + '(?![\\w.-])', 'i').test(text);
};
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
 * Does a `gh api` call write (a non-GET method, or fields that make gh default to POST)?
 * @param {string[]} rest Tokens after `gh api`.
 */
function ghApiWrites(rest) {
  const at = rest.findIndex((t) => t === '-X' || t === '--method' || /^(?:-X|--method=)./.test(t));
  if (at >= 0) {
    const t = rest[at];
    const m = t === '-X' || t === '--method' ? rest[at + 1] : t.replace(/^(?:-X|--method=)/, '');
    return typeof m === 'string' && m.toUpperCase() !== 'GET';
  }
  return rest.some((t) => /^(?:-f|-F|--field|--raw-field|--input)/.test(t));
}

/**
 * The human-only rule a parsed command breaks, if any: `gh api` to a path ending in `/dispatches` or
 * `/pulls/N/merge` (any method or flags), `gh api graphql` with a merge or auto-merge mutation, or a
 * command whose leading words equal a built-in or configured prefix.
 * @param {string[]} rawTokens Program first, then its arguments.
 * @param {string[][]} prefixes
 * @param {string[]} [protectedNames] Protected branches, for `git/refs/heads/<name>` writes.
 * @returns {string|undefined} The matched command, for the denial reason.
 */
export function humanOnlyMatch(rawTokens, prefixes, protectedNames = ['master', 'main']) {
  for (const v of variants(rawTokens, prefixes)) {
    const hit = humanOnlyOne(v, prefixes, protectedNames);
    if (hit) return hit;
  }
  return undefined;
}

/**
 * @param {string[]} rawTokens One reading of the command.
 * @param {string[][]} prefixes
 * @param {string[]} protectedNames
 * @returns {string|undefined}
 */
function humanOnlyOne(rawTokens, prefixes, protectedNames) {
  const tokens = withoutGhFlags(rawTokens);
  if (tokens[0] === 'gh' && tokens[1] === 'api') {
    const rest = tokens.slice(2);
    if (rest.some((t) => DISPATCHES.test(t))) return 'gh api .../dispatches';
    if (rest.some((t) => PR_MERGE.test(t))) return 'gh api .../pulls/N/merge';
    if (rest.some((t) => RUN_RERUN.test(t))) return 'gh api .../actions/runs/N/rerun';
    if (rest.some((t) => BRANCH_MERGE.test(t))) return 'gh api .../merges';
    const ref = rest.map((t) => REF_HEAD.exec(t)?.[1]).find((b) => b !== undefined && protectedNames.some((p) => p === b));
    if (ref !== undefined && ghApiWrites(rest)) return `gh api .../git/refs/heads/${ref}`;
    if (rest.includes('graphql') && rest.some((t) => GRAPHQL_MERGE.test(t))) return 'gh api graphql (merge mutation)';
  }
  const hit = prefixes.find((p) => p.every((word, i) => tokens[i] === word));
  return hit?.join(' ');
}

/**
 * The configured ask prefix a parsed command starts with, if any (same matching as the configured human-only prefixes).
 * @param {string[]} rawTokens
 * @param {string[][]} prefixes
 * @returns {string|undefined}
 */
export function askMatch(rawTokens, prefixes) {
  for (const v of variants(rawTokens, prefixes)) {
    const tokens = withoutGhFlags(v);
    const hit = prefixes.find((p) => p.every((word, i) => tokens[i] === word));
    if (hit) return hit.join(' ');
  }
  return undefined;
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
  // Hidden text is not parsed, so a configured ask prefix inside it cannot be told from a real command: ask.
  const asking = askCommands(ctx);
  const hiddenAsk = strings(ctx.data.hidden).map((h) => ({ h, hit: asking.find((p) => hiddenMentions(h, p)) })).find((x) => x.hit);
  for (const c of commands) {
    const tokens = Array.isArray(c?.tokens) ? c.tokens.filter((/** @type {unknown} */ t) => typeof t === 'string') : [];
    const hit = humanOnlyMatch(tokens, prefixes, protectedBranches(ctx));
    if (hit) {
      const owner = ctx.humanOwner ?? 'a human';
      return {
        decision: 'block',
        reason: `\`${hit}\` is a human-only action; ${owner} runs it. Do not run it yourself: raise a human task for ${owner} (labelled for human work, status waiting for the human) and carry on with other work.`,
        checks: [{ name: 'human-only-action', command: hit }],
      };
    }
  }
  for (const c of commands) {
    const tokens = Array.isArray(c?.tokens) ? c.tokens.filter((/** @type {unknown} */ t) => typeof t === 'string') : [];
    const hit = askMatch(tokens, asking);
    if (hit) return { decision: 'ask', reason: `${hit} needs your approval (askCommands)`, checks: [{ name: 'ask-command', command: hit }] };
  }
  if (hiddenAsk?.hit) {
    const hit = hiddenAsk.hit.join(' ');
    return { decision: 'ask', reason: `${hit} needs your approval (askCommands): it appears in \`${short(hiddenAsk.h)}\`, inside eval, Invoke-Expression or Start-Process, which the guard cannot check.`, checks: [{ name: 'ask-command', command: hit, hidden: true }] };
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
