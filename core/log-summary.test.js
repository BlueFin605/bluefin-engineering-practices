import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { summarize, toMarkdown } from './log-summary.js';

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, 'log-summary.js');
const fixture = join(here, '..', 'test', 'fixtures', 'log-summary', 'events.jsonl');
const lines = readFileSync(fixture, 'utf8').split(/\r?\n/);

/**
 * @param {{key: string}[]} rows
 * @param {string} key
 */
const byKey = (rows, key) => rows.find((a) => a.key === key);

describe('summarize', () => {
  const s = summarize(lines);

  it('counts events by name and skips the malformed line', () => {
    expect(s.total).toBe(11);
    expect(s.skipped).toBe(1);
    expect(s.filtered).toBe(0);
    expect(s.period).toEqual({ first: '2026-11-30T09:00:00.000Z', last: '2026-12-03T11:00:00.000Z' });
    expect(Object.fromEntries(s.byEvent.map((a) => [a.key, a.count]))).toEqual({
      'task.closing': 6,
      'plan.drafted': 3,
      'plan.approved': 1,
      'pr.changed': 1,
    });
  });

  it('computes block rate per event and overall', () => {
    expect(byKey(s.byEvent, 'task.closing').blockRate).toBeCloseTo(2 / 6);
    expect(byKey(s.byEvent, 'pr.changed').blockRate).toBe(1);
    expect(s.all.blocks).toBe(4);
  });

  it('computes mean duration, sums tokens and cost, and leaves absent values null', () => {
    const tc = byKey(s.byEvent, 'task.closing');
    expect(tc.meanMs).toBeCloseTo(845 / 6);
    expect(tc.tokens).toBeNull();
    expect(tc.costUsd).toBeNull();
    const pd = byKey(s.byEvent, 'plan.drafted');
    expect(pd.meanMs).toBe(2400);
    expect(pd.tokens).toBe(15200);
    expect(pd.costUsd).toBeCloseTo(0.0971);
  });

  it('lists escalations oldest first', () => {
    expect(s.escalations).toEqual([
      { ts: '2026-12-01T08:00:00.000Z', event: 'task.closing', text: '3 consecutive blocks; stop allowed after escalation' },
      {
        ts: '2026-12-02T14:00:00.000Z',
        event: 'pr.changed',
        text: 'review found a security-sensitive change; needs human review',
      },
    ]);
  });

  it('groups by repo and by initiative, using - when a value is absent', () => {
    expect(byKey(s.byRepo, 'example-api')).toMatchObject({ count: 7, blocks: 2, escalations: 0 });
    expect(byKey(s.byRepo, 'example-web')).toMatchObject({ count: 4, blocks: 2, escalations: 2 });
    expect(s.byInitiative.map((a) => [a.key, a.count])).toEqual([
      ['-', 6],
      ['init-checkout', 3],
      ['init-billing', 2],
    ]);
    expect(byKey(s.byInitiative, 'init-checkout')).toMatchObject({ escalations: 1, tokens: 5100 });
  });
});

describe('multi-repo events', () => {
  const line = (extra) => JSON.stringify({ ts: '2026-12-01T00:00:00Z', event: 'task.closing', decision: 'allow', durationMs: 10, ...extra });

  it('counts an event with a repos array once in each of its repos, and once overall', () => {
    const s = summarize([line({ repo: 'a', repos: ['a', 'b'] }), line({ repo: 'a' }), line({ repo: 'b', repos: ['b', 'b'] })]);
    expect(s.total).toBe(3);
    expect(s.byEvent[0].count).toBe(3);
    expect(Object.fromEntries(s.byRepo.map((a) => [a.key, a.count]))).toEqual({ a: 2, b: 2 });
  });

  it('falls back to repo when repos is empty or not an array', () => {
    const s = summarize([line({ repo: 'a', repos: [] }), line({ repo: 'b', repos: 'x' }), line({ repos: [''] })]);
    expect(Object.fromEntries(s.byRepo.map((a) => [a.key, a.count]))).toEqual({ a: 1, b: 1, '-': 1 });
  });
});

describe('since filter', () => {
  it('keeps events with ts at or after the date and counts the earlier ones', () => {
    const r = summarize(lines, { since: '2026-12-01' });
    expect(r.total).toBe(7);
    expect(r.filtered).toBe(4);
    expect(r.skipped).toBe(1);
    expect(r.period.first).toBe('2026-12-01T08:00:00.000Z');
    expect(byKey(r.byEvent, 'task.closing').count).toBe(4);
  });

  it('treats an exact timestamp as inclusive', () => {
    expect(summarize(lines, { since: '2026-12-01T08:00:00.000Z' }).total).toBe(7);
  });

  it('rejects an unparseable date', () => {
    expect(() => summarize(lines, { since: 'last tuesday' })).toThrow(RangeError);
  });
});

