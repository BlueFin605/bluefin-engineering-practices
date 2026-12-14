import { defaultExec } from './core-adapter.js';
import { protectedBranches } from './config.js';
import { defaultGit } from './dod.js';
import { execWithRetry } from './retry.js';

/**
 * The branch a refspec writes to on the remote, or undefined for tags and anything that is not a branch.
 * `x` and `HEAD:x` and `src:refs/heads/x` give `x`; bare `HEAD` gives `HEAD` (the caller resolves it).
 * @param {string} refspec
 * @returns {string|undefined}
 */
export function refspecBranch(refspec) {
  const spec = refspec.replace(/^\+/, '');
  const dst = spec.includes(':') ? spec.slice(spec.indexOf(':') + 1) : spec;
  if (!dst || dst.startsWith('refs/tags/') || dst === 'tag') return undefined;
  return dst.replace(/^refs\/heads\//, '');
}

/**
 * Branches a `git push` writes to: explicit refspecs when given, else the current branch.
 * @param {string[]} refs Non-flag tokens after `push`: remote, then refspecs.
 * @param {string} dir
 * @param {import('./dod.js').GitRunner} git
 * @param {boolean} [deleting] The push removes remote branches, so the branches named are the ones deleted and there is no current-branch default.
 * @returns {string[]}
 */
export function pushedBranches(refs, dir, git, deleting = false) {
  const specs = refs.slice(1);
  if (specs[0] === 'tag') return [];
  if (deleting && specs.length === 0) return [];
  const current = () => {
    try {
      const name = git(['symbolic-ref', '--short', '-q', 'HEAD'], dir).trim();
      return name ? [name] : [];
    } catch {
      return []; // detached HEAD or not a repo: nothing to guard
    }
  };
  if (specs.length === 0) return current();
  return [...new Set(specs.flatMap((s) => (refspecBranch(s) === 'HEAD' ? current() : refspecBranch(s) ?? [])))];
}

/**
 * push.requested (PreToolUse): deny a push to, or deletion of, a protected branch; and a push to a branch
 * whose pull request has merged and that has no open one.
 * Fails open when `gh` cannot answer, recording an escalation and a `systemMessage`.
 * @param {import('./handlers.js').HandlerContext} ctx
 * @returns {import('./handlers.js').HandlerResult}
 */
export function pushRequested(ctx) {
  const dir = typeof ctx.data.repoDir === 'string' ? ctx.data.repoDir : ctx.cwd;
  const exec = ctx.exec ?? defaultExec;
  try {
    const deleting = ctx.data.deleting === true;
    const branches = pushedBranches(Array.isArray(ctx.data.refs) ? ctx.data.refs : [], dir, ctx.git ?? defaultGit, deleting);
    const protectedNames = protectedBranches(ctx);
    const hit = branches.find((b) => protectedNames.includes(b));
    if (hit) {
      const verb = deleting ? 'Deleting' : 'Pushing to';
      return { decision: 'block', reason: `${verb} the protected branch ${hit} is not allowed; use a feature branch and a pull request.`, checks: [{ name: 'push-protected-branch', branch: hit }] };
    }
    if (deleting) return { decision: 'allow' };
    for (const branch of branches) {
      const prs = JSON.parse(execWithRetry(exec, 'gh', ['pr', 'list', '--head', branch, '--state', 'all', '--json', 'state,number,isCrossRepository'], dir, ctx))
        .filter((/** @type {any} */ p) => Number.isInteger(p?.number) && p.isCrossRepository !== true); // a fork PR can share the branch name
      if (prs.some((/** @type {any} */ p) => p.state === 'OPEN')) continue;
      const merged = prs.filter((/** @type {any} */ p) => p.state === 'MERGED').map((/** @type {any} */ p) => p.number);
      if (merged.length > 0) {
        const n = Math.max(...merged);
        return { decision: 'block', reason: `PR #${n} for this branch is already merged; start a new branch from the default branch.`, checks: [{ name: 'push-merged-branch', branch, pr: n }] };
      }
    }
    return { decision: 'allow' };
  } catch (err) {
    const reason = err instanceof Error ? err.message.split(/\r?\n/)[0] : String(err);
    process.stderr.write(`bep: push.requested check failed open: ${reason}\n`);
    return { decision: 'allow', escalation: `push guard unavailable: ${reason}`, systemMessage: `bep: could not check whether this branch's PR already merged (${reason}); the push was allowed.` };
  }
}
