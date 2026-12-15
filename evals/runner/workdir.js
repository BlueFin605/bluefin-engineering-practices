import { tmpdir } from 'node:os';
import { join, relative, resolve, isAbsolute } from 'node:path';
import { realpathSync } from 'node:fs';

/** @param {string} p */
function real(p) {
  try {
    return realpathSync.native(p);
  } catch {
    return resolve(p);
  }
}

/**
 * The directory fixtures are built in. It must be outside the framework repo: Claude Code loads the CLAUDE.md of every
 * directory above its cwd, so a work dir inside the repo would load the repo's own instructions into the eval.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} repoRoot
 * @returns {string}
 */
export function resolveWorkdir(env, repoRoot) {
  const dir = resolve(env.EVAL_WORKDIR || join(tmpdir(), 'bep-evals'));
  const rel = relative(real(repoRoot), real(dir));
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
    throw new Error(`EVAL_WORKDIR must be outside the repo (${repoRoot}), got ${dir}`);
  }
  return dir;
}
