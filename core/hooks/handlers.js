import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { renderContext, selectPieces } from '../loader/index.js';
// Phase 1 shortcut: core imports the work-breakdown validator directly. Move behind a
// practice-supplied check once more than one practice needs a Stop-time format check.
import { planApproved } from './plan-approved.js';
import { validatePlanFile } from '../../practices/work-breakdown/validate.js';

/**
 * Result of handling one event.
 *
 * @typedef {object} HandlerResult
 * @property {'allow'|'block'} decision
 * @property {string} [reason] Shown to the agent when blocking.
 * @property {string} [additionalContext] Guidance injected into the agent's context.
 * @property {unknown[]} [checks] Check results, logged.
 * @property {number} [tokens]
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

/**
 * task.closing: block while a pending plan.yaml is missing or invalid.
 * TODO(BEP-22): the Definition-of-Done gate (run checks of matching pieces, block on failure)
 * is added here. Until then closing is only blocked by the plan check, so the hook can ship and
 * be logged before any gate exists.
 * @param {HandlerContext} ctx
 * @returns {HandlerResult}
 */
function taskClosing(ctx) {
  const pending = loadPending(ctx);
  const paths = Object.keys(pending);
  if (paths.length === 0) return { decision: 'allow' };
  /** @type {string[]} */
  const reasons = [];
  /** @type {string[]} */
  const escalations = [];
  for (const path of paths) {
    const r = validatePlanFile(resolve(ctx.cwd, path));
    if (r.ok) {
      delete pending[path];
    } else if (ctx.data.stopHookActive === true && pending[path] >= MAX_PLAN_BLOCKS) {
      escalations.push('plan.yaml still invalid after ' + MAX_PLAN_BLOCKS + ' attempts: ' + path);
    } else {
      pending[path] += 1;
      const list = r.missing ? [path + ' does not exist'] : r.errors.map((e) => '- ' + e);
      reasons.push(path + ' is ' + (r.missing ? 'missing' : 'invalid') + ':\n' + list.join('\n') + '\n\nFix plan.yaml (see the work-breakdown practice) and stop again.');
    }
  }
  savePending(ctx, pending);
  if (reasons.length > 0) return { decision: 'block', reason: reasons.join('\n\n') };
  return escalations.length > 0 ? { decision: 'allow', escalation: escalations.join('; ') } : { decision: 'allow' };
}

/**
 * Default handlers by event name. Callers may override or extend via config.handlers.
 * @type {Record<string, (ctx: HandlerContext) => HandlerResult | Promise<HandlerResult>>}
 */
export const defaultHandlers = {
  'plan.drafted': planDrafted,
  'plan.approved': planApproved,
  'task.closing': taskClosing,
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
