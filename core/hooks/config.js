import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DEFAULT_PR_SIZE_EXCLUDE, DEFAULT_PR_SIZE_LABEL, DEFAULT_PR_SIZE_LIMIT } from '../gates/pr-size.js';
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
 * @property {PrSizeConfig|undefined} prSize pr-size check settings (BEP_CONFIG `prSize`: `limit`, `exclude`, `exceptionLabel`); read them with `prSizeSettings()`.
 * @property {number|undefined} checkTimeoutMs Per-check timeout (BEP_CONFIG `checkTimeoutMs`; default 120000).
 * @property {number|undefined} reviewTimeoutMs Reviewer timeout (BEP_CONFIG `reviewTimeoutMs`; default 100000).
 * @property {number|undefined} deadlineMs Total time one hook run may spend (BEP_CONFIG `deadlineMs`; default 270000).
 *   Keep it below the hook `timeout` in the Claude Code settings.
 * @property {string|undefined} projectDir Claude Code project directory (env CLAUDE_PROJECT_DIR), when set.
 * @property {string|undefined} humanOwner How plan tickets name the human owner (BEP_CONFIG `humanOwner`; default "human owner").
 * @property {string|undefined} humanLabel Jira label put on human-owned tasks (BEP_CONFIG `humanLabel`; default "human").
 * @property {string|undefined} trailerKey Commit trailer key that names the ticket (BEP_CONFIG `trailerKey`; default "Kanban"); read it with `trailerKey()`.
 * @property {Partial<StatusNames>|undefined} statuses Tracker status names that differ from the defaults (BEP_CONFIG `statuses`: `backlog`, `ready`, `waitingForHuman`); read them with `statusNames`.
 * @property {string[]|undefined} protectedBranches Branch names never committed to directly (BEP_CONFIG `protectedBranches`); read it with `protectedBranches()`.
 * @property {string[]|undefined} humanOnlyCommands Extra command prefixes only the human may run (BEP_CONFIG `humanOnlyCommands`: a list of strings such as `"npm run deploy"`); read it with `humanOnlyCommands()`.
 * @property {string[]|undefined} askCommands Command prefixes that ask the human for approval instead of running unprompted (BEP_CONFIG `askCommands`: same shape and matching as `humanOnlyCommands`; no built-ins); read it with `askCommands()`.
 * @property {string[]} configWarnings Bad BEP_CONFIG values that were ignored (the defaults apply); shown to the human once.
 */

/**
 * @typedef {object} StatusNames
 * @property {string} backlog Where unapproved plan tickets sit (default "Backlog").
 * @property {string} ready Where approved Claude work moves (default "Ready").
 * @property {string} waitingForHuman Where approved human tasks move (default "Waiting for Action").
 */

/**
 * @typedef {object} PrSizeConfig
 * @property {number} [limit] Most added + deleted lines a PR may change (default 400).
 * @property {string[]} [exclude] Globs for files that do not count; replaces the default list.
 * @property {string} [exceptionLabel] PR label that allows an oversize PR (default `size-exception`).
 */

/**
 * The pr-size settings in force: configured values over the defaults.
 * @param {{prSize?: PrSizeConfig}|undefined} config Hook config or handler context.
 * @returns {{limit: number, exclude: string[], exceptionLabel: string}}
 */
export const prSizeSettings = (config) => ({
  limit: config?.prSize?.limit ?? DEFAULT_PR_SIZE_LIMIT,
  exclude: [...(config?.prSize?.exclude ?? DEFAULT_PR_SIZE_EXCLUDE)],
  exceptionLabel: config?.prSize?.exceptionLabel ?? DEFAULT_PR_SIZE_LABEL,
});

/**
 * Validate the `prSize` BEP_CONFIG block. Bad values are left out (the defaults apply) and described in `warnings`.
 * @param {Record<string, unknown>} file
 * @returns {{prSize: PrSizeConfig|undefined, warnings: string[]}}
 */
