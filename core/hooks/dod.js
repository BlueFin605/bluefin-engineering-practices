import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { runChecks } from '../gates/index.js';
import { selectPieces } from '../loader/index.js';
import { DEFAULT_CHECK_TIMEOUT_MS } from './limits.js';
import { projectRoot, readJson, stateDirOf, writeJsonAtomic } from '../state.js';

/**
 * Definition-of-Done gate for `task.closing`: detect changes across the top repo and its
 * initialised submodules, run the checks of matching pieces, enforce the branch rule, and
 * guard against endless blocking.
 *
 * @typedef {(args: string[], cwd: string) => string} GitRunner Runs git and returns stdout; throws on failure.
 *
 * @typedef {object} RepoChanges
 * @property {string} prefix Submodule path relative to the top repo ('' for the top repo).
 * @property {string} root Absolute repo root.
 * @property {string[]} files Changed files relative to the repo root.
 * @property {string|undefined} branch Current branch (undefined when detached).
 *
 * @typedef {object} DodOutcome
 * @property {'allow'|'block'} decision
 * @property {string} [reason]
 * @property {unknown[]} [checks]
 * @property {string} [escalation]
 * @property {string} [systemMessage] Shown to the user when the gate gives up or could not finish.
 */

/** Identical consecutive blocks after which the next identical failure is allowed with an escalation
 * (with stop_hook_active on Stop; for a pull request, per PR content). */
export const MAX_DOD_ATTEMPTS = 3;
const OUTPUT_LINES = 40;
const DEFAULT_ESCALATE_TO = 'ask the human owner';
const PROTECTED_BRANCHES = ['master', 'main'];

/** @type {GitRunner} */
export const defaultGit = (args, cwd) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });

const slash = (/** @type {string} */ p) => p.replace(/\\/g, '/');

/** @param {string} text @param {number} n */
function tail(text, n) {
  const lines = text.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n');
  return lines.slice(-n).join('\n');
}

/** @param {GitRunner} git @param {string} cwd @param {string} ref */
function refExists(git, cwd, ref) {
  try {
    git(['rev-parse', '--verify', '--quiet', ref], cwd);
    return true;
  } catch {
    return false;
  }
}

/** Compare-against ref for a repo: upstream, else origin/HEAD, origin/master, origin/main. */
function baseRef(/** @type {GitRunner} */ git, /** @type {string} */ cwd, /** @type {string|undefined} */ branch) {
  const candidates = ['@{upstream}', 'origin/HEAD', ...(branch ? [`origin/${branch}`] : []), 'origin/master', 'origin/main'];
  return candidates.find((r) => refExists(git, cwd, r));
}

/** @param {string} out NUL-separated `status --porcelain=v1 -z` output. @returns {string[]} */
function parseStatus(out) {
  const parts = out.split('\0');
  const files = [];
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    files.push(entry.slice(3));
    if (entry[0] === 'R' || entry[0] === 'C' || entry[1] === 'R' || entry[1] === 'C') i += 1; // skip the original path
  }
  return files;
}

/**
 * @param {GitRunner} git
 * @param {string} root Absolute repo root.
 * @param {string} prefix
 * @param {Set<string>} submodulePaths Submodule paths relative to this repo (ignored as files).
 * @returns {RepoChanges}
 */
function collectRepo(git, root, prefix, submodulePaths) {
  const files = new Set(parseStatus(git(['status', '--porcelain=v1', '-z', '--untracked-files=all'], root)));
  const branchOut = (() => {
    try {
      return git(['symbolic-ref', '--short', '-q', 'HEAD'], root).trim();
    } catch {
      return '';
    }
  })();
  const branch = branchOut || undefined;
  const base = baseRef(git, root, branch);
  if (base) {
    try {
      for (const f of git(['diff', '--name-only', '-z', `${base}...HEAD`], root).split('\0')) if (f) files.add(f);
    } catch {
      // unrelated histories or similar: the working-tree status still counts
    }
  }
  return { prefix, root, branch, files: [...files].map(slash).filter((f) => !submodulePaths.has(f.replace(/\/$/, ''))).sort() };
}

/**
 * Changed files per repo: the top repo (the one holding `cwd`) plus each initialised submodule.
 * @param {GitRunner} git
 * @param {string} cwd
 * @returns {RepoChanges[]|null} null when `cwd` is not in a git repository.
 */