describe('malformed input', () => {
  it('counts unparseable, non-object and incomplete lines as skipped and ignores blank lines', () => {
    const r = summarize([
      'not json',
      '',
      '[1,2]',
      '{"event":"x"}',
      '{"ts":"2026-12-01T00:00:00Z","event":"x","repo":"r","decision":"allow","durationMs":4}',
      '   ',
    ]);
    expect(r.total).toBe(1);
    expect(r.skipped).toBe(3);
  });
});

describe('toMarkdown', () => {
  it('renders the header and the event, repo and initiative tables', () => {
    const md = toMarkdown(summarize(lines));
    expect(md).toContain('# Event log summary');
    expect(md).toContain('- Period: 2026-11-30T09:00:00.000Z to 2026-12-03T11:00:00.000Z');
    expect(md).toContain('- Events: 11');
    expect(md).toContain('- Skipped (malformed): 1');
    expect(md).toContain('## By event\n\n| Event | Count | Blocks | Block rate | Escalations | Mean ms | Median ms | P90 ms | Max ms | Over 30s | Tokens | Cost |');
    expect(md).toContain('| task.closing | 6 | 2 | 33% | 1 | 141 | 110 | 300 | 300 | 0 | - | - |');
    expect(md).toContain('| plan.drafted | 3 | 1 | 33% | 0 | 2400 | 2400 | 3000 | 3000 | 0 | 15200 | $0.0971 |');
    expect(md).toContain('| **Total** | 11 | 4 | 36% | 2 | 791 | 150 | 2400 | 3000 | 0 | 15200 | $0.0971 |');
    expect(md).toContain('## By repo');
    expect(md).toContain('| example-api | 7 | 2 | 29% | 0 | 837 | 120 | 3000 | 3000 | 0 | 11300 | $0.0730 |');
    expect(md).toContain('## By initiative');
    expect(md).toContain('| init-checkout | 3 | 0 | 0% | 1 | 905 | 300 | 2400 | 2400 | 0 | 5100 | $0.0312 |');
    expect(md).toContain('## Escalations');
    expect(md).toContain(
      '- 2026-12-02T14:00:00.000Z `pr.changed`: review found a security-sensitive change; needs human review',
    );
  });

  it('caps the escalation list at 20 and says how many were left out', () => {
    const many = Array.from({ length: 25 }, (_, i) =>
      JSON.stringify({
        ts: `2026-12-01T00:${String(i).padStart(2, '0')}:00.000Z`,
        event: 'task.closing',
        repo: 'r',
        decision: 'allow',
        durationMs: 1,
        escalation: `e${i}`,
      }),
    );
    const md = toMarkdown(summarize(many));
    expect(md.match(/^- 2026-/gm)).toHaveLength(20);
    expect(md).toContain('- ...and 5 more');
  });

  it('omits the initiative table when no line has an initiative', () => {
    const md = toMarkdown(
      summarize([JSON.stringify({ ts: '2026-12-01T00:00:00Z', event: 'task.closing', repo: 'r', decision: 'allow', durationMs: 5 })]),
    );
    expect(md).not.toContain('## By initiative');
  });

  it('renders an empty log without tables', () => {
    const md = toMarkdown(summarize([]));
    expect(md).toContain('- Period: -');
    expect(md).toContain('No events in range.');
    expect(md).not.toContain('| Event |');
  });

  it('escapes pipes in table cells', () => {
    const md = toMarkdown(
      summarize([JSON.stringify({ ts: '2026-12-01T00:00:00Z', event: 'a|b', repo: 'r', decision: 'allow', durationMs: 5 })]),
    );
    expect(md).toContain('| a\\|b | 1 |');
  });
});

describe('CLI', () => {
  /** @param {string[]} args */
  const run = (args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });

  it('exits 1 with a clear message when the log file is missing', () => {
    const missing = join(here, 'no-such-events.jsonl');
    const res = run(['--log', missing]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(`log file not found: ${missing}`);
  });

  it('prints the summary for a log file, honouring --since', () => {
    const res = run(['--log', fixture, '--since', '2026-12-01']);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('- Events: 7');
    expect(res.stdout).toContain('## By event');
  });

  it('exits 2 when --log is missing', () => {
    expect(run([]).status).toBe(2);
  });
});

