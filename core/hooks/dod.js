import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { repoName } from '../log.js';
import { resolveProjectDir, runChecks, whyLine } from '../gates/index.js';
import { matchFiles, selectPieces } from '../loader/index.js';
import { protectedBranches, trailerKey } from './config.js';
import { DEFAULT_CHECK_TIMEOUT_MS } from './limits.js';
import { projectRoot, readJson, stateDirOf, writeJsonAtomic } from '../state.js';
import { runningAgents } from './agents.js';
import { hasBaseline, sessionFileEntries, sessionHeads, sessionRemotes, sessionStart } from './session-files.js';

/**
 * Definition-of-Done gate for `task.closing`: detect changes across the top repo and its
 * initialised submodules, run the checks of matching pieces, enforce the branch rule, and
 * guard against endless blocking.
 *
 * @typedef {(args: string[], cwd: string, input?: string) => string} GitRunner Runs git (optionally feeding `input` on stdin) and returns stdout; throws on failure.
 *
 * @typedef {object} RepoChanges
 * @property {string} prefix Submodule path relative to the top repo ('' for the top repo).
 * @property {string} root Absolute repo root.
 * @property {string[]} files Changed files relative to the repo root.
 * @property {string|undefined} branch Current branch (undefined when detached).
 *
 * @typedef {object} DodOutcome
 * @property {'allow'|'block'|'deferred'} decision `deferred`: allowed, but checks failed in files a still-running subagent is editing (advisory `systemMessage`).
 * @property {string} [reason]
 * @property {unknown[]} [checks]
 * @property {string} [escalation]
 * @property {string[]} [repos] Names of the repos holding the files the gate looked at.
 * @property {string} [systemMessage] Shown to the user when the gate gives up or could not finish.
 */

/** Identical consecutive blocks after which the next identical failure is allowed with an escalation
 * (with stop_hook_active on Stop; for a pull request, per PR content). */
export const MAX_DOD_ATTEMPTS = 3;
const OUTPUT_LINES = 40;
const DEFAULT_ESCALATE_TO = 'ask the human owner';

/** Upper bound on one git call, so a hung git cannot stall a hook. */
const GIT_TIMEOUT_MS = 30_000;

/** @type {GitRunner} */
export const defaultGit = (args, cwd, input) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: GIT_TIMEOUT_MS, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, ...(input !== undefined && { input }) });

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

/** Text after the first `n` space-separated fields of `s`. */
function afterFields(/** @type {string} */ s, /** @type {number} */ n) {
  let at = 0;
  for (let k = 0; k < n; k += 1) at = s.indexOf(' ', at) + 1;
  return s.slice(at);
}

/** Fields before the path, per `status --porcelain=v2` entry type. */
const V2_FIELDS = /** @type {Record<string, number>} */ ({ 1: 8, 2: 9, u: 10, '?': 1 });

/**
 * Parse `status --porcelain=v2 --branch -z`: HEAD commit, branch, and the changed paths.
 * @param {string} out
 * @returns {{head: string, branch: string|undefined, files: string[]}}
 */
export function parseStatusV2(out) {
  const parts = out.split('\0');
  let head = '';
  /** @type {string|undefined} */
  let branch;
  /** @type {string[]} */
  const files = [];
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i];
    if (!entry) continue;
    if (entry.startsWith('# branch.oid ')) {
      const v = entry.slice('# branch.oid '.length);
      head = v === '(initial)' ? '' : v;
    } else if (entry.startsWith('# branch.head ')) {
      const v = entry.slice('# branch.head '.length);
      branch = v === '(detached)' ? undefined : v;
    } else if (V2_FIELDS[entry[0]] !== undefined) {
      files.push(afterFields(entry, V2_FIELDS[entry[0]]));
      if (entry[0] === '2') i += 1; // skip the original path of a rename or copy
    }
  }
  return { head, branch, files };
}

/**
 * One repo's cheap state from a single `git status --porcelain=v2 --branch` call.
 * @typedef {{prefix: string, root: string, status: string, head: string, branch: string|undefined, files: string[], submodulePaths: Set<string>}} RepoScan
 */

