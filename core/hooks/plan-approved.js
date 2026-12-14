import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import { createJiraClient, DEFAULT_REQUEST_TIMEOUT_MS } from '../jira/client.js';
import { getAuthHeader } from '../jira/credential.js';
import { statusNames } from './config.js';
import { projectRoot } from '../state.js';
import { remaining } from './limits.js';
import { planInitiatives, planRepos, syncPlanFile } from './plan-sync.js';
import { validatePlanFile } from '../../practices/work-breakdown/validate.js';


/**
 * Work out the target status of every keyed plan item.
 * @param {any} plan
 * @param {import('./config.js').StatusNames} names
 * @returns {Array<{key: string, to: string}>}
 */
function planTargets(plan, { ready: READY, waitingForHuman: WAITING }) {
  /** @type {Array<{key: string, to: string}>} */
  const out = [];
  if (plan?.epic?.key) out.push({ key: plan.epic.key, to: READY });
  /** @type {Array<{key: string, to: string}>} */
  const tasks = [];
  for (const story of plan?.stories ?? []) {
    let anyClaude = false;
    let anyWaiting = false;
    for (const t of story.tasks ?? []) {
      if (t.owner === 'human') {
        if (!t.after) {
          anyWaiting = true;
          if (t.key) tasks.push({ key: t.key, to: WAITING });
        }
      } else {
        anyClaude = true;
        if (t.key) tasks.push({ key: t.key, to: READY });
      }
    }
    if (story.key && (anyClaude || anyWaiting)) out.push({ key: story.key, to: anyClaude ? READY : WAITING });
  }
  return [...out, ...tasks];
}

/**
 * plan.approved: move the plan's Jira tickets out of Backlog. Claude work goes to Ready; human
 * tasks with no `after` go to the waiting status; human tasks with `after` stay put. Only tickets
 * still in Backlog move: a plan approved again mid-build, or a lost adapter cursor, must never drag
 * In Progress or Done work back. Transitions are looked up per issue (workflows differ by issue
 * type and status). Never blocks: approval already happened, so problems are an escalation.
 * @param {import('./handlers.js').HandlerContext} ctx
 * @returns {Promise<import('./handlers.js').HandlerResult>}
 */
export async function planApproved(ctx) {
  const result = await approve(ctx);
  const rel = planLocation(ctx.data);
  const abs = rel ? resolve(projectRoot(ctx), rel) : undefined;
  const repos = abs ? planRepos(ctx, abs) : [];
  const initiatives = abs ? planInitiatives([abs]) : [];
  return { ...result, ...(repos.length > 0 && { repos }), ...(initiatives.length > 0 && { initiatives }) };
}

/** @param {Record<string, any>} data @returns {string|undefined} The plan.yaml path the event names or implies. */
function planLocation({ recordDir, planYamlPath }) {
  return typeof planYamlPath === 'string' && planYamlPath
    ? planYamlPath
    : typeof recordDir === 'string' && recordDir
      ? join(recordDir, 'inception', 'delivery-planning', 'plan.yaml')
      : undefined;
}

/**
 * @param {import('./handlers.js').HandlerContext} ctx
 * @returns {Promise<import('./handlers.js').HandlerResult>}
 */
