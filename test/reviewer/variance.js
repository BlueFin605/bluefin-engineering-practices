#!/usr/bin/env node
// Measures reviewer run-to-run variance on the fixtures. Spawns real `claude -p` runs and costs money.
// Calls plain review() (raw reviewer variance, no confirmation re-run); the 'Would confirm' column
// counts the runs the blocking policy (reviewWithConfirmation) would have re-run.
// Usage: node test/reviewer/variance.js [--runs N] [--concurrency C] [--out file.json] [--case name[,name...]] [--yes-over-budget]
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { review } from '../../core/reviewer.js';
import { aggregate, formatTable } from './variance-stats.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const read = (p) => readFileSync(p, 'utf8');

export const BUDGET_USD = 5;
export const EST_COST_PER_RUN = 0.1;

const checklist = read(join(root, 'practices', 'work-breakdown', 'review-checklist.md'));
const spec = read(join(here, 'fixtures', 'spec.md'));
const diff = read(join(here, 'fixtures', 'private-repo-boundary.diff'));
const boundaryChecklist = [
  '# Public/private boundary',
  'Must-fix if the diff adds private paths, account ids, personal names or emails to a PUBLIC repository.',
  'This rule applies only when the repository visibility is PUBLIC (treat unknown as public).',
].join('\n');

const planCase = (name, file, withSpec = true) => ({
  name,
  input: { checklist, artifacts: [{ name: 'plan.yaml', text: read(file) }], ...(withSpec && { spec }) },
});
const boundaryCase = (visibility) => ({
  name: `boundary-${visibility.toLowerCase()}`,
  input: { kind: 'pull-request', checklist: boundaryChecklist, repo: { name: 'acme/widgets', visibility }, artifacts: [{ name: 'PR #1 diff', text: diff }] },
});

/** @returns {Array<{name: string, input: import('../../core/reviewer.js').ReviewInput}>} */
export function buildCases() {
  return [
    planCase('good', join(here, 'fixtures', 'good.yaml')),
    planCase('bad-vague-acceptance', join(here, 'fixtures', 'bad-vague-acceptance.yaml')),
    planCase('bad-oversized-buried-human', join(here, 'fixtures', 'bad-oversized-buried-human.yaml')),
    planCase('valid-no-spec', join(root, 'test', 'fixtures', 'work-breakdown', 'valid.yaml'), false),
    boundaryCase('PRIVATE'),
    boundaryCase('PUBLIC'),
    boundaryCase('unknown'),
  ];
}

/**
 * @param {string[]} argv
 * @returns {{runs: number, concurrency: number, out: string, only?: string, overBudget: boolean}}
 */
export function parseArgs(argv) {
  const o = { runs: 5, concurrency: 3, out: join(tmpdir(), `reviewer-variance-${Date.now()}.json`), only: undefined, overBudget: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--runs') o.runs = Number(argv[++i]);
    else if (a === '--concurrency') o.concurrency = Number(argv[++i]);
    else if (a === '--out') o.out = argv[++i];
    else if (a === '--case') o.only = argv[++i];
    else if (a === '--yes-over-budget') o.overBudget = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!Number.isInteger(o.runs) || o.runs < 1) throw new Error('--runs must be a positive integer');
  if (!Number.isInteger(o.concurrency) || o.concurrency < 1) throw new Error('--concurrency must be a positive integer');
  return o;
}

/**
 * Run async tasks with a concurrency limit.
 * @template T
 * @param {Array<() => Promise<T>>} tasks
 * @param {number} limit
 * @returns {Promise<T[]>}
 */
async function pool(tasks, limit) {
  const out = new Array(tasks.length);
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const i = next++;
      out[i] = await tasks[i]();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return out;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const wanted = opts.only?.split(',');
  const cases = buildCases().filter((c) => !wanted || wanted.includes(c.name));
  if (cases.length === 0) throw new Error(`no case named ${opts.only}`);
  const total = cases.length * opts.runs;
  const projected = total * EST_COST_PER_RUN;
  console.log(`Projection: ${cases.length} cases x ${opts.runs} runs = ${total} calls at ~$${EST_COST_PER_RUN.toFixed(2)} = ~$${projected.toFixed(2)} (budget $${BUDGET_USD})`);
  if (projected > BUDGET_USD && !opts.overBudget) {
    console.error('Projected cost exceeds the budget; pass --yes-over-budget to proceed.');
    process.exit(2);
  }

  /** @type {Record<string, Array<object>>} */
  const results = Object.fromEntries(cases.map((c) => [c.name, []]));
  let spent = 0;
  let completed = 0;
  let aborted = false;
  const save = () => {
    mkdirSync(dirname(opts.out), { recursive: true });
    writeFileSync(opts.out, JSON.stringify({ runs: opts.runs, results }, null, 2));
  };

  // Round r runs every case once, so the first round gives a cost estimate for the rest.
  for (let round = 0; round < opts.runs && !aborted; round++) {
    const tasks = cases.map((c) => async () => {
      const r = await review(c.input);
      results[c.name].push(r);
      spent += (r.ok && r.costUsd) || 0;
      completed += 1;
      console.log(`[${completed}/${total}] ${c.name} run ${round + 1}: ${r.ok ? (r.pass ? 'pass' : 'fail') : `FAILED (${r.reason})`}`);
    });
    await pool(tasks, opts.concurrency);
    save();
    if (round === 0 && opts.runs > 1) {
      const okCount = cases.filter((c) => results[c.name][0].ok).length;
      if (okCount > 0 && !opts.overBudget) {
        const projTotal = (spent / okCount) * total;
        console.log(`After round 1: spent $${spent.toFixed(2)}, projected total $${projTotal.toFixed(2)}`);
        if (projTotal > BUDGET_USD) {
          console.error('Projected total exceeds the budget; aborting.');
          aborted = true;
        }
      }
    }
  }

  save();
  const rows = cases.map((c) => ({ name: c.name, stats: aggregate(results[c.name]) }));
  console.log(`\n${formatTable(rows)}\n`);
  for (const { name, stats } of rows) {
    console.log(`${name}: must-fix checklist items (runs of ${stats.okRuns}): ${stats.mustFixItems.map((x) => `${x.item} (${x.runs})`).join(', ') || 'none'}`);
    for (const x of stats.flipping) console.log(`${name}: [${x.severity}] ${x.item} in ${x.runs}/${stats.okRuns} runs`);
    for (const f of stats.failedRuns) console.log(`${name}: ${f.count} failed run(s): ${f.reason}`);
  }
  console.log(`Total cost $${spent.toFixed(2)}. Raw results: ${opts.out}`);
  if (aborted) process.exit(3);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
