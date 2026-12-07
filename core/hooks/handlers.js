import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { createJiraClient } from '../jira/client.js';
import { getAuthHeader } from '../jira/credential.js';
import { review as claudeReview, DEFAULT_TIMEOUT_MS } from '../reviewer.js';
import { renderContext, selectPieces } from '../loader/index.js';
// Phase 1 shortcut: core imports the work-breakdown validator directly. Move behind a
// practice-supplied check once more than one practice needs a Stop-time format check.
import { runDod } from './dod.js';
import { planApproved } from './plan-approved.js';
import { prChanged } from './pr-review.js';
import { syncPlan, toAdf } from '../../practices/work-breakdown/jira-sync.js';
import { validatePlanFile } from '../../practices/work-breakdown/validate.js';

const CHECKLIST_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'practices', 'work-breakdown', 'review-checklist.md');

/**
 * Result of handling one event.
 *
 * @typedef {object} HandlerResult
 * @property {'allow'|'block'} decision
 * @property {string} [reason] Shown to the agent when blocking.
 * @property {string} [additionalContext] Guidance injected into the agent's context.
 * @property {unknown[]} [checks] Check results, logged.
 * @property {number} [tokens]
 * @property {number} [costUsd]
 * @property {string} [escalation]
 */

/**
 * @typedef {object} HandlerContext
 * @property {string} event
 * @property {Record<string, any>} data Event data from the adapter.
 * @property {Record<string, any>} payload Raw hook payload.
 * @property {string} cwd
 * @property {string} [stateDir] Directory for hook state files (the log's directory, else `<cwd>/.bep`).
 * @property {{site: string, credential: string, fetch?: typeof fetch, getAuth?: () => string | Promise<string>}} [jira] Jira site and credential name (fetch/getAuth are for tests).
 * @property {(input: {checklist: string, artifacts: Array<{name: string, text: string}>, spec?: string}, opts: {timeoutMs: number}) => Promise<import('../reviewer.js').ReviewResult>} [review] Plan reviewer (injectable; defaults to `claude -p`).
 * @property {number} [reviewTimeoutMs] Reviewer timeout, default 100s (the Stop hook allows 120s).
 * @property {string} [escalateTo] Who a Definition-of-Done escalation tells the agent to ask (default "ask the human owner").
 * @property {import('./dod.js').GitRunner} [git] Git runner override (tests).
 * @property {import('./core-adapter.js').Exec} [exec] Synchronous `gh` runner for pr.changed (tests inject it; defaults to execFileSync).
 * @property {number} [prDiffLimit] Characters of PR diff sent to the reviewer (default 200000).
 * @property {string} [humanOwner] How plan tickets name the human owner (default "human owner").
 * @property {number} [checkTimeoutMs] Per-check timeout for the Definition-of-Done gate.
 * @property {() => import('../loader/index.js').Piece[]} getPieces Pieces from the configured pack and profile (loaded lazily, once).
 */

/** Consecutive Stop blocks per plan before a stop_hook_active stop is allowed with an escalation. */
const MAX_PLAN_BLOCKS = 3;

/** @param {HandlerContext} ctx @returns {string} */
const pendingFile = (ctx) => join(ctx.stateDir ?? join(ctx.cwd, '.bep'), 'pending-plans.json');

/**
 * Pending plan.yaml files: path (relative to cwd, forward slashes) to consecutive block count.
 * A missing or corrupt file counts as empty.
 * @param {HandlerContext} ctx
 * @returns {Record<string, number>}
 */
function loadPending(ctx) {
  try {
    const raw = JSON.parse(readFileSync(pendingFile(ctx), 'utf8'));
    const pending = raw?.pending;
    if (pending === null || typeof pending !== 'object' || Array.isArray(pending)) return {};
    return Object.fromEntries(Object.entries(pending).map(([k, v]) => [k, Number.isInteger(v) ? v : 0]));
  } catch {
    return {};
  }
}