export function collectChanges(git, cwd) {
  let top;
  try {
    top = resolve(git(['rev-parse', '--show-toplevel'], cwd).trim());
  } catch {
    return null;
  }
  /** @type {string[]} */
  let subs = [];
  try {
    subs = git(['submodule', 'foreach', '--quiet', '--recursive', 'echo $displaypath'], top).split(/\r?\n/).map((s) => slash(s.trim())).filter(Boolean);
  } catch {
    // no submodule support or none configured
  }
  const repos = [collectRepo(git, top, '', new Set(subs))];
  for (const sub of subs) {
    const root = resolve(top, sub);
    if (!existsSync(join(root, '.git'))) continue;
    const nested = new Set(subs.filter((s) => s.startsWith(`${sub}/`)).map((s) => s.slice(sub.length + 1)));
    repos.push(collectRepo(git, root, sub, nested));
  }
  return repos;
}

/** All changed files relative to the top repo, with the content hash of the whole set. */
function summarise(/** @type {RepoChanges[]} */ repos) {
  /** @type {string[]} */
  const files = [];
  /** @type {string[]} */
  const present = [];
  const lines = [];
  for (const repo of repos) {
    for (const f of repo.files) {
      const topRel = repo.prefix ? `${repo.prefix}/${f}` : f;
      const abs = resolve(repo.root, f);
      let mark = 'DELETED';
      try {
        if (statSync(abs).isFile()) {
          mark = createHash('sha256').update(readFileSync(abs)).digest('hex');
          present.push(topRel);
        } else {
          mark = 'DIR';
        }
      } catch {
        // deleted file
      }
      files.push(topRel);
      lines.push(`${repo.prefix || '.'}:${f}:${mark}`);
    }
  }
  const hash = createHash('sha256').update(lines.sort().join('\n')).digest('hex');
  return { files, present, hash };
}

/** @param {import('./handlers.js').HandlerContext} ctx */
const dodFile = (ctx, name = 'dod.json') => join(stateDirOf(ctx), name);

/** @param {import('./handlers.js').HandlerContext} ctx @param {string} [name] @returns {{lastPassHash?: string, signature?: string|null, blocks: number}} */
function loadState(ctx, name) {
  const raw = readJson(dodFile(ctx, name), null);
  if (!raw || typeof raw !== 'object') return { blocks: 0 };
  return {
    lastPassHash: typeof raw.lastPassHash === 'string' ? raw.lastPassHash : undefined,
    signature: typeof raw.signature === 'string' ? raw.signature : null,
    blocks: Number.isInteger(raw.blocks) ? raw.blocks : 0,
  };
}

/** @param {import('./handlers.js').HandlerContext} ctx @param {object} state @param {string} [name] */
function saveState(ctx, state, name) {
  writeJsonAtomic(dodFile(ctx, name), state);
}

/** Commits on a protected branch that are not on origin, per repo. @returns {string[]} violation messages */
function branchViolations(/** @type {GitRunner} */ git, /** @type {RepoChanges[]} */ repos) {
  const out = [];
  for (const repo of repos) {
    if (repo.files.length === 0 || !repo.branch || !PROTECTED_BRANCHES.includes(repo.branch)) continue;
    const ref = ['@{upstream}', `origin/${repo.branch}`].find((r) => refExists(git, repo.root, r));
    if (!ref) continue;
    const ahead = Number.parseInt(git(['rev-list', '--count', `${ref}..HEAD`], repo.root).trim(), 10);
    if (ahead > 0) {
      const name = repo.prefix || '(top repo)';
      out.push(`commits on ${repo.branch} in ${name} not on origin — move them to a feature branch`);
    }
  }
  return out;
}

/**
 * Run the Definition-of-Done gate.
 *
 * By default it detects the local changes of the repo holding the project root (`ctx.projectDir`,
 * else `ctx.cwd`) and its submodules, and runs the `task.closing` checks.
 * For a pull request pass `opts.repo` (a repo directory plus the PR's changed files, relative to
 * the repo root): the working tree is not consulted, the branch rule is skipped, and the cache
 * lives in its own `opts.stateFile`.
 *
 * Checks stop at `ctx.deadline`: checks skipped for lack of time are reported as an escalation and
 * the run is allowed without recording a pass, so they run again next time.
 * @param {import('./handlers.js').HandlerContext & {git?: GitRunner, escalateTo?: string, checkTimeoutMs?: number}} ctx
 * @param {{event?: string, stateFile?: string, repo?: {dir: string, files: string[]}}} [opts]
 * @returns {Promise<DodOutcome>}
 */
