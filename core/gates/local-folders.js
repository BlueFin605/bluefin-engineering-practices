import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Local folder check: reports what merged pull requests left behind in the main folder, its linked worktrees and
// its initialised submodules. Run as `node {core}/gates/local-folders.js`. It reports only: its one side effect is a
// `git fetch`, and it never moves a branch or removes anything. Exit 0 = tidy or skipped, 1 = something to report.
// A fault in the main repository skips the check; a submodule that cannot be read is reported as such.

const GIT_TIMEOUT_MS = 15_000;
const FETCH_TIMEOUT_MS = 10_000;
/** A repository fetched this recently is not fetched again. */
const FETCH_TTL_MS = 10 * 60 * 1000;
const MAX_NAMES = 3;
/** The report shares the session's limited context with the practices themselves, so it stays short. */
const MAX_SUBMODULES = 5;

/** @typedef {{path: string, head: string, prunable: boolean}} Worktree */

/**
 * Run git without prompts or optional locks. Rejects on a non-zero exit or a timeout.
 * @param {string[]} args @param {string} cwd @param {number} [timeout]
 * @returns {Promise<string>} Trimmed stdout.
 */
const git = (args, cwd, timeout = GIT_TIMEOUT_MS) =>
  new Promise((resolve, reject) => {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_OPTIONAL_LOCKS: '0' };
    execFile('git', args, { cwd, env, timeout, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout.trim())));
  });

const lines = (/** @type {string} */ text) => text.split(/\r?\n/).filter(Boolean);
/** The last line: execFile puts "Command failed" first and what git said after it. */
const reason = (/** @type {unknown} */ err) => (err instanceof Error ? err.message : String(err)).trim().split(/\r?\n/).slice(-1)[0];
const plural = (/** @type {number} */ n, /** @type {string} */ word) => `${n} ${word}${n === 1 ? '' : word.endsWith('h') ? 'es' : 's'}`;
const named = (/** @type {string[]} */ names) => names.slice(0, MAX_NAMES).join(', ') + (names.length > MAX_NAMES ? ` (+${names.length - MAX_NAMES} more)` : '');

/** @param {string} cwd @returns {Promise<Worktree[]>} The main worktree first. */
async function worktrees(cwd) {
  const blocks = (await git(['worktree', 'list', '--porcelain'], cwd)).split(/\r?\n\r?\n/);
  return blocks.map((b) => ({ path: /^worktree (.*)$/m.exec(b)?.[1] ?? '', head: /^HEAD (.*)$/m.exec(b)?.[1] ?? '', prunable: /^prunable/m.test(b) }));
}

