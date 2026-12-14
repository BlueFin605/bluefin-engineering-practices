import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadRepoInitiatives } from './initiative.js';

/**
 * @typedef {object} HookConfig
 * @property {string[]} packs Absolute pack directories.
 * @property {string[]} profiles Absolute profile directories.
 * @property {string|undefined} log Absolute JSONL log file.
 * @property {string[]} adapters Absolute adapter module paths.
 * @property {{site: string, credential: string}|undefined} jira Jira site and credential name, when configured.
 * @property {import('./initiative.js').RepoInitiatives[]|undefined} repos Per-repo Jira initiative config read from `--repo-config-dir <dir>` (the `jira` block of each config.json one level below it: repo, project, active, branches).
 * @property {string|undefined} jiraProblem Why `jira` is undefined although a Jira config was named (unreadable file, missing key, bad block).
 * @property {string|undefined} escalateTo Who a Definition-of-Done escalation tells the agent to ask (BEP_CONFIG `escalateTo`).
 * @property {number|undefined} prDiffLimit Characters of PR diff sent to the reviewer (BEP_CONFIG `prDiffLimit`; default 200000).
 * @property {number|undefined} checkTimeoutMs Per-check timeout (BEP_CONFIG `checkTimeoutMs`; default 120000).
 * @property {number|undefined} reviewTimeoutMs Reviewer timeout (BEP_CONFIG `reviewTimeoutMs`; default 100000).
 * @property {number|undefined} deadlineMs Total time one hook run may spend (BEP_CONFIG `deadlineMs`; default 270000).
 *   Keep it below the hook `timeout` in the Claude Code settings.
 * @property {string|undefined} projectDir Claude Code project directory (env CLAUDE_PROJECT_DIR), when set.
 * @property {string|undefined} humanOwner How plan tickets name the human owner (BEP_CONFIG `humanOwner`; default "human owner").
 * @property {string|undefined} humanLabel Jira label put on human-owned tasks (BEP_CONFIG `humanLabel`; default "human").
 */

/**
 * A positive integer BEP_CONFIG value, else undefined (the default applies).
 * @param {Record<string, unknown>} file @param {string} key @returns {number|undefined}
 */
const positiveInt = (file, key) => {
  const v = file[key];
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined;
};

/** @param {string} v */
const list = (v) => v.split(',').map((s) => s.trim()).filter(Boolean);

/**
 * Resolve the optional Jira block: from `--jira-config <file>` (+ `--jira-config-path`, default
 * `practices.jira`), else a `jira` object in the BEP_CONFIG file. A problem (unreadable or bad
 * file, missing key, block without site/credential) never throws: it leaves `jira` undefined and
 * is returned as `problem`, so only the Jira-dependent work is disabled.
 * @param {Record<string, string[]>} cli
 * @param {Record<string, any>} file
 * @param {string} cwd
 * @returns {{jira: {site: string, credential: string}|undefined, problem?: string}}
 */
function resolveJira(cli, file, cwd) {
  /** @type {any} */
  let block = file.jira;
  const cfgPath = cli['jira-config']?.slice(-1)[0];
  if (cfgPath) {
    const path = resolve(cwd, cfgPath);
    let cfg;
    try {
      cfg = JSON.parse(readFileSync(path, 'utf8'));
    } catch (err) {
      return { jira: undefined, problem: `cannot read jira config ${path}: ${err.message}` };
    }
    const dotted = cli['jira-config-path']?.slice(-1)[0] ?? 'practices.jira';
    block = dotted.split('.').reduce((o, k) => o?.[k], cfg);
    if (block === undefined || block === null) return { jira: undefined, problem: `jira config ${path} has no "${dotted}" block` };
  }
  if (block === undefined || block === null) return { jira: undefined };
  if (typeof block.site !== 'string' || !block.site || typeof block.credential !== 'string' || !block.credential) {
    return { jira: undefined, problem: 'jira config needs string "site" and "credential"' };
  }
  return { jira: { site: block.site, credential: block.credential } };
}

/**
 * Parse `--pack`, `--profile`, `--log`, `--adapter`, `--jira-config`, `--jira-config-path` (repeatable; pack/profile/adapter also
 * accept comma lists). A JSON file named by `env.BEP_CONFIG` supplies the same keys
 * (`pack`, `profile`, `log`, `adapter`; string or array); CLI args win. Relative paths
 * resolve against `cwd`. Throws on a bad option or an unreadable BEP_CONFIG file; a Jira config problem does not throw (see `jiraProblem`).
 * @param {string[]} argv
 * @param {Record<string, string|undefined>} env
 * @param {string} cwd
 * @returns {HookConfig}
 */
export function parseConfig(argv, env, cwd) {
  /** @type {Record<string, string[]>} */
  const cli = {};
  for (let i = 0; i < argv.length; i += 1) {
    const m = /^--(pack|profile|log|adapter|jira-config|jira-config-path|repo-config-dir)(?:=(.*))?$/.exec(argv[i]);
    if (!m) throw new Error(`unknown option "${argv[i]}"`);
    const value = m[2] ?? argv[(i += 1)];
    if (value === undefined) throw new Error(`option --${m[1]} needs a value`);
    (cli[m[1]] ??= []).push(...(m[1] === 'log' || m[1].startsWith('jira-') || m[1] === 'repo-config-dir' ? [value] : list(value)));
  }
  /** @type {Record<string, unknown>} */
  let file = {};
  if (env.BEP_CONFIG) {
    const path = resolve(cwd, env.BEP_CONFIG);
    try {
      file = JSON.parse(readFileSync(path, 'utf8'));
    } catch (err) {
      throw new Error(`cannot read BEP_CONFIG ${path}: ${err.message}`, { cause: err });
    }
  }
  /** @param {string} key @returns {string[]} */
  const pick = (key) => {
    if (cli[key]) return cli[key];
    const v = file[key];
    if (v === undefined) return [];
    if (typeof v === 'string') return [v];
    if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v;
    throw new Error(`BEP_CONFIG "${key}" must be a string or list of strings`);
  };
  const abs = (/** @type {string[]} */ a) => a.map((p) => resolve(cwd, p));
  const jiraResolved = resolveJira(cli, file, cwd);
  return {
    jira: jiraResolved.jira,
    jiraProblem: jiraResolved.problem,
    repos: cli['repo-config-dir'] ? cli['repo-config-dir'].flatMap((d) => loadRepoInitiatives(resolve(cwd, d))) : undefined,
    escalateTo: typeof file.escalateTo === 'string' && file.escalateTo ? file.escalateTo : undefined,
    prDiffLimit: positiveInt(file, 'prDiffLimit'),
    checkTimeoutMs: positiveInt(file, 'checkTimeoutMs'),
    reviewTimeoutMs: positiveInt(file, 'reviewTimeoutMs'),
    deadlineMs: positiveInt(file, 'deadlineMs'),
    projectDir: env.CLAUDE_PROJECT_DIR ? resolve(env.CLAUDE_PROJECT_DIR) : undefined,
    humanOwner: typeof file.humanOwner === 'string' && file.humanOwner ? file.humanOwner : undefined,
    humanLabel: typeof file.humanLabel === 'string' && file.humanLabel ? file.humanLabel : undefined,
    packs: abs(pick('pack')),
    profiles: abs(pick('profile')),
    log: abs(pick('log').slice(-1))[0],
    adapters: abs(pick('adapter')),
  };
}