async function approve(ctx) {
  const rel = planLocation(ctx.data);
  if (!rel) return { decision: 'allow', escalation: 'plan approved but the event has no plan.yaml location' };
  const file = resolve(projectRoot(ctx), rel);
  /** @type {any} */
  let plan = null;
  if (existsSync(file)) {
    try {
      plan = parse(readFileSync(file, 'utf8'));
    } catch (err) {
      return { decision: 'allow', escalation: `plan approved but ${rel} cannot be read: ${err instanceof Error ? err.message : err}` };
    }
  }
  const names = statusNames(ctx);
  const BACKLOG = names.backlog;
  let targets = planTargets(plan, names);
  /** @type {string[]} */
  const notes = [];
  if (targets.length === 0) {
    if (!existsSync(file)) return { decision: 'allow', escalation: 'plan approved but plan.yaml is missing; write it and run the sync first' };
    const v = validatePlanFile(file);
    if (!v.ok) {
      return { decision: 'allow', escalation: `plan approved but ${rel} is invalid, so it was not synced; tickets were not moved:\n${(v.errors ?? []).map((e) => '- ' + e).join('\n')}` };
    }
    if (!ctx.jira?.site || !ctx.jira.credential) {
      return { decision: 'allow', escalation: `plan approved but plan.yaml has no Jira keys and ${ctx.jiraProblem ? `there is a Jira config problem: ${ctx.jiraProblem}` : 'Jira is not configured (--jira-config or a "jira" key in BEP_CONFIG)'}; run the sync first` };
    }
    const sync = await syncPlanFile(ctx, file, rel);
    notes.push(...sync.escalations);
    if (sync.deferred) return { decision: 'allow', escalation: [`plan approved but the hook deadline was reached during the Jira sync of ${rel}; run the sync and move the tickets by hand`, ...notes].join('; '), systemMessage: `plan approved: Jira sync of ${rel} did not finish before the hook deadline` };
    if (sync.needsInitiative) return loud(`plan approved but the initiative in ${rel} is not confirmed, so it was not synced and tickets were not moved. Ask the human which initiative, then sync:\n${sync.error}`, notes);
    if (!sync.ok) return loud(`plan approved but plan.yaml has no Jira keys and the sync failed: ${sync.error}; tickets were not moved`, notes);
    try {
      plan = parse(readFileSync(file, 'utf8'));
    } catch (err) {
      return { decision: 'allow', escalation: `plan approved but ${rel} cannot be read after the sync: ${err instanceof Error ? err.message : err}` };
    }
    targets = planTargets(plan, names);
    if (targets.length === 0) return { decision: 'allow', escalation: 'plan approved but plan.yaml still has no Jira keys after the sync; run the sync first' };
  }
  if (!ctx.jira?.site || !ctx.jira.credential) {
    return { decision: 'allow', escalation: `plan approved but ${ctx.jiraProblem ? `Jira config problem: ${ctx.jiraProblem}` : 'Jira is not configured (--jira-config or a "jira" key in BEP_CONFIG)'}; tickets were not moved` };
  }

  const { site, credential } = ctx.jira;
  const getAuth = ctx.jira.getAuth ?? (() => getAuthHeader(credential));
  const client = createJiraClient({ site, fetch: ctx.jira.fetch, getAuth });
  /** @type {Array<{key: string, from?: string, to: string, ok: boolean, error?: string, skipped?: string}>} */
  const checks = [];
  /** @type {string[]} */
  const unvisited = [];

  for (const { key, to } of targets) {
    // Three Jira calls per ticket: stop while there is still time to save and return.
    if (remaining(ctx) < 3 * DEFAULT_REQUEST_TIMEOUT_MS) {
      unvisited.push(key);
      continue;
    }
    /** @type {string|undefined} */
    let from;
    try {
      from = await client.getStatus(key);
      if (from !== BACKLOG) {
        checks.push({ key, from, to, ok: true, skipped: from === to ? 'already there' : `not in ${BACKLOG}` });
        continue;
      }
      const id = (await client.getTransitions(key)).find((t) => t.to?.name === to)?.id;
      if (!id) throw new Error(`no transition to "${to}" available`);
      await client.transition(key, id);
      checks.push({ key, from, to, ok: true });
    } catch (err) {
      checks.push({ key, from, to, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  const failed = checks.filter((c) => !c.ok);
  /** @type {import('./handlers.js').HandlerResult} */
  const result = { decision: 'allow', checks };
  /** @type {string[]} */
  const problems = [...notes];
  if (failed.length > 0) {
    problems.push(`could not move ${failed.length} ticket(s): ${failed.map((c) => `${c.key} -> ${c.to} (${c.error})`).join('; ')}`);
  }
  if (unvisited.length > 0) {
    const why = `plan approved but the hook deadline was reached before moving ${unvisited.join(', ')}; move them out of ${BACKLOG} by hand`;
    problems.push(why);
    result.systemMessage = why;
  }
  if (problems.length > 0) result.escalation = problems.join('; ');
  return result;
}

/**
 * An approval that did nothing must not be silent: besides the logged escalation, tell the human
 * (systemMessage) and the model (additionalContext, which PostToolUse delivers).
 * @param {string} message
 * @param {string[]} notes
 * @returns {import('./handlers.js').HandlerResult}
 */
function loud(message, notes) {
  return { decision: 'allow', escalation: [message, ...notes].join('; '), systemMessage: message, additionalContext: message };
}