/** @param {string} dir @returns {Promise<string>} The default branch name of origin. */
async function defaultBranch(dir) {
  const head = await git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], dir).catch(() => '');
  if (head) return head.replace(/^origin\//, '');
  for (const name of ['master', 'main']) {
    if (await git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${name}`], dir).catch(() => '')) return name;
  }
  throw new Error('the default branch of origin is unknown');
}

/** @param {string} dir @returns {Promise<boolean>} false when origin could not be reached. A failed fetch leaves FETCH_HEAD empty. */
async function refresh(dir) {
  const mark = await git(['rev-parse', '--path-format=absolute', '--git-path', 'FETCH_HEAD'], dir);
  const last = statSync(mark, { throwIfNoEntry: false });
  if (last && last.size > 0 && Date.now() - last.mtimeMs < FETCH_TTL_MS) return true;
  return git(['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'fetch', '--quiet', '--no-prune', '--no-recurse-submodules', 'origin'], dir, FETCH_TIMEOUT_MS).then(() => true, () => false);
}

/**
 * The facts about one repository.
 * @param {string} dir Its main folder.
 */
async function survey(dir) {
  await git(['remote', 'get-url', 'origin'], dir);
  const fetched = await refresh(dir);
  const base = await defaultBranch(dir);
  const remote = `refs/remotes/origin/${base}`;
  const format = '--format=%(refname:short) %(objectname)';
  const [trees, current, all, mergedRefs, unpublished] = await Promise.all([
    worktrees(dir),
    git(['symbolic-ref', '--short', '--quiet', 'HEAD'], dir).catch(() => ''),
    git(['for-each-ref', 'refs/heads', '--format=%(refname:short) %(objectname) %(worktreepath)'], dir),
    git(['for-each-ref', 'refs/heads', `--merged=${remote}`, format], dir),
    git(['rev-list', '--branches', '--not', '--remotes'], dir),
  ]);
  const linked = trees.slice(1);
  const live = linked.filter((t) => !t.prunable);
  const branches = lines(all).map((l) => {
    const [name, sha, ...path] = l.split(' ');
    return { name, sha, path: path.join(' ') };
  });
  const merged = new Set(lines(mergedRefs).map((l) => l.split(' ')[0]));
  const local = new Set(lines(unpublished));
  const inUse = new Set(live.map((t) => t.path));

  /** @type {string[]} */
  const mergedTrees = [];
  if (live.length > 0) {
    // A worktree that was only just cut also sits on a commit of the default branch. Its commit is then on the
    // first-parent line, which the commits of a branch merged with a merge commit never are.
    const [line, history] = await Promise.all([git(['rev-list', '--first-parent', remote], dir), git(['rev-list', remote], dir)]);
    const trunk = new Set(lines(line));
    const reachable = new Set(lines(history));
    for (const t of live.filter((w) => reachable.has(w.head) && !trunk.has(w.head))) {
      const changes = await git(['status', '--porcelain'], t.path).catch(() => null);
      mergedTrees.push(changes === null ? `${t.path} (status unknown)` : changes ? `${t.path} (has changes)` : t.path);
    }
  }
  return {
    base,
    current,
    fetched,
    behind: branches.some((b) => b.name === base) ? Number(await git(['rev-list', '--count', `refs/heads/${base}..${remote}`], dir)) : 0,
    mergedTrees,
    // A branch that was only just created, with no worktree, counts as merged too: it holds nothing of its own.
    mergedBranches: branches.filter((b) => merged.has(b.name) && b.name !== base && b.name !== current && !inUse.has(b.path)).map((b) => b.name),
    prunable: linked.filter((t) => t.prunable).map((t) => t.path),
    unpublished: branches.filter((b) => local.has(b.sha)).map((b) => b.name),
  };
}

/**
 * One line on a submodule (null when it is tidy), and whether its origin could be reached.
 * @param {string} root @param {string} path @param {string|undefined} pin The commit the default branch of the parent records.
 * @returns {Promise<{path: string, line: string|null, fetched: boolean}>}
 */
async function submoduleLine(root, path, pin) {
  const dir = join(root, path);
  try {
    const s = await survey(dir);
    const head = await git(['rev-parse', 'HEAD'], dir);
    /** @type {string[]} */
    const parts = [];
    if (pin && head !== pin) {
      const counts = await git(['rev-list', '--left-right', '--count', `${pin}...HEAD`], dir).catch(() => '');
      const [behind, ahead] = counts.split(/\s+/).map(Number);
      const how = [behind > 0 && `${plural(behind, 'commit')} behind`, ahead > 0 && `${plural(ahead, 'commit')} ahead of`].filter(Boolean).join(' and ');
      parts.push(how ? `${how} its pin` : 'not at its pin');
    }
    if (s.current && s.current !== s.base) parts.push(`on ${s.current}, not ${s.base}`);
    if (s.mergedTrees.length) parts.push(plural(s.mergedTrees.length, 'merged worktree'));
    if (s.mergedBranches.length) parts.push(plural(s.mergedBranches.length, 'merged branch'));
    if (s.prunable.length) parts.push(plural(s.prunable.length, 'prunable worktree'));
    if (s.unpublished.length) parts.push(`commits on no remote: ${named(s.unpublished)}`);
    return { path, line: parts.length ? `- submodule ${path}: ${parts.join('; ')}` : null, fetched: s.fetched };
  } catch (err) {
    return { path, line: `- submodule ${path}: could not be checked (${reason(err)})`, fetched: true };
  }
}

/**
 * The submodule lines to show. Out-of-date files matter more than old branches, so submodules off their pin come
 * first and are the last to be cut.
 * @param {string[]} found @returns {string[]}
 */
export function submoduleReport(found) {
  const rank = (/** @type {string} */ l) => (/ its pin\b/.test(l) ? 0 : 1);
  const sorted = [...found].sort((a, b) => rank(a) - rank(b));
  return sorted.length > MAX_SUBMODULES ? [...sorted.slice(0, MAX_SUBMODULES), `- and ${sorted.length - MAX_SUBMODULES} more submodules`] : sorted;
}

/** @param {string} root @param {string} base */
async function surveySubmodules(root, base) {
  if (!existsSync(join(root, '.gitmodules'))) return [];
  const config = await git(['config', '-f', '.gitmodules', '--get-regexp', '\\.path$'], root).catch((err) => {
    if (err.code === 1) return ''; // no submodule is declared
    throw err;
  });
  const paths = lines(config).map((l) => l.slice(l.indexOf(' ') + 1)).filter((p) => existsSync(join(root, p, '.git')));
  if (paths.length === 0) return [];
  const tree = await git(['ls-tree', `refs/remotes/origin/${base}`, '--', ...paths], root);
  const pins = new Map(lines(tree).map((l) => [l.slice(l.indexOf('\t') + 1), l.split(/\s+/)[2]]));
  return Promise.all(paths.map((p) => submoduleLine(root, p, pins.get(p))));
}

/**
 * Inspect the repository that holds `cwd`, from its main folder.
 * @param {string} cwd
 * @returns {Promise<{code: number, message: string}>}
 */
export async function inspect(cwd) {
  try {
    const first = (await worktrees(cwd))[0].path;
    // git lists a submodule's main worktree as its git directory; the folder itself is in `core.worktree`. A
    // repository with a separate git directory has neither, so there the current folder's top level has to do.
    const findMainFolder = () => git(['config', 'core.worktree'], cwd).then((p) => resolve(first, p), () => git(['rev-parse', '--show-toplevel'], cwd));
    const root = existsSync(join(first, '.git')) ? first : await findMainFolder();
    const s = await survey(root);
    const subs = await surveySubmodules(root, s.base).catch((err) => [{ path: '', line: `- submodules could not be checked (${reason(err)})`, fetched: true }]);
    const unreached = [...(s.fetched ? [] : ['the main folder']), ...subs.filter((m) => !m.fetched).map((m) => m.path)];
    const stale = unreached.length > 0 && `could not fetch for ${named(unreached)}, so this uses the last fetched state`;
    const found = [
      s.current !== s.base && `- main folder is on ${s.current || 'a detached commit'}, not ${s.base}`,
      s.behind > 0 && `- ${s.base} is ${plural(s.behind, 'commit')} behind origin/${s.base}`,
      s.mergedTrees.length > 0 && `- merged worktrees: ${named(s.mergedTrees)}`,
      s.mergedBranches.length > 0 && `- merged branches: ${named(s.mergedBranches)}`,
      s.prunable.length > 0 && `- prunable worktrees: ${named(s.prunable)}`,
      s.unpublished.length > 0 && `- branches with commits on no remote: ${named(s.unpublished)}`,
      ...submoduleReport(subs.flatMap((m) => m.line ?? [])),
    ].filter(Boolean);
    if (found.length === 0) return { code: 0, message: `ok: local folders are tidy${stale ? ` (${stale})` : ''}` };
    if (stale) found.push(`- ${stale}`);
    return { code: 1, message: `Left behind in ${root}:\n${found.join('\n')}` };
  } catch (err) {
    return { code: 0, message: `skipped: ${reason(err)}` };
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { code, message } = await inspect(process.cwd());
  process.stdout.write(`${message}\n`);
  process.exitCode = code;
}
