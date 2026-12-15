import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { existsSync, realpathSync } from 'node:fs';

/**
 * The real path of `p`. A path that does not exist yet is resolved through its nearest existing ancestor, so a symlink
 * or junction above it is followed.
 * @param {string} p
 * @returns {string}
 */
function real(p) {
  let cur = resolve(p);
  const rest = [];
  for (;;) {
    try {
      return join(realpathSync.native(cur), ...rest.reverse());
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return resolve(p);
      rest.push(cur.slice(parent.length).replace(/^[\\/]+/, ''));
      cur = parent;
    }
  }
}

/** @param {string} dir @param {string} root */
const isInside = (dir, root) => {
  const rel = relative(root, dir);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

/**
 * The nearest directory at or above `start` that has a `.git`, or null.
 * @param {string} start
 * @returns {string|null}
 */
function gitToplevel(start) {
  for (let cur = start; ; cur = dirname(cur)) {
    if (existsSync(join(cur, '.git'))) return cur;
    if (dirname(cur) === cur) return null;
  }
}

/**
 * The directory fixtures are built in. Claude Code loads the CLAUDE.md of every directory above its cwd, so a work dir
 * with a repo or a CLAUDE.md above it would load someone's own instructions into the eval. It is refused when it is
 * inside the framework repo, inside the git repo holding the cases dir, or has a `.git` or `CLAUDE.md` at or above it.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} repoRoot
 * @param {string} [evalsDir] The cases dir in use.
 * @returns {string}
 */
export function resolveWorkdir(env, repoRoot, evalsDir) {
  const dir = resolve(env.EVAL_WORKDIR || join(tmpdir(), 'bep-evals'));
  const rd = real(dir);
  if (isInside(rd, real(repoRoot))) throw new Error(`EVAL_WORKDIR must be outside the repo (${repoRoot}), got ${dir}`);
  if (evalsDir) {
    const top = gitToplevel(real(evalsDir));
    if (top && isInside(rd, top)) throw new Error(`EVAL_WORKDIR must be outside the git repo holding the cases (${top}), got ${dir}`);
  }
  for (let cur = rd; ; cur = dirname(cur)) {
    for (const marker of ['.git', 'CLAUDE.md']) {
      if (existsSync(join(cur, marker))) throw new Error(`EVAL_WORKDIR must not be at or inside a directory with a ${marker} (${cur}), got ${dir}`);
    }
    if (dirname(cur) === cur) break;
  }
  return dir;
}
