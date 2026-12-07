import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import { createJiraClient } from '../jira/client.js';
import { getAuthHeader } from '../jira/credential.js';
import { projectRoot } from '../state.js';

const READY = 'Ready';
const WAITING = 'Waiting for Action';

/** Transition ids by target status name, per `site|project`, per process. @type {Map<string, Map<string, string>>} */
const transitionCache = new Map();

/** Clear the per-process transition cache (tests). */
export function resetTransitionCache() {
  transitionCache.clear();
}

/**
 * Work out the target status of every keyed plan item.
 * @param {any} plan
 * @returns {Array<{key: string, to: string}>}
 */
function planTargets(plan) {
  /** @type {Array<{key: string, to: string}>} */
  const out = [];
  if (plan?.epic?.key) out.push({ key: plan.epic.key, to: READY });
  /** @type {Array<{key: string, to: string}>} */
  const tasks = [];
  for (const story of plan?.stories ?? []) {
    let anyClaude = false;
    let anyWaiting = false;
    for (const t of story.tasks ?? []) {
      if (t.owner === 'dean') {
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
 * plan.approved: move the plan's Jira tickets out of Backlog. Claude work goes to Ready; dean
 * tasks with no `after` go to Waiting for Action; dean tasks with `after` stay put. Never blocks:
 * approval already happened, so problems are returned as an escalation.
 * @param {import('./handlers.js').HandlerContext} ctx
 * @returns {Promise<import('./handlers.js').HandlerResult>}
 */
export async function planApproved(ctx) {
  const { recordDir, planYamlPath } = ctx.data;
  const rel = typeof planYamlPath === 'string' && planYamlPath
    ? planYamlPath
    : typeof recordDir === 'string' && recordDir
      ? join(recordDir, 'inception', 'delivery-planning', 'plan.yaml')
      : undefined;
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
  const targets = planTargets(plan);
  if (targets.length === 0) {
    return { decision: 'allow', escalation: 'plan approved but plan.yaml has no Jira keys; run the sync first' };
  }
  if (!ctx.jira?.site || !ctx.jira.credential) {
    return { decision: 'allow', escalation: 'plan approved but Jira is not configured (--jira-config or a "jira" key in BEP_CONFIG); tickets were not moved' };
  }

  const { site, credential } = ctx.jira;
  const getAuth = ctx.jira.getAuth ?? (() => getAuthHeader(credential));
  const client = createJiraClient({ site, fetch: ctx.jira.fetch, getAuth });
  /** @type {Array<{key: string, from?: string, to: string, ok: boolean, error?: string}>} */
  const checks = [];

  for (const { key, to } of targets) {
    /** @type {string|undefined} */
    let from;
    try {
      from = await client.getStatus(key);
      if (from === to) {
        checks.push({ key, from, to, ok: true });
        continue;
      }
      const cacheKey = `${site}|${key.split('-')[0]}`;
      let ids = transitionCache.get(cacheKey);
      if (!ids) {
        ids = new Map();
        for (const t of await client.getTransitions(key)) {
          const name = t.to?.name;
          if (name && !ids.has(name)) ids.set(name, t.id);
        }
        transitionCache.set(cacheKey, ids);
      }
      const id = ids.get(to);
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
  if (failed.length > 0) {
    result.escalation = `could not move ${failed.length} ticket(s): ${failed.map((c) => `${c.key} -> ${c.to} (${c.error})`).join('; ')}`;
  }
  return result;
}
