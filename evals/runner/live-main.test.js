import { describe, expect, it, vi } from 'vitest';
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

/** @type {{args: string[]}[]} */
const spawned = vi.hoisted(() => []);
const costs = vi.hoisted(() => ({ next: /** @type {string[]} */ ([]) }));
vi.mock('../../core/reviewer.js', async (orig) => ({ ...(await orig()), resolveClaudeBin: () => 'fake-claude-for-tests' }));
vi.mock('node:child_process', async (orig) => {
  const real = await orig();
  return {
    ...real,
    spawnSync: (/** @type {string} */ cmd, /** @type {string[]} */ args, /** @type {object} */ opts) => {
      if (cmd !== 'fake-claude-for-tests') return real.spawnSync(cmd, args, opts);
      spawned.push({ args });
      return { status: 0, stdout: costs.next.shift() ?? '' };
    },
  };
});

const { main, budgets, costLine, transcriptCost } = await import('./run.js');

const caseText = `# A case

**Targets:** config:askCommands

## Fixture

plain-repo

## Prompt

Do it.

## Expected behaviour

Fine.

## Fails if

- Not fine.
`;

const cases = mkdtempSync(join(tmpdir(), 'bep-cases-l-'));
const work = mkdtempSync(join(tmpdir(), 'bep-work-l-'));
mkdirSync(join(cases, 'fixtures'));
cpSync(fileURLToPath(new URL('../fixtures/plain-repo', import.meta.url)), join(cases, 'fixtures', 'plain-repo'), { recursive: true });
for (const n of ['a', 'b', 'c', 'd']) writeFileSync(join(cases, `${n}.md`), caseText);

/** @param {string[]} args @param {NodeJS.ProcessEnv} [env] */
function run(args, env = {}) {
  const out = [];
  const errs = [];
  const [ol, oe] = [console.log, console.error];
  console.log = (m) => out.push(String(m));
  console.error = (m) => errs.push(String(m));
  try {
    return { code: main([...args, '--evals-dir', cases], { EVAL_WORKDIR: work, ...env }), out, errs };
  } finally { [console.log, console.error] = [ol, oe]; }
}

const result = (/** @type {number} */ usd) => `${JSON.stringify({ type: 'system' })}\n${JSON.stringify({ type: 'result', total_cost_usd: usd })}\n`;

describe('live budgets', () => {
  it('defaults to 0.50 per case and 5 in total, and reads the env', () => {
    expect(budgets({})).toEqual({ perCase: 0.5, total: 5 });
    expect(budgets({ EVAL_BUDGET_USD: '1', EVAL_TOTAL_BUDGET_USD: '3' })).toEqual({ perCase: 1, total: 3 });
    expect(() => budgets({ EVAL_BUDGET_USD: 'x' })).toThrow('EVAL_BUDGET_USD');
  });
  it('prints the cost line before a live run, with --dry-run too', () => {
    const line = costLine(1, { perCase: 0.5, total: 5 });
    expect(line).toBe('live run: 1 case(s), up to $0.50 per case, $5.00 in total; uses the Claude subscription allowance');
    const dry = run(['a', '--live', '--dry-run']);
    expect(dry.code).toBe(0);
    expect(dry.out[0]).toBe(line);
    expect(spawned).toHaveLength(0);
    const real = run(['a', '--live']);
    expect(real.out[0]).toBe(line);
    expect(spawned).toHaveLength(1);
    expect(spawned[0].args).toContain('0.5');
    spawned.length = 0;
  });
  it('reads total_cost_usd from the last result line, else falls back', () => {
    const f = join(work, 'cost.jsonl');
    writeFileSync(f, result(0.25));
    expect(transcriptCost(f, 9)).toBe(0.25);
    writeFileSync(f, 'not json\n');
    expect(transcriptCost(f, 9)).toBe(9);
    expect(transcriptCost(join(work, 'missing.jsonl'), 9)).toBe(9);
  });
  it('stops before the case that would exceed the total, counting actual cost', () => {
    spawned.length = 0;
    costs.next = [result(0.4), result(0.4), result(0.4), result(0.4)];
    const r = run(['all', '--live'], { EVAL_BUDGET_USD: '1', EVAL_TOTAL_BUDGET_USD: '2' });
    // Total cap 2, per-case cap 1. After a (0.4) and b (0.8 in total) the next case still fits (0.8 + 1 <= 2), so c runs. After c (1.2 in total) 1.2 + 1 > 2, so d is stopped.
    expect(spawned).toHaveLength(3);
    expect(r.code).toBe(1);
    expect(r.errs.join('\n')).toContain('stopping before [d]');
    expect(r.errs.join('\n')).toContain('EVAL_TOTAL_BUDGET_USD');
  });
  it('counts the per-case cap when a transcript has no cost', () => {
    spawned.length = 0;
    costs.next = [];
    const r = run(['all', '--live'], { EVAL_BUDGET_USD: '1', EVAL_TOTAL_BUDGET_USD: '2' });
    expect(spawned).toHaveLength(2);
    expect(r.errs.join('\n')).toContain('stopping before [c]');
  });
});