/**
 * Submodule paths declared in `<root>/.gitmodules` (no git call when there is none).
 * @param {GitRunner} git @param {string} root @returns {string[]}
 */
function declaredSubmodules(git, root) {
  if (!existsSync(join(root, '.gitmodules'))) return [];
  try {
    return git(['config', '--file', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$'], root)
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/^\S+\s+/, ''))
      .filter(Boolean)
      .map(slash);
  } catch {
    return []; // no path entries
  }
}

/**
 * Cheap scan of the top repo (the one holding `cwd`) and each initialised submodule, recursively:
 * one `rev-parse --show-toplevel`, one `config` per repo that has a .gitmodules, and one `status`
 * per repo. (`git submodule status` and `submodule foreach` spawn per submodule and are far slower.)
 * @param {GitRunner} git
 * @param {string} cwd
 * @returns {RepoScan[]|null} null when `cwd` is not in a git repository.
 */
export function scanRepos(git, cwd) {
  let top;
  try {
    top = resolve(git(['rev-parse', '--show-toplevel'], cwd).trim());
  } catch {
    return null;
  }
  /** @type {RepoScan[]} */
  const repos = [];
  const visit = (/** @type {string} */ root, /** @type {string} */ prefix) => {
    const subs = declaredSubmodules(git, root);
    // Submodules are scanned on their own, so the parent's status ignores them.
    const status = git(['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', '--ignore-submodules=all'], root);
    repos.push({ prefix, root, status, ...parseStatusV2(status), submodulePaths: new Set(subs) });
    for (const sub of subs) {
      const subRoot = resolve(root, sub);
      if (existsSync(join(subRoot, '.git'))) visit(subRoot, prefix ? `${prefix}/${sub}` : sub);
    }
  };
  visit(top, '');
  return repos;
}

/**
 * Fingerprint of the scanned state: each repo's status (with its HEAD commit), plus the mtime and
 * size of every file the status lists. Equal fingerprints mean nothing changed since the last run,
 * without hashing any file content.
 * @param {RepoScan[]} scans
 * @returns {string}
 */
export function fingerprint(scans) {
  const h = createHash('sha256');
  for (const s of scans) {
    h.update(`${s.prefix}\0${s.status}\0`);
    for (const f of s.files) {
      try {
        const st = statSync(resolve(s.root, f));
        h.update(`${f}\0${st.mtimeMs}\0${st.size}\0`);
      } catch {
        h.update(`${f}\0gone\0`);
      }
    }
  }
  return h.digest('hex');
}

/**
 * Full change list for one scanned repo: its status files plus the branch diff against its base.
 * @param {GitRunner} git
 * @param {RepoScan} scan
 * @returns {RepoChanges}
 */