/** @param {HandlerContext} ctx @param {Record<string, number>} pending */
function savePending(ctx, pending) {
  const file = pendingFile(ctx);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ pending }, null, 2) + '\n');
}

/**
 * plan.drafted: inject the matching pieces and remember that a plan.yaml is owed.
 * Re-drafting resets the block count.
 * @param {HandlerContext} ctx
 * @returns {HandlerResult}
 */
function planDrafted(ctx) {
  const result = contextHandler(ctx);
  const { planYamlPath, planPath } = ctx.data;
  const target = planYamlPath ?? (typeof planPath === 'string' ? join(dirname(planPath), 'plan.yaml') : undefined);
  if (typeof target === 'string' && target) {
    const pending = loadPending(ctx);
    pending[target.replaceAll('\\', '/')] = 0;
    savePending(ctx, pending);
  }
  return result;
}

/** @param {HandlerContext} ctx */
const reviewsFile = (ctx) => join(ctx.stateDir ?? join(ctx.cwd, '.bep'), 'reviews.json');

/**
 * Last reviewed state per plan: path to {hash, pass}. A missing or corrupt file counts as empty.
 * @param {HandlerContext} ctx
 * @returns {Record<string, {hash: string, pass: boolean, findings?: import('../reviewer.js').Finding[]}>}
 */
function loadReviews(ctx) {
  try {
    const raw = JSON.parse(readFileSync(reviewsFile(ctx), 'utf8'));
    return raw?.reviews && typeof raw.reviews === 'object' && !Array.isArray(raw.reviews) ? raw.reviews : {};
  } catch {
    return {};
  }
}

/** @param {HandlerContext} ctx @param {Record<string, {hash: string, pass: boolean, findings?: import('../reviewer.js').Finding[]}>} reviews */
function saveReviews(ctx, reviews) {
  const file = reviewsFile(ctx);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ reviews }, null, 2) + '\n');
}

/** @param {import('../reviewer.js').Finding[]} findings @param {boolean} pass @returns {string} */
function formatFindings(findings, pass) {
  const lines = [`Plan review: ${pass ? 'PASS' : 'FAIL'}`];
  for (const severity of ['must-fix', 'should-fix', 'note']) {
    const group = findings.filter((f) => f.severity === severity);
    if (group.length === 0) continue;
    lines.push('', `${severity}:`, ...group.map((f) => `- [${f.item}] ${f.message}`));
  }
  if (findings.length === 0) lines.push('', 'No findings.');
  return lines.join('\n');
}

/**
 * Sync, then review one structurally valid plan.yaml and post the verdict on its Epic.
 * @param {HandlerContext} ctx
 * @param {string} path plan.yaml path relative to cwd.
 * @returns {Promise<{block?: string, escalations: string[], tokens: number, costUsd: number, checks: unknown[]}>}
 */
