import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { buildPrompt, review } from './reviewer.js';

const input = { checklist: 'C1 stories testable', artifacts: [{ name: 'plan.yaml', text: 'project: X' }], spec: 'the spec' };
const GOOD = { pass: false, findings: [{ severity: 'must-fix', item: 'acceptance', message: 'vague' }] };

/** Stub spawn: emits `stdout`, then closes with `code`. `hang` never closes. */
function stubSpawn({ stdout = '', stderr = '', code = 0, hang = false, error } = {}) {
  /** @type {any} */
  const calls = { args: [], opts: undefined, stdin: '', killed: false };
  const spawn = (bin, args, opts) => {
    calls.bin = bin;
    calls.args = args;
    calls.opts = opts;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end: (t) => { calls.stdin = t; } };
    child.kill = () => { calls.killed = true; };
    setImmediate(() => {
      if (error) return child.emit('error', error);
      if (hang) return;
      if (stdout) child.stdout.emit('data', stdout);
      if (stderr) child.stderr.emit('data', stderr);
      child.emit('close', code);
    });
    return child;
  };
  return { spawn, calls };
}

const out = (over = {}) => JSON.stringify({ type: 'result', is_error: false, structured_output: GOOD, usage: { input_tokens: 2, cache_creation_input_tokens: 1507, cache_read_input_tokens: 0, output_tokens: 326 }, total_cost_usd: 0.0093, duration_ms: 4100, ...over });
const run = (stub, opts = {}) => review(input, { spawn: stub.spawn, bin: 'claude', ...opts });

describe('buildPrompt repo visibility', () => {
  const base = { checklist: 'C', artifacts: [{ name: 'a', text: 'x' }], kind: 'pull-request' };
  it('renders the repo and visibility before the checklist', () => {
    const p = buildPrompt({ ...base, repo: { name: 'acme/widgets', visibility: 'PRIVATE' } });
    expect(p).toContain('acme/widgets');
    expect(p).toContain('PRIVATE');
    expect(p.indexOf('PRIVATE')).toBeLessThan(p.indexOf('# Review checklist'));
  });
  it('says unknown visibility must be treated as public', () => {
    const p = buildPrompt({ ...base, repo: { name: 'unknown', visibility: 'unknown' } });
    expect(p).toMatch(/unknown[\s\S]*public/i);
  });
  it('adds nothing when no repo is given', () => {
    expect(buildPrompt(base)).not.toContain('# Repository');
  });
});

describe('review', () => {
  it('parses structured output', async () => {
    const r = await run(stubSpawn({ stdout: out() }));
    expect(r).toMatchObject({ ok: true, pass: false, findings: GOOD.findings });
  });

  it('extracts usage, tokens and cost', async () => {
    const r = await run(stubSpawn({ stdout: out() }));
    expect(r).toMatchObject({ tokens: 1835, costUsd: 0.0093, durationMs: 4100, usage: { output_tokens: 326 } });
  });

  it('parses fenced JSON from the result text when there is no structured output', async () => {
    const result = 'Here you go:\n```json\n' + JSON.stringify({ pass: true, findings: [] }) + '\n```';
    const r = await run(stubSpawn({ stdout: out({ structured_output: undefined, result }) }));
    expect(r).toMatchObject({ ok: true, pass: true, findings: [] });
  });

  it('finds the result in an array of events (verbose setting)', async () => {
    const r = await run(stubSpawn({ stdout: JSON.stringify([{ type: 'system' }, JSON.parse(out())]) }));
    expect(r).toMatchObject({ ok: true, pass: false });
  });

  it('is unavailable on unparseable output', async () => {
    expect(await run(stubSpawn({ stdout: 'not json at all' }))).toEqual({ ok: false, reason: 'output is not JSON' });
    const r = await run(stubSpawn({ stdout: out({ structured_output: undefined, result: 'looks fine to me' }) }));
    expect(r).toEqual({ ok: false, reason: 'unparseable reviewer output' });
  });

  it('is unavailable when findings are malformed', async () => {
    const bad = { pass: true, findings: [{ severity: 'huge', item: 'x', message: 'y' }] };
    expect((await run(stubSpawn({ stdout: out({ structured_output: bad }) }))).ok).toBe(false);
  });

  it('is unavailable on is_error', async () => {
    const r = await run(stubSpawn({ stdout: out({ is_error: true, result: 'boom' }) }));
    expect(r).toMatchObject({ ok: false });
    expect(r.reason).toContain('boom');
  });

  it('is unavailable on a non-zero exit', async () => {
    const r = await run(stubSpawn({ code: 1, stderr: 'login required' }));
    expect(r).toMatchObject({ ok: false });
    expect(r.reason).toContain('code 1');
    expect(r.reason).toContain('login required');
  });

  it('is unavailable on timeout, and kills the child', async () => {
    const stub = stubSpawn({ hang: true });
    const r = await run(stub, { timeoutMs: 20 });
    expect(r).toMatchObject({ ok: false });
    expect(r.reason).toContain('timed out');
    expect(stub.calls.killed).toBe(true);
  });

  it('is unavailable, not crashed, when writing the prompt fails asynchronously (EPIPE)', async () => {
    const spawn = () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = new EventEmitter();
      child.stdin.end = () => setImmediate(() => child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })));
      child.kill = () => {};
      return child;
    };
    const r = await review(input, { spawn, bin: 'claude', timeoutMs: 5000 });
    expect(r).toEqual({ ok: false, reason: 'cannot write prompt: write EPIPE' });
  });

  it('is unavailable when claude cannot be started', async () => {
    const r = await run(stubSpawn({ error: new Error('spawn claude ENOENT') }));
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('ENOENT');
    expect((await review(input, { spawn: () => { throw new Error('nope'); } })).ok).toBe(false);
  });

  it('passes BEP_REVIEWER=1 in the environment', async () => {
    const stub = stubSpawn({ stdout: out() });
    await run(stub, { env: { PATH: 'x', KEEP: 'y' } });
    expect(stub.calls.opts.env).toMatchObject({ BEP_REVIEWER: '1', KEEP: 'y' });
  });

  it('runs sonnet with no tools, safe mode, a schema, and no shell', async () => {
    const stub = stubSpawn({ stdout: out() });
    await run(stub);
    const a = stub.calls.args;
    expect(a).toEqual(expect.arrayContaining(['-p', '--output-format', 'json', '--no-session-persistence', '--safe-mode']));
    expect(a[a.indexOf('--model') + 1]).toBe('sonnet');
    expect(a[a.indexOf('--tools') + 1]).toBe('');
    expect(() => JSON.parse(a[a.indexOf('--json-schema') + 1])).not.toThrow();
    expect(stub.calls.opts.shell).toBeUndefined();
  });

  it('sends the checklist, artifacts and spec on stdin', async () => {
    const stub = stubSpawn({ stdout: out() });
    await run(stub);
    expect(stub.calls.stdin).toBe(buildPrompt(input));
    expect(stub.calls.stdin).toContain('C1 stories testable');
    expect(stub.calls.stdin).toContain('project: X');
    expect(stub.calls.stdin).toContain('the spec');
  });
});