describe('duration stats', () => {
  /** @param {(number|undefined)[]} durations */
  const events = (durations) =>
    durations.map((d, i) =>
      JSON.stringify({
        ts: `2026-12-01T00:00:${String(i).padStart(2, '0')}.000Z`,
        event: 'task.closing',
        ...(d === undefined ? {} : { durationMs: d }),
      }),
    );
  const stats = (/** @type {(number|undefined)[]} */ d) => byKey(summarize(events(d)).byEvent, 'task.closing');

  it('takes the middle value for an odd count', () => {
    const a = stats([30, 10, 20]);
    expect(a.medianMs).toBe(20);
    expect(a.maxMs).toBe(30);
  });

  it('averages the two middle values for an even count', () => {
    expect(stats([40, 10, 30, 20]).medianMs).toBe(25);
  });

  it('uses nearest-rank for p90', () => {
    // ranks 1..10: ceil(0.9 * 10) = 9th value
    expect(stats([1, 2, 3, 4, 5, 6, 7, 8, 9, 100]).p90Ms).toBe(9);
    expect(stats([5]).p90Ms).toBe(5);
    expect(stats([1, 2, 3]).p90Ms).toBe(3);
  });

  it('ignores entries with no durationMs', () => {
    const a = stats([undefined, 10, undefined, 30, 20]);
    expect(a.count).toBe(5);
    expect(a.medianMs).toBe(20);
    expect(a.maxMs).toBe(30);
    expect(a.meanMs).toBe(20);
  });

  it('is null when no entry has a duration, and renders as a dash', () => {
    const a = stats([undefined, undefined]);
    expect(a.medianMs).toBeNull();
    expect(a.p90Ms).toBeNull();
    expect(a.maxMs).toBeNull();
    expect(a.over30s).toBe(0);
    expect(toMarkdown(summarize(events([undefined])))).toContain('| task.closing | 1 | 0 | 0% | 0 | - | - | - | - | 0 | - | - |');
  });

  it('counts entries strictly over 30 s', () => {
    expect(stats([29999, 30000, 30001, 45000, undefined]).over30s).toBe(2);
  });

  it('renders the stats in the Markdown table', () => {
    expect(toMarkdown(summarize(events([10, 20, 40000])))).toContain(
      '| task.closing | 3 | 0 | 0% | 0 | 13343 | 20 | 40000 | 40000 | 1 | - | - |',
    );
  });

  it('exposes the stats in the JSON output', () => {
    const json = JSON.parse(JSON.stringify(summarize(events([10, 20, 40000]))));
    expect(json.all).toMatchObject({ medianMs: 20, p90Ms: 40000, maxMs: 40000, over30s: 1 });
  });
});

describe('initiative and repo filters', () => {
  const line = (extra) => JSON.stringify({ ts: '2026-12-01T00:00:00Z', event: 'task.closing', decision: 'allow', durationMs: 10, ...extra });
  const input = [
    line({ repo: 'a', initiative: 'init-1' }),
    line({ repo: 'b', repos: ['b', 'a'], initiative: 'init-2', initiatives: ['init-2', 'init-1'] }),
    line({ repo: 'b', initiative: 'init-2' }),
    line({ repo: 'b' }),
  ];

  it('--initiative keeps events concerning that initiative, including the array form', () => {
    const s = summarize(input, { initiative: 'init-1' });
    expect(s.total).toBe(2);
    expect(s.initiative).toBe('init-1');
  });

  it('--repo matches an event whose repos array contains the name', () => {
    expect(summarize(input, { repo: 'a' }).total).toBe(2);
    expect(summarize(input, { repo: 'b' }).total).toBe(3);
  });

  it('filters combine, and the array form counts once per initiative', () => {
    expect(summarize(input, { repo: 'a', initiative: 'init-2' }).total).toBe(1);
    const by = Object.fromEntries(summarize(input).byInitiative.map((a) => [a.key, a.count]));
    expect(by).toEqual({ 'init-2': 2, 'init-1': 2, '-': 1 });
  });

  it('the CLI prints the summary as JSON with --json and applies the filters', () => {
    const r = spawnSync(process.execPath, [cli, '--log', fixture, '--repo', 'example-web', '--json'], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.repo).toBe('example-web');
    expect(out.total).toBe(4);
  });
});
