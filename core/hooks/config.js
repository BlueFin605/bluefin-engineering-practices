import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * @typedef {object} HookConfig
 * @property {string[]} packs Absolute pack directories.
 * @property {string[]} profiles Absolute profile directories.
 * @property {string|undefined} log Absolute JSONL log file.
 * @property {string[]} adapters Absolute adapter module paths.
 */

/** @param {string} v */
const list = (v) => v.split(',').map((s) => s.trim()).filter(Boolean);

/**
 * Parse `--pack`, `--profile`, `--log`, `--adapter` (repeatable; pack/profile/adapter also
 * accept comma lists). A JSON file named by `env.BEP_CONFIG` supplies the same keys
 * (`pack`, `profile`, `log`, `adapter`; string or array); CLI args win. Relative paths
 * resolve against `cwd`. Throws on a bad option or unreadable config file.
 * @param {string[]} argv
 * @param {Record<string, string|undefined>} env
 * @param {string} cwd
 * @returns {HookConfig}
 */
export function parseConfig(argv, env, cwd) {
  /** @type {Record<string, string[]>} */
  const cli = {};
  for (let i = 0; i < argv.length; i += 1) {
    const m = /^--(pack|profile|log|adapter)(?:=(.*))?$/.exec(argv[i]);
    if (!m) throw new Error(`unknown option "${argv[i]}"`);
    const value = m[2] ?? argv[(i += 1)];
    if (value === undefined) throw new Error(`option --${m[1]} needs a value`);
    (cli[m[1]] ??= []).push(...(m[1] === 'log' ? [value] : list(value)));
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
  return {
    packs: abs(pick('pack')),
    profiles: abs(pick('profile')),
    log: abs(pick('log').slice(-1))[0],
    adapters: abs(pick('adapter')),
  };
}