async function reviewPlanFile(ctx, path) {
  const file = resolve(ctx.cwd, path);
  /** @type {string[]} */
  const escalations = [];
  /** @type {unknown[]} */
  const checks = [];
  const out = { escalations, tokens: 0, costUsd: 0, checks };
  const jira = ctx.jira?.site && ctx.jira.credential ? ctx.jira : undefined;

  if (jira) {
    try {
      const sync = await syncPlan(file, { site: jira.site, credential: jira.credential, fetch: jira.fetch, getAuth: jira.getAuth, humanOwner: ctx.humanOwner });
      checks.push({ name: 'jira-sync', ok: sync.errors.length === 0, created: sync.created.length, updated: sync.updated.length });
      if (sync.errors.length > 0) {
        return { ...out, block: `Jira sync of ${path} failed:\n${sync.errors.map((e) => '- ' + e).join('\n')}\n\nFix the cause and stop again.` };
      }
    } catch (err) {
      return { ...out, block: `Jira sync of ${path} failed: ${err instanceof Error ? err.message : err}\n\nStop again to retry.` };
    }
  } else {
    escalations.push(`plan review for ${path} ran without Jira sync (Jira is not configured)`);
  }

  const planText = readFileSync(file, 'utf8');
  const hash = createHash('sha256').update(planText).digest('hex');
  const reviews = loadReviews(ctx);
  if (reviews[path]?.hash === hash && reviews[path].pass) {
    checks.push({ name: 'plan-review', skipped: 'unchanged since last passing review' });
    return out;
  }
  const stored = reviews[path];
  if (stored?.hash === hash && stored.pass === false && Array.isArray(stored.findings)) {
    // Unchanged since a failing review: re-block with the stored findings, no reviewer call.
    const storedMustFix = stored.findings.filter((f) => f.severity === 'must-fix');
    checks.push({ name: 'plan-review', ok: false, skipped: 'unchanged since last failing review' });
    return { ...out, block: `Plan review found must-fix problems in ${path} (unchanged since the last review):\n${storedMustFix.map((f) => `- [${f.item}] ${f.message}`).join('\n')}\n\nFix plan.yaml and stop again.\n\n${formatFindings(stored.findings, false)}` };
  }

  /** @type {any} */
  const plan = parseYaml(planText);
  let spec;
  if (typeof plan?.spec === 'string') {
    const specFile = resolve(ctx.cwd, plan.spec);
    if (existsSync(specFile)) spec = readFileSync(specFile, 'utf8');
  }
  const reviewer = ctx.review ?? claudeReview;
  const result = await reviewer(
    { checklist: readFileSync(CHECKLIST_FILE, 'utf8'), artifacts: [{ name: 'plan.yaml', text: planText }], spec },
    { timeoutMs: ctx.reviewTimeoutMs ?? DEFAULT_TIMEOUT_MS },
  );
  if (!result.ok) {
    reviews[path] = { hash, pass: false };
    saveReviews(ctx, reviews);
    checks.push({ name: 'plan-review', ok: false, error: result.reason });
    return { ...out, block: `reviewer unavailable: ${result.reason}\n\nStop again to retry the plan review.` };
  }
  out.tokens = result.tokens ?? 0;
  out.costUsd = result.costUsd ?? 0;
  const mustFix = result.findings.filter((f) => f.severity === 'must-fix');
  const pass = mustFix.length === 0;
  reviews[path] = { hash, pass, findings: result.findings };
  saveReviews(ctx, reviews);
  checks.push({ name: 'plan-review', ok: pass, findings: result.findings.length, mustFix: mustFix.length });

  const text = formatFindings(result.findings, pass);
  const epicKey = plan?.epic?.key;
  if (jira && typeof epicKey === 'string') {
    try {
      const client = createJiraClient({ site: jira.site, fetch: jira.fetch, getAuth: jira.getAuth ?? (() => getAuthHeader(jira.credential)) });
      await client.addComment(epicKey, toAdf(text));
    } catch (err) {
      escalations.push(`could not post the plan review comment on ${epicKey}: ${err instanceof Error ? err.message : err}`);
    }
  }
  if (!pass) return { ...out, block: `Plan review found must-fix problems in ${path}:\n${mustFix.map((f) => `- [${f.item}] ${f.message}`).join('\n')}\n\nFix plan.yaml and stop again.\n\n${text}` };
  return out;
}

/**
 * task.closing: block while a pending plan.yaml is missing or invalid; once it is valid, sync it to
 * Jira, review it (skipped if unchanged since a passing review) and block on any must-fix finding
 * or an unavailable reviewer. All blocks share one loop guard.
 * @param {HandlerContext} ctx
 * @returns {Promise<HandlerResult>}
 */
