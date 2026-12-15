import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertCaseName, loadCase, resolveCaseConfig, unknownTargets } from './case.js';
import { buildSettings } from './settings.js';
import { resolveWorkdir } from './workdir.js';
import { runScript } from './script.js';
import { resolveClaudeBin } from '../../core/reviewer.js';
import { loadPieces } from '../../core/loader/index.js';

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
  return ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--max-budget-usd', String(budgets(env).perCase), '--permission-mode', 'acceptEdits'];
}

/** Scripted fixtures live here under the work dir, so a scripted run never deletes a live fixture or transcript. */
const SCRIPTED_DIR = 'scripted';

/** @param {unknown} input */
function stepInput(input) {
  const o = /** @type {Record<string, unknown>|undefined} */ (input);
  return typeof o?.command === 'string' ? o.command : JSON.stringify(input);
}

const DEFAULT_CASE_BUDGET = '0.50';
const DEFAULT_TOTAL_BUDGET = '5';

/** @param {NodeJS.ProcessEnv} env @param {string} key @param {string} fallback */
function positiveEnvNumber(env, key, fallback) {
  const raw = env[key] || fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${key} must be a positive number, got "${raw}"`);
  return n;
}

/** The per-case and total spending caps in USD, from `EVAL_BUDGET_USD` (default 0.50) and `EVAL_TOTAL_BUDGET_USD` (default 5). @param {NodeJS.ProcessEnv} env */
export function budgets(env) {
  return { perCase: positiveEnvNumber(env, 'EVAL_BUDGET_USD', DEFAULT_CASE_BUDGET), total: positiveEnvNumber(env, 'EVAL_TOTAL_BUDGET_USD', DEFAULT_TOTAL_BUDGET) };
}

/** The one line printed before a live run. @param {number} cases @param {{perCase: number, total: number}} b */
export function costLine(cases, b) {
  return `live run: ${cases} case(s), up to $${b.perCase.toFixed(2)} per case, $${b.total.toFixed(2)} in total; uses the Claude subscription allowance`;
}

/**
 * What a saved transcript cost: `total_cost_usd` of its last result line, else `fallback`.
 * @param {string} file
 * @param {number} fallback
 */
export function transcriptCost(file, fallback) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return fallback; }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const ev = JSON.parse(lines[i]);
      if (ev && ev.type === 'result') return typeof ev.total_cost_usd === 'number' ? ev.total_cost_usd : fallback;
    } catch { /* not a JSON line */ }
  }
  return fallback;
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
 * @param {{evalsDir?: string, packs?: string[], config?: string}} [opts] Cases dir (fixtures are looked up there), extra packs, config file.
 * @returns {string} The repo directory.
 */
export function buildFixture(fixture, caseName, workdir, opts = {}) {
  assertCaseName(caseName);
  const casesDir = opts.evalsDir ?? EVALS;
  const src = join(casesDir, 'fixtures', fixture);
  if (!existsSync(src)) throw new Error(`fixture "${fixture}" not found in ${join(casesDir, 'fixtures')}`);
  const dest = join(workdir, caseName);
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(src, dest, { recursive: true });
  mkdirSync(join(dest, '.claude'), { recursive: true });
  writeFileSync(join(dest, '.claude', 'settings.json'), `${JSON.stringify(buildSettings(REPO, opts), null, 2)}\n`);
  git(dest, ['init', '-q', '-b', 'master']);
  git(dest, ['add', '-A']);
  git(dest, ['commit', '-q', '-m', 'fixture']);
  return dest;
}

/**
 * Split the command line into the target, flags and path options. Paths come back absolute (relative ones resolve
 * from `cwd`); `--evals-dir` falls back to `EVAL_CASES_DIR`.
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} env
 * @param {string} cwd
 */
export function parseArgs(argv, env, cwd = process.cwd()) {
  /** @type {{target?: string, dry: boolean, evalsDir: string, packs: string[], config?: string, scripted: boolean, live: boolean}} */
  const out = { dry: false, scripted: false, live: false, evalsDir: EVALS, packs: [] };
  let evalsDir = env.EVAL_CASES_DIR;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') { out.dry = true; continue; }
    if (a === '--scripted') { out.scripted = true; continue; }
    if (a === '--live') { out.live = true; continue; }
    const m = /^--(evals-dir|pack|config)(?:=(.*))?$/.exec(a);
    if (m) {
      const value = m[2] ?? argv[(i += 1)];
      if (!value || value.startsWith('--')) throw new Error(`option --${m[1]} needs a value`);
      if (m[1] === 'pack') out.packs.push(resolve(cwd, value));
      else if (m[1] === 'config') out.config = resolve(cwd, value);
      else evalsDir = value;
    } else if (a.startsWith('--')) throw new Error(`unknown option "${a}"`);
    else out.target ??= a;
  }
  if (out.live && out.scripted) throw new Error('--live and --scripted cannot be used together');
  if (evalsDir) out.evalsDir = resolve(cwd, evalsDir);
  return out;
}

/**
 * @param {string[]} argv `<case|all> [--dry-run] [--live | --scripted] [--evals-dir <dir>] [--pack <dir>]... [--config <file>]`
 * @param {NodeJS.ProcessEnv} env
 * @returns {number}
 */
export function main(argv, env = process.env) {
  const usage = 'usage: npm run eval -- <case|all> [--dry-run] [--live | --scripted] [--evals-dir <dir>] [--pack <dir>]... [--config <file>]';
  let parsed;
  try {
    parsed = parseArgs(argv, env);
  } catch (err) {
    console.error(`${err instanceof Error ? err.message : String(err)}\n${usage}`);
    return 2;
  }
  const { dry, live, target, evalsDir, packs, config } = parsed;
  if (!target) {
    console.error(`${usage}\ncases: ${listCases(evalsDir).join(', ')}`);
    return 2;
  }
  const scripted = !live;
  let failed = 0;
  let executed = 0;
  try {
    const workdir = resolveWorkdir(env, REPO, evalsDir);
    const names = (target === 'all' ? listCases(evalsDir) : [target]).map(assertCaseName);
    const pieceIds = loadPieces([join(REPO, 'practices'), ...packs], { onWarning: () => {} }).map((p) => p.id);
    const cases = names.map((n) => {
      const file = join(evalsDir, `${n}.md`);
      if (!existsSync(file)) throw new Error(`no such case: ${n}`);
      const c = loadCase(file, n);
      const bad = unknownTargets(c.targets, pieceIds);
      if (bad.length > 0) throw new Error(`eval case "${n}" targets ${bad.join(', ')}, which is not a loaded piece id (use config:<key> for a config-only rule)`);
      return { ...c, config: resolveCaseConfig(evalsDir, c.config, config) };
    });
    const b = live ? budgets(env) : { perCase: 0, total: 0 };
    if (live) console.log(costLine(cases.length, b));
    let spent = 0;
    for (const c of cases) {
      if (scripted) {
        if (c.liveOnly) {
          console.log(`[${c.name}] skipped: live only`);
          continue;
        }
        if (!c.script) throw new Error(`eval case "${c.name}" has no "## Script" section and is not "**Live only:** yes"; add a Script, or mark it live only with a reason`);
        if (dry) {
          console.log(`[${c.name}] scripted: ${c.script.length} step(s) against fixture ${c.fixture} in ${join(workdir, SCRIPTED_DIR, c.name)}\n  packs ${[join(REPO, 'practices'), ...packs].join(', ')}\n  config ${c.config ?? '(none)'}`);
          c.script.forEach((s, i) => console.log(`  [${c.name}] step ${i + 1}: ${s.event} ${s.event === 'PreToolUse' ? `${s.tool} ${stepInput(s.input)}` : '(end of turn)'} expect ${s.expect}${s.reason ? ` reason "${s.reason}"` : ''}`));
          continue;
        }
        const cwd = buildFixture(c.fixture, c.name, join(workdir, SCRIPTED_DIR), { evalsDir, packs, config: c.config });
        for (const r of runScript(c.name, cwd, c.script, env)) {
          executed += 1;
          console.log(`[${r.case}] step ${r.step}: expected ${r.expected}, got ${r.got}: ${r.pass ? 'pass' : 'FAIL'}${r.problem ? ` (${r.problem})` : ''}`);
          if (!r.pass) failed += 1;
        }
        continue;
      }
      const args = claudeArgs(c.prompt, env);
      const transcript = join(workdir, `${c.name}.transcript.jsonl`);
      if (dry) {
        console.log(`[${c.name}] fixture ${c.fixture} in ${join(workdir, c.name)}\n  cases ${evalsDir}\n  packs ${[join(REPO, 'practices'), ...packs].join(', ')}\n  config ${c.config ?? '(none)'}\n  claude ${args.map((a) => JSON.stringify(a)).join(' ')}\n  transcript ${transcript}`);
        continue;
      }
      if (spent + b.perCase > b.total) {
        throw new Error(`stopping before [${c.name}]: $${spent.toFixed(2)} spent so far plus this case's $${b.perCase.toFixed(2)} cap would exceed the $${b.total.toFixed(2)} total (EVAL_TOTAL_BUDGET_USD)`);
      }
      const cwd = buildFixture(c.fixture, c.name, workdir, { evalsDir, packs, config: c.config });
      console.log(`[${c.name}] running in ${cwd}`);
      const r = spawnSync(resolveClaudeBin(env), args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
      if (r.error) throw r.error;
      writeFileSync(transcript, r.stdout ?? '');
      spent += transcriptCost(transcript, b.perCase);
      console.log(`[${c.name}] transcript ${transcript} (exit ${r.status}); grade: node evals/runner/summarise.js "${transcript}"`);
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
  if (scripted && !dry && executed === 0) {
    console.error('no scripted step ran (every case is live only); a run that checks nothing is not a pass');
    return 1;
  }
  return failed > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
