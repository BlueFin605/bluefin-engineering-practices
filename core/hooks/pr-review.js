import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runChecks } from '../gates/index.js';
import { renderContext, selectPieces } from '../loader/index.js';
import { reviewWithConfirmation, DEFAULT_TIMEOUT_MS } from '../reviewer.js';
import { readJson, stateDirOf, writeJsonAtomic } from '../state.js';
import { prSizeSettings } from './config.js';
import { defaultExec, slugOfPrUrl } from './core-adapter.js';
import { logFindings, repoFromSlug, repoOf } from '../log.js';
import { defaultGit, runDod } from './dod.js';
import { DEFAULT_CHECK_TIMEOUT_MS, MIN_REVIEW_MS, remaining } from './limits.js';
import { execWithRetry } from './retry.js';
import { auditAdvisory } from './session-audit.js';

// pr.changed: re-run the Definition-of-Done checks for the PR's files, run the pr.changed pieces
// that carry a check, then have the reviewer read the PR diff against the code-review checklist
// plus the text-only pieces. One comment is posted per review run; a must-fix blocks.

const CHECKLIST_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'practices', 'definition-of-done', 'code-review-checklist.md');

/** Default cap on the diff text sent to the reviewer, in characters. */
export const DEFAULT_PR_DIFF_LIMIT = 200_000;
/** Identical consecutive blocks (same PR, same diff) after which the next one is allowed with an escalation. */
const MAX_PR_BLOCKS = 3;
const SEVERITIES = ['must-fix', 'should-fix', 'note'];
/** The PR comment is posted once and not retried, so it gets more room than the 10 s read default. */
const COMMENT_TIMEOUT_MS = 60_000;
/** `gh repo view` is one small read; it is not retried (failure just means visibility unknown). */
const REPO_TIMEOUT_MS = 10_000;

/**
 * Environment the pr-size check reads: the PR number and the configured settings.
 * @param {import('./handlers.js').HandlerContext} ctx @param {number|string} pr
 * @returns {Record<string, string>}
 */
function prSizeEnv(ctx, pr) {
  const s = prSizeSettings(ctx);
  return { BEP_PR: String(pr), BEP_PR_SIZE_LIMIT: String(s.limit), BEP_PR_SIZE_EXCLUDE: JSON.stringify(s.exclude), BEP_PR_SIZE_LABEL: s.exceptionLabel };
}

/**
 * @typedef {import('./handlers.js').HandlerContext} HandlerContext
 * @typedef {import('./handlers.js').HandlerResult} HandlerResult
 * @typedef {{hash?: string, diffHash?: string, pass?: boolean, findings?: import('../reviewer.js').Finding[], signature?: string, blocks?: number, commentedChecks?: string}} PrState
 */

/** @param {HandlerContext} ctx */
const stateFile = (ctx) => join(stateDirOf(ctx), 'pr-reviews.json');

/** @param {HandlerContext} ctx @returns {Record<string, PrState>} */
function loadState(ctx) {
  const raw = readJson(stateFile(ctx), {});
  return raw?.reviews && typeof raw.reviews === 'object' && !Array.isArray(raw.reviews) ? raw.reviews : {};
}

/** @param {HandlerContext} ctx @param {Record<string, PrState>} reviews */
function saveState(ctx, reviews) {
  writeJsonAtomic(stateFile(ctx), { reviews });
}

/**
 * Markdown findings grouped by severity.
 * @param {number} pr @param {import('../reviewer.js').Finding[]} findings @param {boolean} pass @param {string} [note]
 * @returns {string}
 */
export function formatPrFindings(pr, findings, pass, note) {
  const lines = [`Code review of PR #${pr}: ${pass ? 'PASS' : 'FAIL'}`];
  for (const severity of SEVERITIES) {
    const group = findings.filter((f) => f.severity === severity);
    if (group.length === 0) continue;
    lines.push('', `${severity}:`, ...group.map((f) => `- [${f.item}] ${f.message}`));
  }
  if (findings.length === 0) lines.push('', 'No findings.');
  if (note) lines.push('', note);
  return lines.join('\n');
}

/**
 * The PR repo's name and visibility from `gh repo view`. Fails open: any problem is `unknown`
 * (which the reviewer treats as public). Single attempt, short timeout.
 * @param {(args: string[], timeout?: number) => string} gh
 * @param {{name?: string}} seen Receives the bare repo name.
 * @param {string} [slug] `owner/repo`; the repo of the folder when it is not known.
 * @returns {import('../reviewer.js').RepoInfo}
 */