async function planClosing(ctx) {
  const pending = loadPending(ctx);
  const paths = Object.keys(pending);
  if (paths.length === 0) return { decision: 'allow' };
  /** @type {string[]} */
  const reasons = [];
  /** @type {string[]} */
  const escalations = [];
  /** @type {unknown[]} */
  const checks = [];
  let tokens = 0;
  let costUsd = 0;
  for (const path of paths) {
    const r = validatePlanFile(resolve(ctx.cwd, path));
    const guarded = ctx.data.stopHookActive === true && pending[path] >= MAX_PLAN_BLOCKS;
    if (!r.ok && guarded) {
      escalations.push('plan.yaml still invalid after ' + MAX_PLAN_BLOCKS + ' attempts: ' + path);
    } else if (!r.ok) {
      pending[path] += 1;
      const list = r.missing ? [path + ' does not exist'] : r.errors.map((e) => '- ' + e);
      reasons.push(path + ' is ' + (r.missing ? 'missing' : 'invalid') + ':\n' + list.join('\n') + '\n\nFix plan.yaml (see the work-breakdown practice) and stop again.');
    } else if (guarded) {
      escalations.push('plan review still failing after ' + MAX_PLAN_BLOCKS + ' attempts: ' + path);
    } else {
      const rv = await reviewPlanFile(ctx, path);
      escalations.push(...rv.escalations);
      checks.push(...rv.checks);
      tokens += rv.tokens;
      costUsd += rv.costUsd;
      if (rv.block) {
        pending[path] += 1;
        reasons.push(rv.block);
      } else {
        delete pending[path];
      }
    }
  }
  savePending(ctx, pending);
  /** @type {HandlerResult} */
  const result = { decision: reasons.length > 0 ? 'block' : 'allow' };
  if (reasons.length > 0) result.reason = reasons.join('\n\n');
  if (checks.length > 0) result.checks = checks;
  if (tokens > 0) result.tokens = tokens;
  if (costUsd > 0) result.costUsd = costUsd;
  if (escalations.length > 0) result.escalation = escalations.join('; ');
  return result;
}

/**
 * task.closing: the plan check and the Definition-of-Done gate, each with its own loop-guard
 * counter. Any block wins and reasons are joined.
 * @param {HandlerContext} ctx
 * @returns {Promise<HandlerResult>}
 */
async function taskClosing(ctx) {
  const plan = await planClosing(ctx);
  const dod = await runDod(ctx);
  const parts = [plan, dod];
  const blocks = parts.filter((r) => r.decision === 'block');
  /** @type {HandlerResult} */
  const result = { decision: blocks.length > 0 ? 'block' : 'allow' };
  if (blocks.length > 0) result.reason = blocks.map((r) => r.reason).join('\n\n');
  else if (dod.reason) result.reason = dod.reason;
  const checks = parts.flatMap((r) => r.checks ?? []);
  if (checks.length > 0) result.checks = checks;
  if (plan.tokens) result.tokens = plan.tokens;
  if (plan.costUsd) result.costUsd = plan.costUsd;
  const escalations = parts.map((r) => r.escalation).filter(Boolean);
  if (escalations.length > 0) result.escalation = escalations.join('; ');
  return result;
}

/**
 * Default handlers by event name. Callers may override or extend via config.handlers.
 * @type {Record<string, (ctx: HandlerContext) => HandlerResult | Promise<HandlerResult>>}
 */
export const defaultHandlers = {
  'plan.drafted': planDrafted,
  'plan.approved': planApproved,
  'task.closing': taskClosing,
  'pr.changed': prChanged,
};

/**
 * Fallback for events with no registered handler: surface the matching pieces as context.
 * @param {HandlerContext} ctx
 * @returns {HandlerResult}
 */
export function contextHandler({ event, data, getPieces }) {
  const selected = selectPieces(getPieces(), { event, changedFiles: data.changedFiles ?? [] });
  const additionalContext = renderContext(selected);
  return additionalContext ? { decision: 'allow', additionalContext } : { decision: 'allow' };
}