function resolvePrSize(file) {
  const raw = file.prSize;
  if (raw === undefined) return { prSize: undefined, warnings: [] };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { prSize: undefined, warnings: ['BEP_CONFIG "prSize" must be an object; using the default pr-size settings'] };
  }
  const o = /** @type {Record<string, unknown>} */ (raw);
  /** @type {string[]} */
  const warnings = [];
  /** @type {PrSizeConfig} */
  const out = {};
  if (o.limit !== undefined) {
    if (typeof o.limit === 'number' && Number.isInteger(o.limit) && o.limit > 0) out.limit = o.limit;
    else warnings.push(`BEP_CONFIG "prSize.limit" must be a positive integer; using ${DEFAULT_PR_SIZE_LIMIT}`);
  }
  if (o.exclude !== undefined) {
    if (Array.isArray(o.exclude) && o.exclude.every((x) => typeof x === 'string' && x.trim())) out.exclude = /** @type {string[]} */ (o.exclude);
    else warnings.push('BEP_CONFIG "prSize.exclude" must be a list of non-empty glob strings; using the default exclude list');
  }
  if (o.exceptionLabel !== undefined) {
    if (typeof o.exceptionLabel === 'string' && o.exceptionLabel.trim()) out.exceptionLabel = o.exceptionLabel;
    else warnings.push(`BEP_CONFIG "prSize.exceptionLabel" must be a non-empty string; using "${DEFAULT_PR_SIZE_LABEL}"`);
  }
  return { prSize: Object.keys(out).length > 0 ? out : undefined, warnings };
}

/** @type {Readonly<StatusNames>} */
export const DEFAULT_STATUSES = Object.freeze({ backlog: 'Backlog', ready: 'Ready', waitingForHuman: 'Waiting for Action' });

/** @type {readonly string[]} */
export const DEFAULT_PROTECTED_BRANCHES = Object.freeze(['master', 'main']);

/**
 * The tracker status names in force: the defaults overlaid with any valid configured ones.
 * @param {{statuses?: Partial<StatusNames>}|undefined} config Hook config or handler context.
 * @returns {StatusNames}
 */
export const statusNames = (config) => ({ ...DEFAULT_STATUSES, ...config?.statuses });

/**
 * The protected branch names in force (configured, else `master` and `main`). Shared by every
 * rule that guards the default branch.
 * @param {{protectedBranches?: string[]}|undefined} config Hook config or handler context.
 * @returns {string[]}
 */
export const protectedBranches = (config) => [...(config?.protectedBranches ?? DEFAULT_PROTECTED_BRANCHES)];

/** @type {string} */
export const DEFAULT_TRAILER_KEY = 'Kanban';

/** A git trailer key: a letter, then letters, digits and hyphens. */
const TRAILER_KEY = /^[A-Za-z][A-Za-z0-9-]*$/;

/**
 * The commit trailer key that names the ticket (configured, else `Kanban`).
 * @param {{trailerKey?: string}|undefined} config Hook config or handler context.
 * @returns {string}
 */
export const trailerKey = (config) => config?.trailerKey ?? DEFAULT_TRAILER_KEY;

/**
 * Command prefixes nobody but the human runs, whatever the config says. Each is the leading
 * words of a command; `gh api` calls to `/dispatches` and `/pulls/N/merge` paths and GraphQL merge mutations are handled separately (see human-only.js).
 * @type {readonly string[]}
 */
export const DEFAULT_HUMAN_ONLY_COMMANDS = Object.freeze(['gh pr merge', 'gh workflow run', 'gh run rerun']);

/**
 * The human-only command prefixes in force: the built-in ones plus any configured, each as a list of words.
 * @param {{humanOnlyCommands?: string[]}|undefined} config Hook config or handler context.
 * @returns {string[][]}
 */
export const humanOnlyCommands = (config) => [...DEFAULT_HUMAN_ONLY_COMMANDS, ...(config?.humanOnlyCommands ?? [])].map((c) => c.trim().split(/\s+/));