function repoInfo(gh, seen, slug) {
  try {
    const j = JSON.parse(gh(['repo', 'view', ...(slug ? [slug] : []), '--json', 'nameWithOwner,visibility'], REPO_TIMEOUT_MS));
    if (typeof j?.nameWithOwner === 'string') seen.name = repoFromSlug(j.nameWithOwner) ?? seen.name;
    const visibility = typeof j?.visibility === 'string' ? j.visibility.toUpperCase() : '';
    if (!['PUBLIC', 'PRIVATE', 'INTERNAL'].includes(visibility)) return { name: typeof j?.nameWithOwner === 'string' ? j.nameWithOwner : 'unknown', visibility: 'unknown' };
    return { name: typeof j.nameWithOwner === 'string' ? j.nameWithOwner : 'unknown', visibility: /** @type {'PUBLIC'|'PRIVATE'|'INTERNAL'} */ (visibility) };
  } catch {
    return { name: 'unknown', visibility: 'unknown' };
  }
}

/**
 * True unless the remotes of the checkout at `dir` show that it is of another repo. No remotes means no reason to doubt it.
 * @param {HandlerContext} ctx @param {string} dir @param {string|undefined} slug `owner/repo` of the PR
 * @param {(why: string) => void} onError Told when git could not list the remotes.
 * @returns {boolean}
 */
function isCheckoutOf(ctx, dir, slug, onError) {
  if (!slug) return true;
  try {
    const remotes = [...(ctx.git ?? defaultGit)(['remote', '-v'], dir).matchAll(/[/:]([^/:\s]+\/[^/\s]+?)(?:\.git)?\/?\s+\((?:fetch|push)\)/g)].map((m) => m[1].toLowerCase());
    return remotes.length === 0 || remotes.includes(slug.toLowerCase());
  } catch (err) {
    onError(msg(err));
    return true;
  }
}

/** @param {unknown} err */
const msg = (err) => (err instanceof Error ? err.message : String(err));

/**
 * An allow that is not silent: the human sees `systemMessage`, the agent gets `additionalContext`
 * saying the review did not run and how to get it to. The push already happened, so it never blocks.
 * @param {string} label @param {string} why
 * @returns {{escalation: string, systemMessage: string, additionalContext: string}}
 */
function skipped(label, why) {
  const text = `${label[0].toUpperCase()}${label.slice(1)} review SKIPPED (${why}). The review did not run: push again or re-run the review before treating this PR as reviewed.`;
  return { escalation: `${label} review skipped: ${why}`, systemMessage: text, additionalContext: text };
}

/**
 * pr.changed handler: {@link reviewPr} plus the repo the PR belongs to (its `nameWithOwner` repo name from
 * `gh`, else the one in its URL, else the real repo containing `repoDir`).
 * @param {HandlerContext} ctx
 * @returns {Promise<HandlerResult>}
 */
export async function prChanged(ctx) {
  /** @type {{name?: string}} */
  const seen = {};
  const result = await reviewPr(ctx, seen);
  const name = seen.name ?? repoFromSlug(slugOfPrUrl(ctx.data.url) ?? '') ?? (typeof ctx.data.repoDir === 'string' ? repoOf(ctx.data.repoDir) : null);
  return name ? { ...result, repos: [name] } : result;
}

/**
 * Fails open (allow plus escalation) on `gh`/git problems it cannot work
 * around, and fails closed (block) when the reviewer is unavailable.
 * @param {HandlerContext} ctx
 * @param {{name?: string}} seen Set to the PR's repo name once `gh` has reported it.
 * @returns {Promise<HandlerResult>}
 */
