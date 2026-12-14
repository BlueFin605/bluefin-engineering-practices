import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, stateDirOf, writeJsonAtomic } from '../state.js';
import { parse } from 'yaml';
import { checkInitiative, currentBranch } from './initiative.js';
import { repoOf } from '../log.js';
import { syncPlan } from '../../practices/work-breakdown/jira-sync.js';

/**
 * @typedef {{hash?: string, pass?: boolean, findings?: import('../reviewer.js').Finding[], syncedHash?: string}} PlanReviewState
 *   `syncedHash` is the plan.yaml hash after its last complete Jira sync.
 */

/**
 * The repo a plan is about: the repo configured for the plan's `project` key, else the repo
 * holding the plan file.
 * @param {import('./handlers.js').HandlerContext} ctx
 * @param {string} file Absolute plan.yaml path.
 * @returns {string[]} The repo name, or none when it cannot be told.
 */
export function planRepos(ctx, file) {
  let project;
  try {
    project = parse(readFileSync(file, 'utf8'))?.project;
  } catch {
    // An unreadable plan still has a location.
  }
  const configured = typeof project === 'string' ? ctx.repos?.find((r) => r.project === project)?.repo : undefined;
  const name = configured ?? repoOf(file);
  return name ? [name] : [];
}

/**
 * The `initiative` label each plan file carries, de-duplicated. Unreadable plans and plans
 * without a label contribute nothing.
 * @param {string[]} files Absolute plan.yaml paths.
 * @returns {string[]}
 */
export function planInitiatives(files) {
  const out = new Set();
  for (const file of files) {
    try {
      const v = parse(readFileSync(file, 'utf8'))?.initiative;
      if (typeof v === 'string' && v.trim()) out.add(v.trim());
    } catch {
      // An unreadable plan has no initiative to report.
    }
  }
  return [...out];
}

/** @param {import('./handlers.js').HandlerContext} ctx */
const reviewsFile = (ctx) => join(stateDirOf(ctx), 'reviews.json');

/**
 * Last reviewed and synced state per plan, by absolute path. A missing or corrupt file counts as empty.
 * @param {import('./handlers.js').HandlerContext} ctx
 * @returns {Record<string, PlanReviewState>}
 */
export function loadReviews(ctx) {
  const raw = readJson(reviewsFile(ctx), {});
  return raw?.reviews && typeof raw.reviews === 'object' && !Array.isArray(raw.reviews) ? raw.reviews : {};
}

/** @param {import('./handlers.js').HandlerContext} ctx @param {Record<string, PlanReviewState>} reviews */
export function saveReviews(ctx, reviews) {
  writeJsonAtomic(reviewsFile(ctx), { reviews });
}

export const sha256 = (/** @type {string|Buffer} */ x) => createHash('sha256').update(x).digest('hex');

/**
 * Sync one structurally valid plan.yaml to Jira (writing keys back), unless it is unchanged since its
 * last complete sync. Shared by the plan review (Stop, plan.written) and plan.approved. Records
 * `syncedHash` in reviews.json on success. Needs Jira configured on ctx.
 * @param {import('./handlers.js').HandlerContext} ctx
 * @param {string} file Absolute plan.yaml path.
 * @param {string} path Display path for messages.
 * @returns {Promise<{ok: boolean, needsInitiative?: boolean, thrown?: boolean, skipped?: boolean, deferred?: boolean, error?: string, escalations: string[], checks: unknown[]}>}
 */
export async function syncPlanFile(ctx, file, path) {
  /** @type {string[]} */
  const escalations = [];
  /** @type {unknown[]} */
  const checks = [];
  const jira = ctx.jira?.site && ctx.jira.credential ? ctx.jira : undefined;
  if (!jira) return { ok: false, error: 'Jira is not configured', escalations, checks };
  const reviews = loadReviews(ctx);
  if (reviews[file]?.syncedHash === sha256(readFileSync(file))) {
    // Unchanged since the last sync: no repeated PUTs (and no overwriting edits made in Jira).
    checks.push({ name: 'jira-sync', skipped: 'unchanged since last sync' });
    return { ok: true, skipped: true, escalations, checks };
  }
  try {
    // Gate every sync entry point: the initiative must be one the human chose (active, branch-mapped or confirmed).
    const plan = parse(readFileSync(file, 'utf8'));
    const gate = checkInitiative(plan, ctx.repos, ctx.repos?.length ? currentBranch(ctx, ctx.repos, plan?.project) : undefined);
    if (!gate.ok) {
      checks.push({ name: 'jira-sync', ok: false, needsInitiative: true });
      return { ok: false, needsInitiative: true, error: gate.message, escalations, checks };
    }
    const sync = await syncPlan(file, { site: jira.site, credential: jira.credential, fetch: jira.fetch, getAuth: jira.getAuth, humanOwner: ctx.humanOwner, humanLabel: ctx.humanLabel, deadline: ctx.deadline });
    checks.push({ name: 'jira-sync', ok: sync.errors.length === 0, created: sync.created.length, updated: sync.updated.length, orphans: sync.orphans.length });
    escalations.push(...sync.warnings.map((w) => `Jira sync of ${path}: ${w}`));
    if (sync.orphans.length > 0) {
      escalations.push(`Jira issues under the epic of ${path} that are no longer in the plan (not deleted): ${sync.orphans.join(', ')}`);
    }
    if (sync.deferred) return { ok: false, deferred: true, escalations, checks };
    if (sync.errors.length > 0) {
      return { ok: false, error: sync.errors.map((e) => '- ' + e).join('\n'), escalations, checks };
    }
    const fresh = loadReviews(ctx);
    fresh[file] = { ...fresh[file], syncedHash: sha256(readFileSync(file)) };
    saveReviews(ctx, fresh);
    return { ok: true, escalations, checks };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), escalations, checks, thrown: true };
  }
}
