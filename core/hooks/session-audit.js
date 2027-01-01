import { resolve } from 'node:path';
import { runChecks } from '../gates/index.js';
import { selectPieces } from '../loader/index.js';
import { projectRoot, readJson, stateDirOf, writeJsonAtomic } from '../state.js';
import { defaultGit, scanRepos } from './dod.js';
import { DEFAULT_CHECK_TIMEOUT_MS } from './limits.js';

// session.started: run the `session.started` pieces that carry a check against the repos the session
// is likely to touch (the project repo plus its initialised submodules, when their origin is on GitHub),
// at most once per repo per 24 hours (a repo-wide piece runs once, at the repo root). Results are
// cached in `repo-audit.json` (state dir). It never blocks: a failure is handed to the model as additionalContext to relay to the human, and the last
// result is shown as advisory text on `pr.changed`.
// A piece with `every: session` is about local state, which changes many times a day: it runs at each new session
// (not after a compaction), once, in the project repo. Its result names local paths, so it is never cached or
// shown on a pull request.

/** How long an audit result stays valid before the check runs again. */
export const AUDIT_TTL_MS = 24 * 60 * 60 * 1000;
const FILE_NAME = 'repo-audit.json';
const TAIL_LINES = 20;

/**
 * @typedef {import('./handlers.js').HandlerContext} HandlerContext
 * @typedef {import('./handlers.js').HandlerResult} HandlerResult
 * @typedef {{pieceId: string, output: string}} AuditFailure
 * @typedef {{at: number, ok: boolean, failures: AuditFailure[]}} RepoAudit
 */

const slash = (/** @type {string} */ p) => p.replace(/\\/g, '/');

/** @param {{stateDir?: string, projectDir?: string, cwd: string}} ctx */
const auditFile = (ctx) => `${slash(stateDirOf(ctx))}/${FILE_NAME}`;

/** @param {{stateDir?: string, projectDir?: string, cwd: string}} ctx @returns {Record<string, RepoAudit>} */
function loadAudits(ctx) {
  const raw = readJson(auditFile(ctx), {});
  return raw?.repos && typeof raw.repos === 'object' && !Array.isArray(raw.repos) ? raw.repos : {};
}

/** @param {string} text @param {number} n */
function tail(text, n) {
  return text.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n').slice(-n).join('\n');
}

/** @param {number} at */
const day = (at) => new Date(at).toISOString().slice(0, 10);

/**
 * @param {string} root @param {RepoAudit} audit
 * @returns {string}
 */
function describeFailures(root, audit) {
  return audit.failures.map((f) => `- ${root}: ${f.pieceId} (audited ${day(audit.at)})\n${f.output.split('\n').map((l) => `    ${l}`).join('\n')}`).join('\n');
}

/**
 * Whether the repo at `root` has a GitHub origin. A repo with no origin, or an unreadable one, does not.
 * @param {import('./dod.js').GitRunner} git @param {string} root
 */
function hasGithubOrigin(git, root) {
  try {
    return /github\.com/i.test(git(['remote', 'get-url', 'origin'], root));
  } catch {
    return false;
  }
}

/**
 * Run the `every: session` pieces once in the project repo.
 * @param {HandlerContext} ctx @param {import('../loader/index.js').Piece[]} pieces
 * @returns {Promise<HandlerResult>}
 */
async function checkLocalFolders(ctx, pieces) {
  if (pieces.length === 0 || ctx.data?.source === 'compact') return { decision: 'allow' };
  try {
    const gate = await runChecks(pieces, ['.'], { root: projectRoot(ctx), timeoutMs: ctx.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS, deadline: ctx.deadline });
    /** @type {HandlerResult} */
    const result = { decision: 'allow', checks: gate.results.map((r) => ({ name: r.pieceId, command: r.command, exitCode: r.exitCode, durationMs: r.durationMs, timedOut: r.timedOut })) };
    const failed = gate.results.filter((r) => r.exitCode !== 0 && !r.timedOut);
    const unfinished = [...gate.skipped, ...gate.results.filter((r) => r.timedOut)].map((r) => r.pieceId);
    if (unfinished.length > 0) result.escalation = `local folder check did not finish: ${unfinished.join(', ')}`;
    if (failed.length > 0) {
      result.additionalContext = `Local folders (advisory, nothing is blocked): a check of this machine has something to report. In your first reply, tell the human (${ctx.escalateTo ?? 'the human owner'}) in one or two lines, then carry on with their request. Do not clean up what this session did not make unless they ask.\n\n${failed.map((r) => `${r.pieceId}: ${tail(r.output, TAIL_LINES) || `exited with code ${r.exitCode}`}`).join('\n')}`;
    }
    return result;
  } catch (err) {
    return { decision: 'allow', escalation: `local folder check failed to run: ${err instanceof Error ? err.message : err}` };
  }
}