async function reviewPr(ctx, seen) {
  const { repoDir, pr, url } = ctx.data;
  if (typeof ctx.data.unavailable === 'string') {
    return { decision: 'allow', ...skipped('pull request', `cannot look up the pull request: ${ctx.data.unavailable}`) };
  }
  if (typeof repoDir !== 'string' || !Number.isInteger(pr)) {
    return { decision: 'allow', escalation: 'pr.changed needs data.repoDir and data.pr' };
  }
  const exec = ctx.exec ?? defaultExec;
  const gh = (/** @type {string[]} */ args, /** @type {number} */ timeout = undefined) => exec('gh', args, timeout ? { cwd: repoDir, timeout } : { cwd: repoDir });
  // Reads retry transient network failures inside the hook deadline; the comment post is not retried (it could duplicate).
  const ghRead = (/** @type {string[]} */ args) => execWithRetry(exec, 'gh', args, repoDir, { deadline: ctx.deadline, sleep: ctx.sleep });
  const key = typeof url === 'string' && url ? url : `${repoDir}#${pr}`;
  const label = `PR #${pr}`;
  // A number means nothing outside its own repo, and the command may have run in another: `gh` takes the URL instead.
  const slug = slugOfPrUrl(url);
  const target = slug ? String(url) : String(pr);
  const askOwner = ctx.escalateTo ?? 'ask the human owner';

  /** @type {string[]} */
  let files;
  try {
    files = ghRead(['pr', 'diff', target, '--name-only']).split(/\r?\n/).map((f) => f.trim()).filter(Boolean);
  } catch (err) {
    return { decision: 'allow', ...skipped(label, `cannot list changed files: ${msg(err)}`) };
  }
  if (files.length === 0) return { decision: 'allow' };

  /** @type {unknown[]} */
  const checks = [];
  /** @type {string[]} */
  const escalations = [];
  /** @type {string[]} */
  const messages = [];
  const finish = (/** @type {HandlerResult} */ r) => ({
    ...r,
    checks,
    ...(escalations.length > 0 && { escalation: escalations.join('; ') }),
    ...(messages.length > 0 && { systemMessage: messages.join('\n') }),
  });

  // The diff identifies the PR head for the review cache and the loop guard.
  /** @type {string|undefined} */
  let fullDiff;
  /** @type {string|undefined} */
  let diffError;
  try {
    fullDiff = ghRead(['pr', 'diff', target]);
  } catch (err) {
    diffError = msg(err);
  }
  // The PR description is part of what the reviewer reads (checklist item 9). Fails open: unreadable means not reviewed.
  /** @type {string|undefined} */
  let prBody;
  try {
    const j = JSON.parse(ghRead(['pr', 'view', target, '--json', 'body']));
    if (typeof j?.body === 'string') prBody = j.body;
  } catch {
    prBody = undefined;
  }
  const reviews = loadState(ctx);
  const prior = reviews[key] ?? {};
  // A description edit changes the hash, so it is re-reviewed. A description that could not be read is not
  // an empty one: for the same diff as the stored review, keep the stored hash (and so its result) instead.
  const diffHash = createHash('sha256').update(fullDiff ?? files.join('\n')).digest('hex');
  const hash = prBody === undefined && prior.hash !== undefined && prior.diffHash === diffHash
    ? prior.hash
    : createHash('sha256').update(fullDiff ?? files.join('\n')).update(prBody === undefined ? '' : `\0${prBody}`).digest('hex');

  /**
   * Block, or allow with an escalation once the same block (same PR, same content) has been
   * given MAX_PR_BLOCKS times in a row. pr.changed has no stop_hook_active, so identical blocks
   * are counted here per PR and diff hash.
   * @param {string} reason @param {string} signature @param {PrState} next @param {object} [extra]
   * @returns {HandlerResult}
   */
  const block = (reason, signature, next, extra = {}) => {
    const before = prior.signature === signature ? (prior.blocks ?? 0) : 0;
    if (before >= MAX_PR_BLOCKS) {
      reviews[key] = { ...next, signature: undefined, blocks: 0 };
      saveState(ctx, reviews);
      const why = `${label} still blocked after ${MAX_PR_BLOCKS} identical attempts — stop and ${askOwner}`;
      escalations.push(why);
      messages.push(why);
      return finish({ decision: 'allow', ...extra });
    }
    reviews[key] = { ...next, signature, blocks: before + 1 };
    saveState(ctx, reviews);
    return finish({ decision: 'block', reason, ...extra });
  };

  // The checks run on files on disk, so only in a checkout of the PR's own repo.
  const isCheckout = isCheckoutOf(ctx, repoDir, slug, (why) => escalations.push(`${label} checks ran without confirming that this folder is a checkout of ${slug}: ${why}`));
  const notChecked = isCheckout ? undefined : `${label} checks were not run: this folder is not a checkout of ${slug}. Push from one to run them.`;
  if (notChecked) {
    escalations.push(notChecked);
    messages.push(notChecked);
  }

  // 1. The task.closing checks, cached by the content of the PR's files (own loop guard).
  /** @type {HandlerResult} */
  const dod = isCheckout ? await runDod(ctx, { stateFile: 'dod-pr.json', repo: { dir: repoDir, files } }) : { decision: 'allow' };
  checks.push(...(dod.checks ?? []));
  if (dod.escalation) escalations.push(dod.escalation);
  if (dod.systemMessage) messages.push(dod.systemMessage);
  // Failed deterministic checks no longer return early: the reviewer still runs and both land in one comment.
  /** @type {string[]} */
  const failedReasons = [];
  /** @type {string[]} */
  const failedIds = [];
  if (dod.decision === 'block') {
    failedReasons.push(`${label}: ${dod.reason}`);
    failedIds.push('dod');
  }

  // 2. pr.changed pieces: those with a check run now; the rest become checklist items.
  const pieces = selectPieces(ctx.getPieces(), { event: 'pr.changed', changedFiles: files });
  const checked = isCheckout ? pieces.filter((p) => p.check) : [];
  if (checked.length > 0) {
    try {
      const root = resolve((ctx.git ?? defaultGit)(['rev-parse', '--show-toplevel'], repoDir).trim());
      const gate = await runChecks(checked, files, { root, timeoutMs: ctx.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS, deadline: ctx.deadline, env: prSizeEnv(ctx, pr) });
      for (const r of gate.results) checks.push({ name: r.pieceId, command: r.command, exitCode: r.exitCode, durationMs: r.durationMs, timedOut: r.timedOut });
      if (gate.skipped.length > 0) {
        const why = `${label} checks not run before the hook deadline: ${gate.skipped.map((s) => s.pieceId).join(', ')}`;
        escalations.push(why);
        messages.push(why);
      }
      if (gate.decision === 'block') {
        failedReasons.push(`${label}: pull request checks failed:\n\n${gate.reason}\n\nFix these and push again.`);
        failedIds.push(...gate.results.filter((r) => r.exitCode !== 0).map((r) => r.pieceId).sort());
      }
    } catch (err) {
      escalations.push(`${label} checks skipped: ${msg(err)}`);
    }
  }

  // 3. The reviewer, on the diff, whether or not the checks above passed.
  const checksReason = failedReasons.join('\n\n');
  const checkSig = failedIds.join(',');
  const checksFailed = failedReasons.length > 0;
  /** Deterministic check results, then reviewer findings, as one comment. @param {string} reviewText */
  const comment = (reviewText) => (checksFailed
    ? `## Deterministic checks\n\n${checksReason}\n\n## Reviewer findings\n\n${reviewText}`
    : reviewText);
  /** Loop-guard signature: identical only when the diff and the failing checks are identical. @param {string} base */
  const sig = (base) => (checksFailed ? `${base}:checks:${checkSig}` : base);
  // The last session-start repo audit rides along as advisory text; it never changes the verdict.
  let advisory = '';
  try {
    const top = resolve((ctx.git ?? defaultGit)(['rev-parse', '--show-toplevel'], repoDir).trim());
    const text = isCheckout ? auditAdvisory(ctx, top) : '';
    if (text) advisory = `\n\n${text}`;
  } catch {
    // No repo root, no advisory.
  }
  /** Post the one comment; a failure is an escalation, never a block. @param {string} text */
  const post = (text) => {
    const dir = mkdtempSync(join(tmpdir(), 'bep-pr-'));
    try {
      const file = join(dir, 'comment.md');
      writeFileSync(file, text + advisory + '\n');
      gh(['pr', 'comment', target, '--body-file', file], COMMENT_TIMEOUT_MS);
      return true;
    } catch (err) {
      escalations.push(`could not post the ${label} review comment: ${msg(err)}`);
      return false;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  if (fullDiff === undefined) {
    if (checksFailed) return block(checksReason, sig(`nodiff:${hash}`), prior);
    const skip = skipped(label, `cannot read the diff: ${diffError}`);
    escalations.push(skip.escalation);
    messages.push(skip.systemMessage);
    return finish({ decision: 'allow', additionalContext: skip.additionalContext });
  }
  const limit = ctx.prDiffLimit ?? DEFAULT_PR_DIFF_LIMIT;
  const truncated = fullDiff.length > limit;
  const diff = truncated ? fullDiff.slice(0, limit) : fullDiff;
  const note = [truncated && `Diff truncated: reviewed the first ${limit} of ${fullDiff.length} characters.`, notChecked].filter(Boolean).join('\n') || undefined;

  // A cached reviewer result is reused when only the check results change; a changed set of
  // failing checks gets one fresh comment (the earlier comment shows the old check results).
  const repost = (/** @type {string} */ text) => {
    if (checksFailed && prior.commentedChecks !== checkSig && post(comment(text))) return { ...prior, commentedChecks: checkSig };
    return prior;
  };
  if (prior.hash === hash && prior.pass) {
    checks.push({ name: 'pr-review', skipped: 'unchanged since last passing review' });
    if (!checksFailed) return finish({ decision: 'allow' });
    const text = formatPrFindings(pr, prior.findings ?? [], true, note);
    return block(`${checksReason}\n\n${text}`, sig(hash), repost(text));
  }
  if (prior.hash === hash && prior.pass === false && Array.isArray(prior.findings)) {
    checks.push({ name: 'pr-review', ok: false, skipped: 'unchanged since last failing review' });
    const text = formatPrFindings(pr, prior.findings, false, note);
    const mustFix = prior.findings.filter((f) => f.severity === 'must-fix');
    const lead = checksFailed ? `${checksReason}\n\n` : '';
    return block(`${lead}${label} review (unchanged since the last review) found must-fix problems:\n${mustFix.map((f) => `- [${f.item}] ${f.message}`).join('\n')}\n\nFix them and push again.\n\n${text}`, sig(hash), repost(text));
  }

  const left = remaining(ctx);
  if (left < MIN_REVIEW_MS) {
    const why = `${label} review deferred: the hook deadline was reached; push again to review it`;
    escalations.push(why);
    messages.push(why);
    if (checksFailed) return block(checksReason, sig(`deferred:${hash}`), prior);
    return finish({ decision: 'allow' });
  }

  let checklist = readFileSync(CHECKLIST_FILE, 'utf8');
  const textual = pieces.filter((p) => !p.check && p.body);
  if (textual.length > 0) checklist += `\n\n# Additional checklist items\n\n${renderContext(textual)}`;
  const result = await reviewWithConfirmation(
    { kind: 'pull-request', repo: repoInfo(gh, seen, slug), checklist, artifacts: [
      ...(prBody === undefined ? [] : [{ name: `${label} description`, text: prBody.trim() || '(empty)' }]),
      { name: `${label} diff${truncated ? ' (truncated)' : ''}`, text: diff },
    ] },
    {
      ...(ctx.review && { review: ctx.review }),
      timeoutMs: Math.min(ctx.reviewTimeoutMs ?? DEFAULT_TIMEOUT_MS, left - 5000),
      // The confirmation run only happens when the hook deadline still has room for it.
      rerunOpts: () => {
        const more = remaining(ctx);
        return more < MIN_REVIEW_MS ? null : { timeoutMs: Math.min(ctx.reviewTimeoutMs ?? DEFAULT_TIMEOUT_MS, more - 5000) };
      },
    },
  );
  if (!result.ok) {
    checks.push({ name: 'pr-review', ok: false, error: result.reason });
    const lead = checksFailed ? `${checksReason}\n\n` : '';
    return block(`${lead}reviewer unavailable: ${result.reason}\n\nPush again to retry the ${label} review.`, sig(`unavailable:${hash}`), prior);
  }

  const mustFix = result.findings.filter((f) => f.severity === 'must-fix');
  const pass = mustFix.length === 0;
  checks.push({ name: 'pr-review', ok: pass, findings: result.findings.length, mustFix: mustFix.length, mustFixFindings: logFindings(mustFix), ...(result.confirmation && { confirmation: result.confirmation }) });
  const text = formatPrFindings(pr, result.findings, pass, [note, result.confirmation?.note].filter(Boolean).join('\n') || undefined);
  /** @type {{tokens?: number, costUsd?: number}} */
  const spend = {};
  if (result.tokens) spend.tokens = result.tokens;
  if (result.costUsd) spend.costUsd = result.costUsd;

  // One comment per review run: check results first, then reviewer findings.
  const posted = post(comment(text));

  const next = { hash, diffHash, pass, findings: result.findings, ...(checksFailed && posted && { commentedChecks: checkSig }) };
  if (!pass || checksFailed) {
    const lead = checksFailed ? `${checksReason}\n\n` : '';
    const body = pass ? text : `${label} review found must-fix problems:\n${mustFix.map((f) => `- [${f.item}] ${f.message}`).join('\n')}\n\nFix them and push again.\n\n${text}`;
    return block(`${lead}${body}`, sig(hash), next, spend);
  }
  reviews[key] = { ...next, signature: undefined, blocks: 0 };
  saveState(ctx, reviews);
  return finish({ decision: 'allow', additionalContext: text, ...spend });
}
