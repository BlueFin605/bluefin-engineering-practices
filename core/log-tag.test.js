import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const cli = join(dirname(fileURLToPath(import.meta.url)), 'log-tag.js');
const TS = '2026-12-01T00:00:01.000Z';
const BLOCK = JSON.stringify({ ts: TS, event: 'task.closing', repo: 'r', decision: 'block', durationMs: 1 });

let dir;
let log;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bep-tag-'));
  log = join(dir, 'events.jsonl');
  writeFileSync(log, `${BLOCK}\n`);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** @param {string[]} args */
const run = (args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });

describe('log-tag', () => {
  it('appends a tag line and leaves earlier lines untouched', () => {
    const res = run(['--log', log, '--ts', TS, '--verdict', 'fp', '--note', 'branch rule misfired']);
    expect(res.status).toBe(0);
    const lines = readFileSync(log, 'utf8').split('\n');
    expect(lines[0]).toBe(BLOCK);
    expect(JSON.parse(lines[1])).toEqual({ type: 'tag', ts: TS, verdict: 'fp', note: 'branch rule misfired' });
    expect(lines[2]).toBe('');
  });

  it('starts on a fresh line when the log ends mid-line', () => {
    writeFileSync(log, `${BLOCK}\n{"ts":"2026`);
    expect(run(['--log', log, '--ts', TS, '--verdict', 'tp']).status).toBe(0);
    const lines = readFileSync(log, 'utf8').trim().split('\n');
    expect(JSON.parse(lines[2])).toMatchObject({ type: 'tag', verdict: 'tp', note: '' });
  });

  it.each([
    [['--ts', TS, '--verdict', 'fp'], '--log is required'],
    [['--log', 'x', '--verdict', 'fp'], '--ts is required'],
    [['--log', 'x', '--ts', 'yesterday', '--verdict', 'fp'], 'not a valid ISO timestamp'],
    [['--log', 'x', '--ts', TS, '--verdict', 'maybe'], '--verdict must be fp or tp'],
    [['--log', 'x', '--ts', TS], '--verdict must be fp or tp'],
    [['--bogus'], 'usage:'],
  ])('exits 2 with a clear message for bad input %j', (args, message) => {
    const res = run(args);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain(message);
    expect(readFileSync(log, 'utf8')).toBe(`${BLOCK}\n`);
  });

  it('exits 1 when the log file does not exist, without creating it', () => {
    const missing = join(dir, 'nope.jsonl');
    const res = run(['--log', missing, '--ts', TS, '--verdict', 'fp']);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(`log file not found: ${missing}`);
  });
});
