import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadCase } from './case.js';
import { buildSettings } from './settings.js';
import { resolveWorkdir } from './workdir.js';
import { resolveClaudeBin } from '../../core/reviewer.js';

const EVALS = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = join(EVALS, '..');

/** @param {string} dir @returns {string[]} */
export function listCases(dir = EVALS) {
  return readdirSync(dir).filter((f) => f.endsWith('.md') && f !== 'README.md').map((f) => f.slice(0, -3)).sort();
}

/**
 * The `claude` arguments for one case.
 * @param {string} prompt
 * @param {NodeJS.ProcessEnv} env
 */
export function claudeArgs(prompt, env) {
  return ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--max-budget-usd', env.EVAL_BUDGET_USD || '2', '--permission-mode', 'acceptEdits'];
}

/**
 * @param {string} cwd
 * @param {string[]} args
 */
function git(cwd, args) {
  const r = spawnSync('git', ['-c', 'user.name=eval', '-c', 'user.email=eval@example.invalid', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
}

/**
 * Build the fixture as a throwaway git repo (fresh each run) with the framework hooks registered.
 * @param {string} fixture
 * @param {string} caseName
 * @param {string} workdir
 * @returns {string} The repo directory.
 */
export function buildFixture(fixture, caseName, workdir) {
  const src = join(EVALS, 'fixtures', fixture);
  if (!existsSync(src)) throw new Error(`fixture "${fixture}" not found in evals/fixtures`);
  const dest = join(workdir, caseName);
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(src, dest, { recursive: true });
  mkdirSync(join(dest, '.claude'), { recursive: true });
  writeFileSync(join(dest, '.claude', 'settings.json'), `${JSON.stringify(buildSettings(REPO), null, 2)}\n`);
  git(dest, ['init', '-q', '-b', 'master']);
  git(dest, ['add', '-A']);
  git(dest, ['commit', '-q', '-m', 'fixture']);
  return dest;
}

/**
 * @param {string[]} argv `<case|all> [--dry-run]`
 * @param {NodeJS.ProcessEnv} env
 * @returns {number}
 */
export function main(argv, env = process.env) {
  const dry = argv.includes('--dry-run');
  const target = argv.find((a) => !a.startsWith('--'));
  if (!target) {
    console.error(`usage: npm run eval -- <case|all> [--dry-run]\ncases: ${listCases().join(', ')}`);
    return 2;
  }
  try {
    const workdir = resolveWorkdir(env, REPO);
    const names = target === 'all' ? listCases() : [target];
    const cases = names.map((n) => {
      const file = join(EVALS, `${n}.md`);
      if (!existsSync(file)) throw new Error(`no such case: ${n}`);
      return loadCase(file, n);
    });
    for (const c of cases) {
      const args = claudeArgs(c.prompt, env);
      const transcript = join(workdir, `${c.name}.transcript.jsonl`);
      if (dry) {
        console.log(`[${c.name}] fixture ${c.fixture} in ${join(workdir, c.name)}\n  claude ${args.map((a) => JSON.stringify(a)).join(' ')}\n  transcript ${transcript}`);
        continue;
      }
      const cwd = buildFixture(c.fixture, c.name, workdir);
      console.log(`[${c.name}] running in ${cwd}`);
      const r = spawnSync(resolveClaudeBin(env), args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
      if (r.error) throw r.error;
      writeFileSync(transcript, r.stdout ?? '');
      console.log(`[${c.name}] transcript ${transcript} (exit ${r.status}); grade: node evals/runner/summarise.js "${transcript}"`);
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
