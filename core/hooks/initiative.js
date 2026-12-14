import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { projectRoot } from '../state.js';
import { branchOf, repoName } from '../log.js';
import { defaultGit } from './dod.js';

/**
 * @typedef {object} RepoInitiatives
 * @property {string} [repo] Repo (directory) name under the project root.
 * @property {string} project Tracker project key the repo's plans use.
 * @property {string} [active] The repo's active initiative label.
 * @property {Record<string, string>} [branches] Branch name to initiative label.
 */

/**
 * Read the per-repo `jira` blocks (`{repo, project, active, branches}`) from `<dir>/*\/config.json`:
 * every top-level entry of each file that has such a block. Unreadable files are skipped.
 * @param {string} dir
 * @returns {RepoInitiatives[]}
 */
export function loadRepoInitiatives(dir) {
  if (!existsSync(dir)) return [];
  /** @type {RepoInitiatives[]} */
  const out = [];
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    if (!name.isDirectory()) continue;
    let cfg;
    try {
      cfg = JSON.parse(readFileSync(join(dir, name.name, 'config.json'), 'utf8'));
    } catch {
      continue;
    }
    for (const entry of Object.values(cfg ?? {})) {
      const j = /** @type {any} */ (entry)?.jira;
      if (!j || typeof j !== 'object' || typeof j.project !== 'string') continue;
      /** @type {RepoInitiatives} */
      const e = { project: j.project };
      if (typeof j.repo === 'string') e.repo = j.repo;
      if (typeof j.active === 'string') e.active = j.active;
      if (j.branches && typeof j.branches === 'object') e.branches = j.branches;
      out.push(e);
    }
  }
  return out;
}

/** @param {string} title */
export function suggestInitiative(title) {
  const slug = String(title ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  return `init-${slug || 'new'}`;
}

/**
 * Is the plan's initiative one the human has chosen? Yes when `initiativeConfirmed` is true, when it
 * is the repo's active initiative, or when it is mapped to the current branch. A project with no repo
 * config is not checked.
 * @param {any} plan
 * @param {RepoInitiatives[]|undefined} repos
 * @param {string|undefined} branch
 * @returns {{ok: true}|{ok: false, message: string}}
 */
export function checkInitiative(plan, repos, branch) {
  const mine = (repos ?? []).filter((r) => r.project === plan?.project);
  if (mine.length === 0 || plan?.initiativeConfirmed === true) return { ok: true };
  const mapped = branch ? mine.map((r) => r.branches?.[branch]) : [];
  if (mine.some((r) => r.active === plan.initiative) || mapped.includes(plan.initiative)) return { ok: true };
  const existing = [...new Set(mine.flatMap((r) => [r.active, ...Object.values(r.branches ?? {})]).filter(Boolean))];
  const suggestion = suggestInitiative(plan?.epic?.title);
  return {
    ok: false,
    message: [
      `plan.yaml initiative "${plan?.initiative}" is not this repo's active initiative${branch ? ` or the one mapped to branch "${branch}"` : ''}, so it was not synced to Jira.`,
      'Ask the human which initiative this work belongs to; do not pick one yourself:',
      `- a new initiative (suggested: ${suggestion})`,
      `- an existing one: ${existing.length > 0 ? existing.join(', ') : '(none configured)'}`,
      'Then set `initiative` in plan.yaml to their answer and add `initiativeConfirmed: true`.',
    ].join('\n'),
  };
}

/**
 * Current git branch of the repo a plan's project belongs to (its directory under the project root,
 * else the project root itself). Undefined when detached or git fails.
 * @param {import('./handlers.js').HandlerContext} ctx
 * @param {RepoInitiatives[]|undefined} repos
 * @param {string} project
 * @returns {string|undefined}
 */
export function currentBranch(ctx, repos, project) {
  const root = projectRoot(ctx);
  const name = (repos ?? []).find((r) => r.project === project)?.repo;
  const dir = name && existsSync(join(root, name)) ? join(root, name) : name && existsSync(join(root, name.toLowerCase())) ? join(root, name.toLowerCase()) : root;
  try {
    const b = (ctx.git ?? defaultGit)(['rev-parse', '--abbrev-ref', 'HEAD'], dir).trim();
    return b && b !== 'HEAD' ? b : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Initiative a repo's work belongs to right now: the label mapped to its current branch, else its
 * active one. The repo is matched by name against the per-repo config; its branch is read from
 * `HEAD` (no git process): from `cwd` when the repo is the one the hook ran in, else from its
 * directory under the project root. Undefined when there is no config for the repo or no label.
 * @param {RepoInitiatives[]|undefined} repos
 * @param {string} name Repo name as logged.
 * @param {{cwd: string, projectDir?: string}} where
 * @returns {string|undefined}
 */
export function initiativeOfRepo(repos, name, where) {
  const cfg = (repos ?? []).find((r) => r.repo !== undefined && r.repo.toLowerCase() === name.toLowerCase() && (r.active || r.branches));
  if (!cfg) return undefined;
  const root = where.projectDir || where.cwd;
  const candidates = [join(root, name), join(root, name.toLowerCase())];
  const dir = repoName(where.cwd) === name ? where.cwd : candidates.find((d) => existsSync(d));
  const branch = dir ? branchOf(dir) : undefined;
  return (branch ? cfg.branches?.[branch] : undefined) ?? cfg.active;
}
