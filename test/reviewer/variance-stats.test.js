import { describe, expect, it } from 'vitest';
import { aggregate, formatTable, normaliseItem } from './variance-stats.js';

const f = (severity, item, message = 'm') => ({ severity, item, message });
const ok = (pass, findings, extra = {}) => ({ ok: true, pass, findings, tokens: 100, costUsd: 0.1, durationMs: 1000, ...extra });

describe('normaliseItem', () => {
  it('lowercases, trims and collapses whitespace and punctuation', () => {
    expect(normaliseItem('  Acceptance  Criteria: Testable! ')).toBe('acceptance criteria testable');
  });
});

describe('aggregate', () => {
  it('summarises verdicts, counts and cost', () => {
    const runs = [
      ok(false, [f('must-fix', 'A'), f('note', 'N')]),
      ok(false, [f('must-fix', 'A'), f('must-fix', 'B')]),
      ok(true, [f('should-fix', 'S')]),
    ];
    const s = aggregate(runs);
    expect(s.runs).toBe(3);
    expect(s.okRuns).toBe(3);
    expect(s.failedRuns).toEqual([]);
    expect(s.passCount).toBe(1);
    expect(s.failCount).toBe(2);
    expect(s.agreementRate).toBeCloseTo(2 / 3);
    expect(s.mustFix).toEqual({ min: 0, median: 1, max: 2 });
    expect(s.findingCount).toEqual({ min: 1, median: 2, max: 2 });
    expect(s.tokens).toEqual({ total: 300, mean: 100 });
    expect(s.cost.total).toBeCloseTo(0.3);
    expect(s.cost.mean).toBeCloseTo(0.1);
  });

  it('finds flipping findings, severity-aware, and flags partial must-fix', () => {
    const runs = [
      ok(false, [f('must-fix', 'Always'), f('must-fix', 'Sometimes')]),
      ok(false, [f('must-fix', 'always'), f('should-fix', 'Sometimes')]),
      ok(false, [f('must-fix', 'ALWAYS.')]),
    ];
    const s = aggregate(runs);
    const keys = s.flipping.map((x) => `${x.severity}:${x.item}:${x.runs}`).sort();
    expect(keys).toEqual(['must-fix:Sometimes:1', 'should-fix:Sometimes:1']);
    expect(s.mustFixPartial).toBe(true);
  });

  it('reports no flips when findings are identical', () => {
    const s = aggregate([ok(true, [f('note', 'X')]), ok(true, [f('note', 'X')])]);
    expect(s.flipping).toEqual([]);
    expect(s.mustFixPartial).toBe(false);
    expect(s.agreementRate).toBe(1);
  });

  it('handles all runs failed', () => {
    const s = aggregate([{ ok: false, reason: 'timeout' }, { ok: false, reason: 'timeout' }, { ok: false, reason: 'bad json' }]);
    expect(s.runs).toBe(3);
    expect(s.okRuns).toBe(0);
    expect(s.failedRuns).toEqual([{ reason: 'timeout', count: 2 }, { reason: 'bad json', count: 1 }]);
    expect(s.agreementRate).toBeNull();
    expect(s.mustFix).toBeNull();
    expect(s.findingCount).toBeNull();
    expect(s.flipping).toEqual([]);
    expect(s.cost.total).toBe(0);
  });

  it('handles zero findings', () => {
    const s = aggregate([ok(true, []), ok(true, [])]);
    expect(s.findingCount).toEqual({ min: 0, median: 0, max: 0 });
    expect(s.flipping).toEqual([]);
  });

  it('treats a verdict tie as the larger share and ignores failed runs for the rate', () => {
    const s = aggregate([ok(true, []), ok(false, [f('must-fix', 'A')]), { ok: false, reason: 'x' }, { ok: false, reason: 'x' }]);
    expect(s.okRuns).toBe(2);
    expect(s.agreementRate).toBe(0.5);
  });

  it('uses the mean of the two middle values as median for even counts', () => {
    const s = aggregate([ok(true, []), ok(true, [f('note', 'a'), f('note', 'b')])]);
    expect(s.findingCount.median).toBe(1);
  });
});

describe('formatTable', () => {
  it('renders a markdown table with one row per case', () => {
    const rows = [
      { name: 'good', stats: aggregate([ok(true, []), ok(true, [])]) },
      { name: 'broken', stats: aggregate([{ ok: false, reason: 'x' }]) },
    ];
    const lines = formatTable(rows).split('\n');
    expect(lines[0]).toMatch(/^\| Case \|/);
    expect(lines[1]).toMatch(/^\|[ -|]+\|$/);
    expect(lines[2]).toContain('good');
    expect(lines[2]).toContain('100%');
    expect(lines[3]).toContain('broken');
    expect(lines[3]).toContain('n/a');
    expect(lines).toHaveLength(4);
  });
});

describe('itemId matching', () => {
  const g = (severity, item, itemId) => ({ severity, item, itemId, message: 'm' });

  it('treats the same itemId under different labels as one finding', () => {
    const s = aggregate([
      ok(false, [g('must-fix', 'Checklist 3: Human tasks', 3)]),
      ok(false, [g('must-fix', '3. Human-owner tasks separated', 3)]),
      ok(false, [g('must-fix', 'Checklist 3 / Task Merge', 3)]),
    ]);
    expect(s.flipping).toEqual([]);
    expect(s.mustFixItems).toEqual([{ item: '3', runs: 3 }]);
  });

  it('falls back to the normalised label when itemId is missing or null', () => {
    const s = aggregate([
      ok(false, [g('must-fix', 'Boundary', null)]),
      ok(false, [g('must-fix', 'boundary.', undefined)]),
    ]);
    expect(s.flipping).toEqual([]);
  });

  it('flips on a severity change for the same itemId', () => {
    const s = aggregate([ok(false, [g('must-fix', 'A', 7)]), ok(true, [g('should-fix', 'B', 7)])]);
    expect(s.flipping.map((x) => [x.severity, x.runs])).toEqual(expect.arrayContaining([['must-fix', 1], ['should-fix', 1]]));
    expect(s.mustFixPartial).toBe(true);
  });

  it('reports itemId fill rate and how many runs would trigger a confirmation (exactly one distinct must-fix item)', () => {
    const s = aggregate([
      ok(false, [g('must-fix', 'A', 7), g('must-fix', 'A2', 7)]),
      ok(false, [g('must-fix', 'A', 7), g('must-fix', 'B', 2)]),
      ok(false, [g('must-fix', 'Boundary', null)]),
      ok(true, [g('note', 'n', 1)]),
    ]);
    expect(s.confirmTriggers).toBe(2);
    expect(s.itemIdFill).toEqual({ filled: 5, total: 6 });
  });
});
