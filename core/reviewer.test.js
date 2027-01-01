import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { buildPrompt, review, reviewWithConfirmation } from './reviewer.js';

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

  it("gives Claude's own error when it exits non-zero with it on stdout (an expired login)", async () => {
    const message = 'Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again';
    const stdout = JSON.stringify([{ type: 'system', subtype: 'init' }, { type: 'result', subtype: 'success', is_error: true, result: message }]);
    expect(await run(stubSpawn({ code: 1, stdout }))).toEqual({ ok: false, reason: `claude exited with code 1: ${message}` });
  });

  it("prefers Claude's own error to a warning on stderr", async () => {
    const r = await run(stubSpawn({ code: 1, stderr: 'warning: slow disk', stdout: out({ is_error: true, result: 'login expired' }) }));
    expect(r.reason).toBe('claude exited with code 1: login expired');
  });

  it('still reports the exit code when stdout holds no error text', async () => {
    for (const stdout of ['null', '[]', out({ is_error: true, result: undefined })]) {
      expect(await run(stubSpawn({ code: 1, stdout }))).toEqual({ ok: false, reason: 'claude exited with code 1' });
    }
  });

  it('gives plain text on stdout when stderr is empty', async () => {
    expect((await run(stubSpawn({ code: 1, stdout: 'unknown option --x\n' }))).reason).toBe('claude exited with code 1: unknown option --x');
    expect((await run(stubSpawn({ code: 1, stdout: 'noise', stderr: 'real' }))).reason).toBe('claude exited with code 1: real');
  });

  it('never passes a non-zero exit, even with a passing verdict on stdout', async () => {
    const r = await run(stubSpawn({ code: 1, stdout: out({ structured_output: { pass: true, findings: [] }, result: 'fine' }) }));
    expect(r.ok).toBe(false);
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

describe('reviewWithConfirmation policy', () => {
  const must = (itemId, item = `item ${itemId}`) => ({ severity: 'must-fix', item, itemId, message: 'm' });
  const pass = { ok: true, pass: true, findings: [{ severity: 'note', item: 'n', itemId: 1, message: 'm' }], tokens: 100, costUsd: 0.01 };
  const fail = (...fs) => ({ ok: true, pass: false, findings: fs, tokens: 100, costUsd: 0.01 });
  /** @param {any[]} results */
  const seq = (...results) => {
    const calls = [];
    const fn = async (_input, opts) => { calls.push(opts); return results[Math.min(calls.length - 1, results.length - 1)]; };
    return { fn, calls };
  };
  const run = (s, extra = {}) => reviewWithConfirmation(input, { review: s.fn, timeoutMs: 5, ...extra });

  it('does not re-run a pass', async () => {
    const s = seq(pass);
    const r = await run(s);
    expect(s.calls).toHaveLength(1);
    expect(r.confirmation).toBeUndefined();
  });

  it('does not re-run a failure on two distinct items, even with several findings on one of them', async () => {
    const s = seq(fail(must(2), must(2), must(3)));
    const r = await run(s);
    expect(s.calls).toHaveLength(1);
    expect(r.pass).toBe(false);
  });

  it('re-runs a failure on one item (several findings, one itemId); a failing re-run blocks and sums spend', async () => {
    const s = seq(fail(must(7), must(7)), fail(must(7)));
    const r = await run(s);
    expect(s.calls).toHaveLength(2);
    expect(r.ok && r.findings).toHaveLength(1);
    expect(r.confirmation).toEqual({ ran: true, verdict: 'fail', firstRunItemIds: [7] });
    expect(r.ok && r.costUsd).toBeCloseTo(0.02);
    expect(r.ok && r.tokens).toBe(200);
  });

  it('turns a failure into a non-blocking pass with a note when the re-run passes', async () => {
    const s = seq(fail(must(7)), pass);
    const r = await run(s);
    expect(r.ok && r.findings.some((f) => f.severity === 'must-fix')).toBe(false);
    expect(r.confirmation).toMatchObject({ ran: true, verdict: 'pass', firstRunItemIds: [7] });
    expect(r.confirmation?.note).toContain('item 7');
    expect(r.confirmation?.note).toContain('confirmation run did not');
  });

  it('keeps the original failure when the re-run errors (fail closed)', async () => {
    const first = fail(must(7));
    const r = await run(seq(first, { ok: false, reason: 'timed out' }));
    expect(r.ok && r.pass).toBe(false);
    expect(r.ok && r.findings).toEqual(first.findings);
    expect(r.confirmation).toEqual({ ran: true, verdict: 'error', firstRunItemIds: [7] });
  });

  it('counts one null-itemId finding as one item (re-runs) and two as two (does not)', async () => {
    const one = seq(fail(must(null, 'boundary')), pass);
    const r = await run(one);
    expect(one.calls).toHaveLength(2);
    expect(r.confirmation?.note).toContain('"boundary"');
    const two = seq(fail(must(null, 'a'), must(null, 'b')));
    await run(two);
    expect(two.calls).toHaveLength(1);
    const mixed = seq(fail(must(null, 'a'), must(4)));
    await run(mixed);
    expect(mixed.calls).toHaveLength(1);
  });

  it('ignores should-fix findings when counting items and returns the first result when the first run errors', async () => {
    const s = seq(fail(must(2), { severity: 'should-fix', item: 'x', itemId: 3, message: 'm' }), pass);
    await run(s);
    expect(s.calls).toHaveLength(2);
    const down = seq({ ok: false, reason: 'boom' });
    expect(await run(down)).toEqual({ ok: false, reason: 'boom' });
    expect(down.calls).toHaveLength(1);
  });

  it('skips the re-run when rerunOpts returns null, and passes its options to the second run', async () => {
    const s = seq(fail(must(7)));
    const r = await run(s, { rerunOpts: () => null });
    expect(s.calls).toHaveLength(1);
    expect(r.confirmation).toEqual({ ran: false });
    const t = seq(fail(must(7)), pass);
    await run(t, { rerunOpts: () => ({ timeoutMs: 99 }) });
    expect(t.calls[1]).toEqual({ timeoutMs: 99 });
  });
});

describe('reviewer schema and prompt carry itemId', () => {
  it('asks for itemId in the schema and the prompt, and accepts integer or null', async () => {
    const out = { structured_output: { pass: true, findings: [{ severity: 'note', item: 'a', itemId: null, message: 'm' }, { severity: 'note', item: 'b', itemId: 3, message: 'm' }] } };
    const { spawn, calls } = stubSpawn({ stdout: JSON.stringify(out) });
    const r = await review(input, { spawn, bin: 'claude' });
    expect(r.ok).toBe(true);
    const schema = JSON.parse(calls.args[calls.args.indexOf('--json-schema') + 1]);
    expect(schema.properties.findings.items.required).toContain('itemId');
    expect(schema.properties.findings.items.properties.itemId.type).toEqual(['integer', 'null']);
    expect(buildPrompt(input)).toContain('itemId');
  });

  it('rejects a non-integer itemId as unparseable output', async () => {
    const out = { structured_output: { pass: true, findings: [{ severity: 'note', item: 'a', itemId: 'three', message: 'm' }] } };
    const r = await review(input, { spawn: stubSpawn({ stdout: JSON.stringify(out) }).spawn, bin: 'claude' });
    expect(r).toEqual({ ok: false, reason: 'unparseable reviewer output' });
  });
});