/**
 * session.started handler: the daily repository audit, then the local folder checks. They share one deadline, so the
 * audit goes first: the checks that run every session must not be able to starve it every time.
 * @param {HandlerContext} ctx
 * @returns {Promise<HandlerResult>}
 */
export async function sessionStarted(ctx) {
  const pieces = selectPieces(ctx.getPieces(), { event: 'session.started' }).filter((p) => p.check);
  const audit = await auditRepos(ctx, pieces.filter((p) => p.every !== 'session'));
  const folders = await checkLocalFolders(ctx, pieces.filter((p) => p.every === 'session'));
  const checks = [...(folders.checks ?? []), ...(audit.checks ?? [])];
  const escalation = [folders.escalation, audit.escalation].filter(Boolean).join('; ');
  const additionalContext = [audit.additionalContext, folders.additionalContext].filter(Boolean).join('\n\n');
  return { decision: 'allow', ...(checks.length > 0 && { checks }), ...(escalation && { escalation }), ...(additionalContext && { additionalContext }) };
}

/**
 * The daily repository audit. Fails open: any fault is an escalation, never a block.
 * @param {HandlerContext} ctx @param {import('../loader/index.js').Piece[]} pieces
 * @returns {Promise<HandlerResult>}
 */
async function auditRepos(ctx, pieces) {
  if (pieces.length === 0) return { decision: 'allow' };
  const git = ctx.git ?? defaultGit;
  const scans = ctx.scans ?? scanRepos(git, projectRoot(ctx));
  if (!scans) return { decision: 'allow' };
  const roots = [...new Set(scans.map((s) => slash(resolve(s.root))))].filter((r) => hasGithubOrigin(git, r));
  if (roots.length === 0) return { decision: 'allow' };

  const audits = loadAudits(ctx);
  const now = Date.now();
  /** @type {unknown[]} */
  const checks = [];
  /** @type {string[]} */
  const problems = [];
  /** @type {string[]} */
  const escalations = [];
  let dirty = false;
  for (const root of roots) {
    const prior = audits[root];
    if (prior && now - prior.at < AUDIT_TTL_MS) {
      checks.push({ name: `audit ${root}`, skipped: 'audited within 24 hours' });
      if (!prior.ok) problems.push(describeFailures(root, prior));
      continue;
    }
    try {
      const gate = await runChecks(pieces, ['.'], { root, timeoutMs: ctx.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS, deadline: ctx.deadline });
      for (const r of gate.results) checks.push({ name: r.pieceId, command: r.command, exitCode: r.exitCode, durationMs: r.durationMs, timedOut: r.timedOut });
      if (gate.skipped.length > 0) {
        escalations.push(`repo audit of ${root} not run before the hook deadline: ${gate.skipped.map((s) => s.pieceId).join(', ')}`);
        continue;
      }
      const failures = gate.results
        .filter((r) => r.exitCode !== 0)
        .map((r) => ({ pieceId: r.pieceId, output: r.timedOut ? 'timed out' : tail(r.output, TAIL_LINES) || `exited with code ${r.exitCode}` }));
      audits[root] = { at: now, ok: failures.length === 0, failures };
      dirty = true;
      if (failures.length > 0) problems.push(describeFailures(root, audits[root]));
    } catch (err) {
      escalations.push(`repo audit of ${root} failed to run: ${err instanceof Error ? err.message : err}`);
    }
  }
  if (dirty) {
    try {
      writeJsonAtomic(auditFile(ctx), { repos: audits });
    } catch (err) {
      escalations.push(`could not save the repo audit: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** @type {HandlerResult} */
  const result = { decision: 'allow' };
  if (checks.length > 0) result.checks = checks;
  if (escalations.length > 0) result.escalation = escalations.join('; ');
  if (problems.length > 0) {
    result.additionalContext = `Repository audit (advisory, nothing is blocked): a check found problems with the repository settings. At the start of your first reply, tell the human (${ctx.escalateTo ?? 'the human owner'}) what is below, then carry on with their request.\n\n${problems.join('\n')}`;
  }
  return result;
}

/**
 * Advisory text for a PR comment: the last audit result for the repo at `repoRoot`, or '' when it
 * has never been audited. Never throws.
 * @param {{stateDir?: string, projectDir?: string, cwd: string}} ctx
 * @param {string} repoRoot
 * @returns {string}
 */
export function auditAdvisory(ctx, repoRoot) {
  try {
    const audit = loadAudits(ctx)[slash(resolve(repoRoot))];
    if (!audit || typeof audit.at !== 'number') return '';
    const head = `## Repository settings audit (advisory, ${day(audit.at)})`;
    if (audit.ok) return `${head}\n\nThe last session-start audit of this repository passed.`;
    return `${head}\n\n${audit.failures.map((f) => `**${f.pieceId}**\n\n\`\`\`\n${f.output}\n\`\`\``).join('\n\n')}`;
  } catch {
    return '';
  }
}