/**
 * The ask command prefixes in force: those configured (there are no built-in ones), each as a list of words.
 * Same shape and matching as `humanOnlyCommands`; a match asks the human instead of denying.
 * @param {{askCommands?: string[]}|undefined} config Hook config or handler context.
 * @returns {string[][]}
 */
export const askCommands = (config) => (config?.askCommands ?? []).map((c) => c.trim().split(/\s+/));

/**
 * Validate the `statuses` and `protectedBranches` BEP_CONFIG keys. Bad values never throw: they are
 * left out (the defaults apply) and described in `warnings`.
 * @param {Record<string, unknown>} file
 * @returns {{trailerKey: string|undefined, statuses: Partial<StatusNames>|undefined, protectedBranches: string[]|undefined, humanOnlyCommands: string[]|undefined, askCommands: string[]|undefined, warnings: string[]}}
 */
function resolveNames(file) {
  /** @type {string[]} */
  const warnings = [];
  /** @type {Partial<StatusNames>} */
  const found = {};
  const raw = file.statuses;
  if (raw !== undefined) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      warnings.push('BEP_CONFIG "statuses" must be an object; using the default status names');
    } else {
      for (const key of /** @type {Array<keyof StatusNames>} */ (Object.keys(DEFAULT_STATUSES))) {
        const v = /** @type {Record<string, unknown>} */ (raw)[key];
        if (v === undefined) continue;
        if (typeof v === 'string' && v.trim()) found[key] = v;
        else warnings.push(`BEP_CONFIG "statuses.${key}" must be a non-empty string; using "${DEFAULT_STATUSES[key]}"`);
      }
    }
  }
  let branches;
  const b = file.protectedBranches;
  if (b !== undefined) {
    if (Array.isArray(b) && b.length > 0 && b.every((x) => typeof x === 'string' && x.trim())) branches = /** @type {string[]} */ (b);
    else warnings.push(`BEP_CONFIG "protectedBranches" must be a non-empty list of non-empty strings; using ${DEFAULT_PROTECTED_BRANCHES.join(', ')}`);
  }
  let humanOnly;
  const h = file.humanOnlyCommands;
  if (h !== undefined) {
    if (Array.isArray(h) && h.every((x) => typeof x === 'string' && x.trim())) humanOnly = /** @type {string[]} */ (h);
    else warnings.push('BEP_CONFIG "humanOnlyCommands" must be a list of non-empty strings such as "npm run deploy"; only the built-in human-only commands apply');
  }
  let ask;
  const a = file.askCommands;
  if (a !== undefined) {
    if (Array.isArray(a) && a.every((x) => typeof x === 'string' && x.trim())) ask = /** @type {string[]} */ (a);
    else warnings.push('BEP_CONFIG "askCommands" must be a list of non-empty strings such as "cdk deploy"; no command asks for approval');
  }
  let trailer;
  const t = file.trailerKey;
  if (t !== undefined) {
    if (typeof t === 'string' && TRAILER_KEY.test(t)) trailer = t;
    else warnings.push(`BEP_CONFIG "trailerKey" must be a trailer key (letters, digits and hyphens, starting with a letter); using "${DEFAULT_TRAILER_KEY}"`);
  }
  return { trailerKey: trailer, statuses: Object.keys(found).length > 0 ? found : undefined, protectedBranches: branches, humanOnlyCommands: humanOnly, askCommands: ask, warnings };
}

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
  const names = resolveNames(file);
  const prSize = resolvePrSize(file);
  return {
    trailerKey: names.trailerKey,
    statuses: names.statuses,
    protectedBranches: names.protectedBranches,
    humanOnlyCommands: names.humanOnlyCommands,
    askCommands: names.askCommands,
    prSize: prSize.prSize,
    configWarnings: [...names.warnings, ...prSize.warnings],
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
