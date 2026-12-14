import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Submodule names declared in `<root>/.gitmodules` (read at runtime, never hard-coded).
 * @param {string} root
 * @returns {string[]}
 */
export function submoduleNames(root) {
  const file = join(root, '.gitmodules');
  if (!existsSync(file)) return [];
  try {
    return [...readFileSync(file, 'utf8').matchAll(/^\s*\[submodule\s+"([^"]+)"\s*\]/gm)].map((m) => m[1]);
  } catch {
    return [];
  }
}

/** @param {string} s */
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** @param {string} p @returns {string} Lower-cased last path segment. */
const leaf = (p) => p.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop().toLowerCase();

/**
 * Submodules the description names (whole word, case-insensitive) that are not among the scoped repos.
 * @param {string} description
 * @param {string[]} repos
 * @param {string[]} submodules
 * @returns {string[]}
 */
export function unscopedSubmodules(description, repos, submodules) {
  const scoped = new Set(repos.map(leaf));
  return submodules.filter((name) => {
    const base = leaf(name);
    return !scoped.has(base) && new RegExp(`(?<![\\w-])${escapeRe(base)}(?![\\w-])`, 'i').test(description);
  });
}

/**
 * work.scoped: an intent was created or its scope changed. Advisory only: when the description names a
 * submodule that is not among the scoped repos, tell the model to confirm the repo with the human.
 * @param {import('./handlers.js').HandlerContext} ctx `data`: `{repos: string[], description: string}`.
 * @returns {import('./handlers.js').HandlerResult}
 */
export function workScoped(ctx) {
  const repos = Array.isArray(ctx.data.repos) ? ctx.data.repos.filter((r) => typeof r === 'string') : [];
  const description = typeof ctx.data.description === 'string' ? ctx.data.description : '';
  const missing = unscopedSubmodules(description, repos, submoduleNames(ctx.projectDir ?? ctx.cwd));
  if (missing.length === 0) return { decision: 'allow' };
  const scoped = repos.length > 0 ? repos.join(', ') : 'none recorded';
  return {
    decision: 'allow',
    additionalContext: `This piece of work is scoped to: ${scoped}. Its description names ${missing.join(', ')}, which is not in that scope. Confirm the target repo with the human before continuing; if the scope is wrong, correct it before any scan or code is written.`,
    checks: [{ name: 'work-scope', scoped: repos, unscoped: missing }],
  };
}
