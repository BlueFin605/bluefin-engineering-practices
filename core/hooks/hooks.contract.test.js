import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, '..', '..', 'test', 'fixtures', 'hooks');
const STOP = join(here, 'stop.js');
const POST = join(here, 'post-tool-use.js');

let work;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'bep-hook-'));
  mkdirSync(join(work, 'repo-x', 'src'), { recursive: true });
  writeFileSync(join(work, 'repo-x', '.git'), 'gitdir: elsewhere');
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

const cwd = () => join(work, 'repo-x').replace(/\\/g, '/');
const fixture = (name) => readFileSync(join(fixtures, `${name}.json`), 'utf8').replaceAll('__CWD__', cwd());

function run(script, input, args = [], env = {}) {
  const r = spawnSync(process.execPath, [script, ...args], {
    input,
    encoding: 'utf8',
    env: { ...process.env, BEP_REVIEWER: '', CLAUDE_PROJECT_DIR: '', ...env },
  });
  return { stdout: r.stdout, stderr: r.stderr, status: r.status };
}

const readLog = (file) => readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

describe('stop.js', () => {
  it.each(['stop', 'stop-active'])('allows (%s): no output, exit 0, one allow line logged', (name) => {
    const log = join(work, 'logs', 'events.jsonl');
    const r = run(STOP, fixture(name), ['--log', log]);
    expect(r).toMatchObject({ stdout: '', status: 0 });
    const lines = readLog(log);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ event: 'task.closing', repo: 'repo-x', decision: 'allow', checks: [] });
    expect(typeof lines[0].durationMs).toBe('number');
  });

  it('BEP_REVIEWER=1 short-circuits with no output and no log', () => {
    const log = join(work, 'events.jsonl');
    const r = run(STOP, fixture('stop'), ['--log', log], { BEP_REVIEWER: '1' });
    expect(r).toMatchObject({ stdout: '', status: 0 });
    expect(existsSync(log)).toBe(false);
  });

  it('fails open on bad config and bad stdin', () => {
    const bad = run(STOP, fixture('stop'), ['--bogus']);
    expect(bad.status).toBe(0);
    expect(JSON.parse(bad.stdout).systemMessage).toMatch(/Stop hook failed/);
    const r = run(STOP, 'not json');
    expect(r.status).toBe(0);
    expect(r.stderr).toMatch(/failed open/);
  });

  it('asks on PreToolUse for bad config and bad stdin', () => {
    const pre = join(dirname(STOP), 'pre-tool-use.js');
    for (const r of [run(pre, fixture('stop'), ['--bogus']), run(pre, 'not json')]) {
      expect(r.status).toBe(0);
      expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe('ask');
    }
  });

  it('reads config from BEP_CONFIG, CLI args winning', () => {
    const fromFile = join(work, 'file.jsonl');
    const fromCli = join(work, 'cli.jsonl');
    const cfg = join(work, 'bep.json');
    writeFileSync(cfg, JSON.stringify({ log: fromFile }));
    run(STOP, fixture('stop'), [], { BEP_CONFIG: cfg });
    expect(existsSync(fromFile)).toBe(true);
    run(STOP, fixture('stop'), ['--log', fromCli], { BEP_CONFIG: cfg });
    expect(existsSync(fromCli)).toBe(true);
  });

  it('resolves relative paths against the payload cwd', () => {
    run(STOP, fixture('stop'), ['--log', 'rel/events.jsonl']);
    expect(existsSync(join(work, 'repo-x', 'rel', 'events.jsonl'))).toBe(true);
  });
});

describe('post-tool-use.js', () => {
  const args = () => ['--pack', join(fixtures, 'pack'), '--adapter', join(fixtures, 'test-adapter.js')];

  it('returns additionalContext for a pack piece subscribed via an adapter', () => {
    const log = join(work, 'events.jsonl');
    const r = run(POST, fixture('post-tool-use-write'), [...args(), '--log', log]);
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.hookSpecificOutput.hookEventName).toBe('PostToolUse');
    expect(out.hookSpecificOutput.additionalContext).toContain('Prefer small modules.');
    expect(readLog(log)).toMatchObject([{ event: 'file.changed', repo: 'repo-x', decision: 'allow' }]);
  });

  it('is silent when the adapter maps no event (Bash)', () => {
    const log = join(work, 'events.jsonl');
    const r = run(POST, fixture('post-tool-use-bash'), [...args(), '--log', log]);
    expect(r).toMatchObject({ stdout: '', status: 0 });
    expect(existsSync(log)).toBe(false);
  });

  it('is silent when no piece matches the changed file', () => {
    const input = fixture('post-tool-use-write').replaceAll('src/app.ts', 'docs/a.md');
    expect(run(POST, input, args())).toMatchObject({ stdout: '', status: 0 });
  });

  it('BEP_REVIEWER=1 short-circuits', () => {
    const r = run(POST, fixture('post-tool-use-write'), args(), { BEP_REVIEWER: '1' });
    expect(r).toMatchObject({ stdout: '', status: 0 });
  });
});
