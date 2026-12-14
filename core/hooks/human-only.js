import { humanOnlyCommands } from './config.js';

/** A `gh api` path that triggers a workflow or event dispatch, with or without a query string. */
const DISPATCHES = /\/dispatches(?:\?.*)?$/;

/**
 * Drop `gh`'s leading global flags (`-R owner/repo`, `--repo owner/repo`) so `gh -R x pr merge` still reads `gh pr merge`.
 * @param {string[]} tokens
 * @returns {string[]}
 */
function withoutGhFlags(tokens) {
  if (tokens[0] !== 'gh') return tokens;
  let at = 1;
  while (at < tokens.length && tokens[at].startsWith('-')) at += tokens[at] === '-R' || tokens[at] === '--repo' ? 2 : 1;
  return ['gh', ...tokens.slice(at)];
}

/**
 * The human-only rule a parsed command breaks, if any: `gh api` to a path ending in `/dispatches`
 * (any method or flags), or a command whose leading words equal a built-in or configured prefix.
 * @param {string[]} rawTokens Program first, then its arguments.
 * @param {string[][]} prefixes
 * @returns {string|undefined} The matched command, for the denial reason.
 */
export function humanOnlyMatch(rawTokens, prefixes) {
  const tokens = withoutGhFlags(rawTokens);
  if (tokens[0] === 'gh' && tokens[1] === 'api' && tokens.slice(2).some((t) => DISPATCHES.test(t))) return 'gh api .../dispatches';
  const hit = prefixes.find((p) => p.every((word, i) => tokens[i] === word));
  return hit?.join(' ');
}

/**
 * action.requested (PreToolUse): deny a command only the human may run (merging a PR, starting a workflow
 * or deploy). The commands are already parsed, so quoted text such as `echo "gh pr merge"` never matches.
 * @param {import('./handlers.js').HandlerContext} ctx
 * @returns {import('./handlers.js').HandlerResult}
 */
export function actionRequested(ctx) {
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