export async function runDod(ctx, opts = {}) {
  const git = ctx.git ?? defaultGit;
  const event = opts.event ?? 'task.closing';
  const state = loadState(ctx, opts.stateFile);
  try {
    /** @type {RepoChanges[]|null} */
    let repos;
    if (opts.repo) {
      const root = resolve(git(['rev-parse', '--show-toplevel'], opts.repo.dir).trim());
      repos = [{ prefix: '', root, files: opts.repo.files.map(slash), branch: undefined }];
    } else {
      repos = collectChanges(git, projectRoot(ctx));
    }
    if (!repos) return { decision: 'allow' };
    const top = repos[0].root;
    const { files, present, hash } = summarise(repos);
    if (files.length === 0) {
      if (state.blocks > 0 || state.signature) saveState(ctx, { lastPassHash: state.lastPassHash, signature: null, blocks: 0 }, opts.stateFile);
      return { decision: 'allow' };
    }

    /** @type {string[]} */
    const failures = [];
    /** @type {string[]} */
    const reasons = [];
    /** @type {unknown[]} */
    const checks = [];
    /** @type {string[]} */
    const skipped = [];

    for (const v of opts.repo ? [] : branchViolations(git, repos)) {
      failures.push(`branch-rule:${v}`);
      reasons.push(`Branch rule: ${v}`);
    }

    if (state.lastPassHash === hash) {
      checks.push({ name: 'definition-of-done', skipped: 'unchanged since last passing run' });
    } else {
      const pieces = selectPieces(ctx.getPieces(), { event, changedFiles: present }).filter((p) => p.check);
      const gate = await runChecks(pieces, present, { root: top, timeoutMs: ctx.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS, deadline: ctx.deadline });
      skipped.push(...gate.skipped.map((s) => `${s.pieceId} (\`${s.command}\` in ${slash(relative(top, s.dir)) || '.'})`));
      for (const r of gate.results) {
        const dir = slash(relative(top, r.dir)) || '.';
        checks.push({ name: r.pieceId, command: r.command, dir, exitCode: r.exitCode, durationMs: r.durationMs, timedOut: r.timedOut });
        if (r.exitCode === 0) continue;
        failures.push(`check:${r.pieceId}:${dir}`);
        const why = r.timedOut ? 'timed out' : `exited with code ${r.exitCode}`;
        reasons.push(`Check failed (${r.pieceId}): \`${r.command}\` in ${dir} ${why}.\n${tail(r.output, OUTPUT_LINES)}`);
      }
    }

    const incomplete = skipped.length > 0
      ? `Definition of Done incomplete: the hook deadline was reached before these checks finished: ${skipped.join(', ')}. They run again next time; run them by hand if this repeats.`
      : undefined;
    if (failures.length === 0) {
      if (incomplete) {
        if (state.blocks > 0 || state.signature) saveState(ctx, { lastPassHash: state.lastPassHash, signature: null, blocks: 0 }, opts.stateFile);
        return { decision: 'allow', checks, escalation: incomplete, systemMessage: incomplete };
      }
      saveState(ctx, { lastPassHash: hash, signature: null, blocks: 0 }, opts.stateFile);
      return { decision: 'allow', checks };
    }

    // A pull request has no stop_hook_active: identical means the same failures on the same content.
    const signature = createHash('sha256').update([...failures].sort().join('\n') + (opts.repo ? `\n${hash}` : '')).digest('hex');
    const prior = state.signature === signature ? state.blocks : 0;
    if ((opts.repo || ctx.data.stopHookActive === true) && prior >= MAX_DOD_ATTEMPTS) {
      saveState(ctx, { lastPassHash: state.lastPassHash, signature: null, blocks: 0 }, opts.stateFile);
      const reason = `Definition of Done still failing after ${MAX_DOD_ATTEMPTS} blocked attempts — stop and ${ctx.escalateTo ?? DEFAULT_ESCALATE_TO}`;
      return { decision: 'allow', checks, escalation: reason, systemMessage: reason };
    }
    saveState(ctx, { lastPassHash: state.lastPassHash, signature, blocks: prior + 1 }, opts.stateFile);
    return {
      decision: 'block',
      reason: `Definition of Done is not met:\n\n${reasons.join('\n\n')}\n\n${opts.repo ? 'Fix these and push again.' : 'Fix these and stop again.'}${incomplete ? `\n\n${incomplete}` : ''}`,
      checks,
      ...(incomplete && { escalation: incomplete }),
    };
  } catch (err) {
    return { decision: 'allow', escalation: `Definition of Done skipped: ${err instanceof Error ? err.message : err}` };
  }
}
