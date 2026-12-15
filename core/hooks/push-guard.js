import { defaultExec } from './core-adapter.js';
import { protectedBranches } from './config.js';
import { defaultGit } from './dod.js';
import { execWithRetry } from './retry.js';

/** A substitution that is exactly the current branch name: the same as HEAD, so it can be resolved. */
const CURRENT_BRANCH = /^(?:\$?\(\s*|`\s*)git\s+(?:branch\s+--show-current|rev-parse\s+--abbrev-ref\s+HEAD)\s*(?:\)|`)$/;

/** Revision suffixes (`~2`, `^`, `^0`, `@{0}`), which are never part of a branch name. */
const REVISION_SUFFIX = /(?:[~^]\d*|@\{[^}]*\})+$/;

/**
 * The branch a refspec writes to on the remote, or undefined for tags and anything that is not a branch.
 * `x` and `HEAD:x` and `src:refs/heads/x` (or `heads/x`) give `x`; bare `HEAD`, `@` or a substitution that is exactly the
 * current branch (`$(git branch --show-current)`, `$(git rev-parse --abbrev-ref HEAD)`, backticks, PowerShell `(...)`) gives
 * `HEAD` (the caller resolves it).
 * A glob refspec keeps its `*` (`refs/heads/*` gives `*`).
 * @param {string} refspec
 * @returns {string|undefined}
 */
export function refspecBranch(refspec) {
  const spec = refspec.replace(/^\+/, '');
  const raw = spec.includes(':') ? spec.slice(spec.indexOf(':') + 1) : spec;
  const dst = raw.replace(REVISION_SUFFIX, ''); // `master~0`, `master^`, `master@{0}` still write to master
  if (!dst || dst.startsWith('refs/tags/') || dst === 'tag') return undefined;
  if (dst === '@' || CURRENT_BRANCH.test(dst.replace(/^(["'])(.*)\1$/, '$2'))) return 'HEAD';
  return dst.replace(/^(?:refs\/)?heads\//, '');
}

/**
 * Does a pushed branch, possibly a glob such as `*` or `refs/*`, write to the protected branch `name`?
 * @param {string} branch
 * @param {string} name
 */
export function branchMatches(branch, name) {
  if (!branch.includes('*')) return branch === name;
  const re = new RegExp(`^${branch.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
  return re.test(name) || re.test(`refs/heads/${name}`);
}

/** A destination worked out when the command runs (variable, substitution, brace expansion), so it cannot be checked. */
const COMPUTED = /[$`({]/;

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
 * The protected-branch decision for a push, or undefined when it may go on to the merged-PR check.
 * Throws when it cannot decide; the caller denies.
 * @param {import('./handlers.js').HandlerContext} ctx
 * @param {string} dir
 * @returns {{decision: 'allow'|'block', reason?: string, checks?: object[], branches: string[]}}
 */
function protectedDecision(ctx, dir) {
  const git = ctx.git ?? defaultGit;
  const deleting = ctx.data.deleting === true;
  const refs = Array.isArray(ctx.data.refs) ? ctx.data.refs.filter((/** @type {unknown} */ r) => typeof r === 'string') : [];
  const protectedNames = protectedBranches(ctx);
  /** @param {string} branch @param {string} why */
  const block = (branch, why) => ({ decision: /** @type {const} */ ('block'), reason: why, checks: [{ name: 'push-protected-branch', branch }], branches: [] });
  if (ctx.data.mirror === true) return block('--mirror', 'Pushing with --mirror can overwrite or delete the protected branches; push named feature branches instead.');
  if (ctx.data.all === true) {
    const local = git(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], dir).split(/\r?\n/).map((b) => b.trim());
    const hit = local.find((b) => protectedNames.includes(b));
    if (hit) return block(hit, `Pushing with --all would push the protected branch ${hit}; push named feature branches instead.`);
  }
  const computed = refs.slice(1).map(refspecBranch).find((b) => b !== undefined && COMPUTED.test(b));
  if (computed) return block(computed, `The push target ${computed} is worked out when the command runs, so the guard cannot check it; name the branch literally.`);
  const branches = pushedBranches(refs, dir, git, deleting);
  const hit = branches.find((b) => protectedNames.some((p) => branchMatches(b, p)));
  if (hit) {
    const verb = deleting ? 'Deleting' : 'Pushing to';
    const name = protectedNames.find((p) => branchMatches(hit, p)) ?? hit;
    return block(name, `${verb} the protected branch ${name}${hit === name ? '' : ` (via ${hit})`} is not allowed; use a feature branch and a pull request.`);
  }
  return { decision: 'allow', branches };
}

/**
 * push.requested (PreToolUse): deny a push to, or deletion of, a protected branch (including via a glob refspec,
 * `--all` when a protected branch exists locally, and any `--mirror`); and a push to a branch whose pull request
 * has merged and that has no open one.
 * The protected-branch check fails closed (an error denies); the merged-PR check asks the human when `gh` cannot
 * answer, recording an escalation. An event that could not be parsed (`data.parseError`) also asks.
 * @param {import('./handlers.js').HandlerContext} ctx
 * @returns {import('./handlers.js').HandlerResult}
 */
export function pushRequested(ctx) {
  const dir = typeof ctx.data.repoDir === 'string' ? ctx.data.repoDir : ctx.cwd;
  const exec = ctx.exec ?? defaultExec;
  if (typeof ctx.data.parseError === 'string') {
    return { decision: 'ask', reason: `bep: could not read this command to check the push (${ctx.data.parseError}); approve it only if you know it is safe.`, escalation: `push guard could not parse the command: ${ctx.data.parseError}`, checks: [{ name: 'push-protected-branch', error: ctx.data.parseError }] };
  }
  /** @type {string[]} */
  let branches;
  try {
    const decided = protectedDecision(ctx, dir);
    if (decided.decision === 'block') return { decision: 'block', reason: decided.reason, checks: decided.checks };
    branches = decided.branches;
  } catch (err) {
    // The protected-branch check needs no network: if it cannot decide, the push is refused.
    const reason = err instanceof Error ? err.message.split(/\r?\n/)[0] : String(err);
    process.stderr.write(`bep: push.requested protected-branch check failed closed: ${reason}\n`);
    return {
      decision: 'block',
      reason: `bep: could not check this push against the protected branches (${reason}); it was denied. Push a named feature branch with a plain \`git push\`.`,
      escalation: `push guard failed closed: ${reason}`,
      checks: [{ name: 'push-protected-branch', error: reason }],
    };
  }
  if (ctx.data.deleting === true) return { decision: 'allow' };
  try {
    for (const branch of branches) {
      if (branch.includes('*')) continue; // a glob names no single branch to look up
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
    process.stderr.write(`bep: push.requested merged-PR check could not run, asking: ${reason}\n`);
    return { decision: 'ask', reason: `bep: could not check whether this branch's PR already merged (${reason}); approve the push only if you know it is safe.`, escalation: `push guard unavailable: ${reason}`, checks: [{ name: 'push-merged-branch', error: reason }] };
  }
}