function collectRepo(git, { root, prefix, files: changed, branch, submodulePaths }) {
  const files = new Set(changed);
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
 * @param {RepoScan[]|null} [scans] A scan already made (else one is made).
 * @returns {RepoChanges[]|null} null when `cwd` is not in a git repository.
 */
export function collectChanges(git, cwd, scans = scanRepos(git, cwd)) {
  return scans ? scans.map((s) => collectRepo(git, s)) : null;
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

/**
 * Loop-guard state file of one subagent: `dod-agent-<id>.json`, the id reduced to filename-safe
 * characters (with a hash of the original when that changed it, so distinct ids stay distinct).
 * @param {string} agentId
 */
export function agentStateFile(agentId) {
  const safe = agentId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
  const tag = safe === agentId ? '' : `-${createHash('sha256').update(agentId).digest('hex').slice(0, 8)}`;
  return `dod-agent-${safe}${tag}.json`;
}

/** @param {import('./handlers.js').HandlerContext} ctx */
const dodFile = (ctx, name = 'dod.json') => join(stateDirOf(ctx), name);

/**
 * `passFingerprint` is the cheap fingerprint of the last run that allowed cleanly (`passEmpty`:
 * it had no changed files); an equal fingerprint next time skips the full scan.
 * `packages` is the per-package pass cache used when the gate is scoped to a session: key
 * `<package dir relative to the top repo>\0<check id>`, value the sha256 of that package's changed-file
 * contents plus the check.
 * @typedef {{lastPassHash?: string, signature?: string|null, blocks: number, passFingerprint?: string, passEmpty?: boolean, packages?: Record<string, string>}} DodState
 */

/** @param {import('./handlers.js').HandlerContext} ctx @param {string} [name] @returns {DodState} */
function loadState(ctx, name) {
  const raw = readJson(dodFile(ctx, name), null);
  if (!raw || typeof raw !== 'object') return { blocks: 0 };
  return {
    lastPassHash: typeof raw.lastPassHash === 'string' ? raw.lastPassHash : undefined,
    signature: typeof raw.signature === 'string' ? raw.signature : null,
    blocks: Number.isInteger(raw.blocks) ? raw.blocks : 0,
    ...(typeof raw.passFingerprint === 'string' && { passFingerprint: raw.passFingerprint, passEmpty: raw.passEmpty === true }),
    ...(raw.packages && typeof raw.packages === 'object' && !Array.isArray(raw.packages) && { packages: Object.fromEntries(Object.entries(raw.packages).filter(([, v]) => typeof v === 'string')) }),
  };
}

/** @param {import('./handlers.js').HandlerContext} ctx @param {object} state @param {string} [name] */
function saveState(ctx, state, name) {
  writeJsonAtomic(dodFile(ctx, name), state);
}


const MAX_PACKAGE_ENTRIES = 200;
const sameFile = (/** @type {string} */ p) => (process.platform === 'win32' ? p.toLowerCase() : p);

/**
 * Narrow the changed files to the session's own. A repo keeps only the files the session touched, so
 * the branch rule also only looks at repos the session worked in.
 * @param {RepoChanges[]} repos @param {string[]} session Absolute paths.
 * @returns {RepoChanges[]}
 */
function scopeToSession(repos, session) {
  const mine = new Set(session.map((f) => sameFile(slash(f))));
  return repos.map((r) => ({ ...r, files: r.files.filter((f) => mine.has(sameFile(slash(resolve(r.root, f))))) }));
}

/**
 * Check units of a scoped run: a piece's changed files grouped by package (a piece with no `paths`
 * is one repo-wide unit), each with the cache key and content hash that decide whether it re-runs.
 * @param {import('../loader/index.js').Piece[]} pieces
 * @param {string[]} present Present changed files relative to the top repo.
 * @param {string} top Absolute top repo root.
 * @returns {Array<{piece: import('../loader/index.js').Piece, pkg: string, files: string[], key: string, hash: string}>}
 */
function checkUnits(pieces, present, top) {
  const units = [];
  for (const piece of pieces) {
    /** @type {Map<string, string[]>} */
    const groups = new Map();
    if (piece.paths.length === 0) {
      groups.set('.', present);
    } else {
      for (const rel of matchFiles(piece, present)) {
        const dir = resolveProjectDir(resolve(top, rel), top);
        if (dir === null) continue; // a file outside any package has nothing to run the check in
        const pkg = slash(relative(top, dir)) || '.';
        groups.set(pkg, [...(groups.get(pkg) ?? []), rel]);
      }
    }
    for (const [pkg, files] of groups) {
      const h = createHash('sha256').update(`${piece.id}\0${piece.check}\0`);
      for (const f of [...files].sort()) {
        try {
          h.update(`${f}\0${createHash('sha256').update(readFileSync(resolve(top, f))).digest('hex')}\0`);
        } catch {
          h.update(`${f}\0gone\0`);
        }
      }
      units.push({ piece, pkg, files, key: `${pkg}\0${piece.id}`, hash: h.digest('hex') });
    }
  }
  return units;
}

/** Commits on a protected branch that are not on origin, per repo. @returns {string[]} violation messages */
function branchViolations(/** @type {GitRunner} */ git, /** @type {RepoChanges[]} */ repos, /** @type {string[]} */ protectedNames) {
  const out = [];
  for (const repo of repos) {
    if (repo.files.length === 0 || !repo.branch || !protectedNames.includes(repo.branch)) continue;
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

const TICKET_VALUE = /^[A-Z][A-Z0-9]+-\d+$/;

/**
 * Commits the session made that lack a ticket trailer. For each scanned repo whose HEAD moved since the
 * session baseline, one `git log --no-merges` reads each commit's trailers, committer time, author email and committer email.
 * The range is "reachable from HEAD but not from the baseline HEAD or the remote-tracking tips snapshotted
 * at the baseline" (fed via --stdin), so it works when the baseline is no longer an ancestor (rebase, branch
 * switch) and a commit the session pushed before Stop is still seen: it was not on a remote at the start.
 * Commits that arrived during the session from a remote (`pull`, `merge origin/x`) are not in that snapshot,
 * so they are dropped by person instead: only commits both authored and committed by `git config user.email`
 * count (a GitHub web squash commit has a noreply committer). Commits committed before the session started
 * are dropped too (committer time, so a backdated `--date` cannot hide a commit): that covers a checkout of a
 * branch whose local-only commits are older. A rebase refreshes committer time, so the range is the symmetric
 * `baseline...HEAD` with `--cherry-pick --right-only`, which drops a rebased copy of a commit that existed
 * at the baseline (same patch). Without a remote snapshot
 * (older baseline) or a configured user.email, the range falls back to `HEAD --not --remotes <baseline>`.
 * A commit needs `<key>: <PROJECT>-<n>`; merges are exempt.
 * A repo with no baseline, no new commits, or a failing git call is skipped (fail open).
 * @param {GitRunner} git @param {RepoScan[]} scans @param {Record<string, string>} heads Baseline HEAD per repo root.
 * @param {string} key Trailer key. @param {number} [started] Session start, ms (no time filter when absent).
 * @param {Record<string, string[]>} [remotes] Remote-tracking tips per repo root at the baseline.
 * @returns {string[]} One line per offending commit.
 */
function trailerViolations(git, scans, heads, key, started, remotes = {}) {
  /** @type {string[]} */
  const out = [];
  const since = typeof started === 'number' ? Math.floor(started / 1000) : undefined;
  const format = `--format=%h%x1f%ct%x1f%ae%x1f%ce%x1f%s%x1f%(trailers:key=${key},valueonly,unfold)%x1e`;
  for (const s of scans) {
    const from = heads[slash(s.root)];
    if (!from || !s.head || from === s.head) continue;
    const tips = remotes[slash(s.root)];
    let log;
    let me = '';
    try {
      if (tips) {
        try {
          me = git(['config', 'user.email'], s.root).trim().toLowerCase();
        } catch {
          me = '';
        }
      }
      log = me
        ? git(['log', '--no-merges', '--cherry-pick', '--right-only', format, `${from}...HEAD`, '--stdin'], s.root, [...new Set(tips)].map((t) => `^${t}`).join('\n') + '\n')
        : git(['log', '--no-merges', '--cherry-pick', '--right-only', format, `${from}...HEAD`, '--not', '--remotes'], s.root);
    } catch {
      continue;
    }
    for (const rec of log.split('\x1e')) {
      const [sha, at = '', email = '', cemail = '', subject = '', values = ''] = rec.replace(/^\s+/, '').split('\x1f');
      if (!sha) continue;
      if (since !== undefined && Number(at) < since) continue;
      if (me && (email.trim().toLowerCase() !== me || cemail.trim().toLowerCase() !== me)) continue;
      if (values.split(/\r?\n/).some((v) => TICKET_VALUE.test(v.trim()))) continue;
      out.push(`${s.prefix ? `${s.prefix}: ` : ''}${sha.trim()} ${subject.trim()}`);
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
  /** @type {string[]} */
  const touched = [];
  const result = await runDodGate(ctx, opts, touched);
  const repos = [...new Set(touched)];
  return repos.length > 0 ? { ...result, repos } : result;
}

/**
 * @param {import('./handlers.js').HandlerContext & {git?: GitRunner, checkTimeoutMs?: number}} ctx
 * @param {{event?: string, stateFile?: string, repo?: {dir: string, files: string[]}}} opts
 * @param {string[]} touched Filled with the name of every repo that had files to gate.
 * @returns {Promise<DodOutcome>}
 */
async function runDodGate(ctx, opts, touched) {
  if (opts.repo) return runDodCore(ctx, opts, [], false, touched);
  const entries = sessionFileEntries(ctx);
  const agentId = typeof ctx.data?.agentId === 'string' && ctx.data.agentId ? ctx.data.agentId : undefined;
  if (agentId) {
    // SubagentStop: gate only the files this subagent edited; a block goes back to the subagent.
    // It has its own loop-guard state (`dod-agent-<id>.json`) so it never shares a counter with the main
    // agent or another subagent. The file is dropped once the agent is no longer being blocked.
    const mine = entries.filter((e) => e.agentId === agentId).map((e) => e.file);
    const stateFile = agentStateFile(agentId);
    const result = mine.length === 0 ? { decision: 'allow' } : await runDodCore(ctx, { ...opts, stateFile }, mine, true, touched);
    if (result.decision !== 'block') rmSync(dodFile(ctx, stateFile), { force: true });
    return result;
  }
  // Stop: files a still-running subagent last edited are not this agent's to fix. They are checked
  // for information only; the agent's own files (and files of finished subagents) block as before.
  const running = runningAgents(ctx);
  const own = entries.filter((e) => !(e.agentId && running.has(e.agentId))).map((e) => e.file);
  const away = entries.filter((e) => e.agentId && running.has(e.agentId));
  // A baseline means the session is tracked even with no edits: a chat-only session gates nothing
  // rather than other sessions' dirty files. The whole tree is only for a session with no id or baseline.
  const result = await runDodCore(ctx, opts, own, entries.length > 0 || hasBaseline(ctx), touched);
  if (away.length === 0 || result.decision === 'block') return result;
  const advice = await adviseDeferred(ctx, opts, away);
  if (!advice) return result;
  return { ...result, decision: 'deferred', systemMessage: [result.systemMessage, advice.message].filter(Boolean).join('\n'), checks: [...(result.checks ?? []), ...advice.checks], escalation: undefined };
}

/**
 * Run the checks for files a still-running subagent edited, without caching or blocking.
 * @param {import('./handlers.js').HandlerContext & {git?: GitRunner, checkTimeoutMs?: number}} ctx
 * @param {{event?: string}} opts
 * @param {Array<{file: string, agentId?: string, agentType?: string}>} away
 * @returns {Promise<{message: string, checks: unknown[]}|undefined>} undefined when nothing failed.
 */
async function adviseDeferred(ctx, opts, away) {
  try {
    const git = ctx.git ?? defaultGit;
    const scans = ctx.scans && projectRoot(ctx) === ctx.cwd ? ctx.scans : scanRepos(git, projectRoot(ctx));
    const repos = scans ? collectChanges(git, projectRoot(ctx), scans) : null;
    if (!repos) return undefined;
    const scoped = scopeToSession(repos, away.map((e) => e.file));
    const { present } = summarise(scoped);
    if (present.length === 0) return undefined;
    const top = scoped[0].root;
    const pieces = selectPieces(ctx.getPieces(), { event: opts.event ?? 'task.closing', changedFiles: present }).filter((p) => p.check);
    const gate = await runChecks(pieces, present, { root: top, timeoutMs: ctx.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS, deadline: ctx.deadline });
    const who = [...new Set(away.map((e) => e.agentType ?? e.agentId))].join(', ');
    /** @type {string[]} */
    const lines = [];
    /** @type {unknown[]} */
    const checks = [];
    for (const r of gate.results) {
      const dir = slash(relative(top, r.dir)) || '.';
      checks.push({ name: r.pieceId, command: r.command, dir, exitCode: r.exitCode, durationMs: r.durationMs, timedOut: r.timedOut, deferred: r.exitCode !== 0 });
      if (r.exitCode !== 0) lines.push(`Check failed (${r.pieceId}): \`${r.command}\` in ${dir} ${r.timedOut ? 'timed out' : `exited with code ${r.exitCode}`}.\n${tail(r.output, OUTPUT_LINES)}${whyLine(r)}`);
    }
    if (lines.length === 0) return undefined;
    return { message: `Definition of Done: not blocking, a background subagent (${who}) is still editing the failing files; its own stop will gate them.\n\n${lines.join('\n\n')}`, checks };
  } catch {
    return undefined;
  }
}

/**
 * @param {import('./handlers.js').HandlerContext & {git?: GitRunner, escalateTo?: string, checkTimeoutMs?: number}} ctx
 * @param {{event?: string, stateFile?: string, repo?: {dir: string, files: string[]}}} opts
 * @param {string[]} session Absolute paths the gate is scoped to (empty with `tracked`: nothing of this agent's own).
 * @param {boolean} tracked Whether the session is tracked (has edits or a baseline); otherwise the whole changed tree is gated.
 * @param {string[]} touched Filled with the name of every repo that had files to gate.
 * @returns {Promise<DodOutcome>}
 */
async function runDodCore(ctx, opts, session, tracked, touched) {
  const git = ctx.git ?? defaultGit;
  const event = opts.event ?? 'task.closing';
  const state = loadState(ctx, opts.stateFile);
  try {
    /** @type {RepoChanges[]|null} */
    let repos;
    /** @type {string|undefined} */
    let fp;
    /** @type {RepoScan[]|null|undefined} */
    let scans;
    // Session scoping: only this session's own files are gated. A session with neither edits nor a
    // baseline (hook installed mid-session, no session id) gets the whole changed tree. Not used for a PR.
    const scoped = !opts.repo && tracked;
    if (opts.repo) {
      const root = resolve(git(['rev-parse', '--show-toplevel'], opts.repo.dir).trim());
      repos = [{ prefix: '', root, files: opts.repo.files.map(slash), branch: undefined }];
    } else {
      // Cheap first: HEAD and status per repo. Unchanged since a clean run means nothing to do,
      // which is every chat-only turn.
      // Stop already scanned for session attribution: reuse that scan when it covers the same root.
      scans = ctx.scans ?? scanRepos(git, projectRoot(ctx));
      if (!scans) return { decision: 'allow' };
      fp = fingerprint(scans);
      if (scoped) fp = createHash('sha256').update(`${fp}\0${session.join('\0')}`).digest('hex');
      if (state.passFingerprint === fp) {
        return state.passEmpty ? { decision: 'allow' } : { decision: 'allow', checks: [{ name: 'definition-of-done', skipped: 'unchanged since last passing run' }] };
      }
      repos = collectChanges(git, projectRoot(ctx), scans);
      if (repos && scoped) repos = scopeToSession(repos, session);
    }
    if (!repos) return { decision: 'allow' };
    const top = repos[0].root;
    const { files, present, hash } = summarise(repos);
    touched.push(...repos.filter((r) => r.files.length > 0).map((r) => repoName(r.root)));
    // Commits the session made need a ticket trailer. Checked before the empty-tree exit: a commit leaves a clean tree.
    const unticketed = opts.repo || !scans || ctx.data?.agentId ? [] : trailerViolations(git, scans, sessionHeads(ctx), trailerKey(ctx), sessionStart(ctx), sessionRemotes(ctx));
    if (files.length === 0 && unticketed.length === 0) {
      if (state.blocks > 0 || state.signature || fp) saveState(ctx, { lastPassHash: state.lastPassHash, signature: null, blocks: 0, ...(fp && { passFingerprint: fp, passEmpty: true }), ...(state.packages && { packages: state.packages }) }, opts.stateFile);
      return { decision: 'allow' };
    }

    /** @type {Record<string, string>} */
    const packages = { ...state.packages };
    /** Save state, always carrying the per-package pass cache forward. @param {object} next */
    const persist = (next) => saveState(ctx, { ...next, ...(Object.keys(packages).length > 0 && { packages }) }, opts.stateFile);

    /** @type {string[]} */
    const failures = [];
    /** @type {string[]} */
    const reasons = [];
    /** @type {unknown[]} */
    const checks = [];
    /** @type {string[]} */
    const skipped = [];

    for (const v of opts.repo ? [] : branchViolations(git, repos, protectedBranches(ctx))) {
      failures.push(`branch-rule:${v}`);
      reasons.push(`Branch rule: ${v}`);
    }

    if (unticketed.length > 0) {
      failures.push(`trailer:${unticketed.join('|')}`);
      reasons.push(`Commit trailer: ${unticketed.length === 1 ? 'this commit lacks' : 'these commits lack'} a \`${trailerKey(ctx)}: <PROJECT>-<n>\` trailer. Add it (for example \`git commit --amend\` or a reword) and stop again. If a flagged commit is not HEAD or is already pushed, reword it with \`git rebase -i\`, then \`git push --force-with-lease\` to the feature branch.\n${unticketed.map((u) => `  ${u}`).join('\n')}`);
    }

    if (scoped) {
      // Per package and check: only units whose content hash changed since their last pass run.
      const units = checkUnits(selectPieces(ctx.getPieces(), { event, changedFiles: present }).filter((p) => p.check), present, top);
      const stale = units.filter((u) => packages[u.key] !== u.hash);
      if (units.length === 0) checks.push({ name: 'definition-of-done', skipped: 'no practice with a check applies to the changed files' });
      else if (stale.length < units.length) checks.push({ name: 'definition-of-done', skipped: 'unchanged since last passing run' });
      for (const u of stale) {
        const gate = await runChecks([u.piece], u.files, { root: top, timeoutMs: ctx.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS, deadline: ctx.deadline });
        skipped.push(...gate.skipped.map((x) => `${x.pieceId} (\`${x.command}\` in ${slash(relative(top, x.dir)) || '.'})`));
        let failed = false;
        for (const r of gate.results) {
          const dir = slash(relative(top, r.dir)) || '.';
          checks.push({ name: r.pieceId, command: r.command, dir, exitCode: r.exitCode, durationMs: r.durationMs, timedOut: r.timedOut });
          if (r.exitCode === 0) continue;
          failed = true;
          failures.push(`check:${r.pieceId}:${dir}`);
          const why = r.timedOut ? 'timed out' : `exited with code ${r.exitCode}`;
          reasons.push(`Check failed (${r.pieceId}): \`${r.command}\` in ${dir} ${why}.\n${tail(r.output, OUTPUT_LINES)}${whyLine(r)}`);
        }
        if (!failed && gate.skipped.length === 0) {
          delete packages[u.key]; // re-insert so the newest passes are last when the cache is capped
          packages[u.key] = u.hash;
        }
      }
      for (const k of Object.keys(packages).slice(0, Math.max(0, Object.keys(packages).length - MAX_PACKAGE_ENTRIES))) delete packages[k];
    } else if (state.lastPassHash === hash) {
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
        reasons.push(`Check failed (${r.pieceId}): \`${r.command}\` in ${dir} ${why}.\n${tail(r.output, OUTPUT_LINES)}${whyLine(r)}`);
      }
    }

    const incomplete = skipped.length > 0
      ? `Definition of Done incomplete: the hook deadline was reached before these checks finished: ${skipped.join(', ')}. They run again next time; run them by hand if this repeats.`
      : undefined;
    if (failures.length === 0) {
      if (incomplete) {
        if (scoped || state.blocks > 0 || state.signature) persist({ lastPassHash: state.lastPassHash, signature: null, blocks: 0 });
        return { decision: 'allow', checks, escalation: incomplete, systemMessage: incomplete };
      }
      persist({ lastPassHash: scoped ? state.lastPassHash : hash, signature: null, blocks: 0, ...(fp && { passFingerprint: fp, passEmpty: false }) });
      return { decision: 'allow', checks };
    }

    // A pull request has no stop_hook_active: identical means the same failures on the same content.
    const signature = createHash('sha256').update([...failures].sort().join('\n') + (opts.repo ? `\n${hash}` : '')).digest('hex');
    const prior = state.signature === signature ? state.blocks : 0;
    if ((opts.repo || ctx.data.stopHookActive === true) && prior >= MAX_DOD_ATTEMPTS) {
      persist({ lastPassHash: state.lastPassHash, signature: null, blocks: 0 });
      const reason = `Definition of Done still failing after ${MAX_DOD_ATTEMPTS} blocked attempts — stop and ${ctx.escalateTo ?? DEFAULT_ESCALATE_TO}`;
      return { decision: 'allow', checks, escalation: reason, systemMessage: reason };
    }
    persist({ lastPassHash: state.lastPassHash, signature, blocks: prior + 1 });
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
