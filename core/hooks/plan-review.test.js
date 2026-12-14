import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultHandlers } from './handlers.js';
import { runHook } from './run.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const validPlan = readFileSync(join(root, 'test', 'fixtures', 'work-breakdown', 'valid.yaml'), 'utf8');
const DIR = 'aidlc/spaces/default/intents/x/inception/delivery-planning';
const PLAN = `${DIR}/plan.yaml`;

let cwd;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'bep-review-')).replace(/\\/g, '/');
  mkdirSync(join(cwd, DIR), { recursive: true });
  writeFileSync(join(cwd, PLAN), validPlan);
  mkdirSync(join(cwd, '.bep'), { recursive: true });
  writeFileSync(join(cwd, '.bep', 'pending-plans.json'), JSON.stringify({ pending: { [PLAN]: 0 } }));
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

/** Mock Jira: creates get sequential keys; records calls. */
function mockJira({ failComment = false, failCreate = false } = {}) {
  const calls = [];
  let n = 100;
  const fetch = async (url, init) => {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path, body });
    const reply = (status, data) => ({ ok: status < 400, status, text: async () => (data ? JSON.stringify(data) : '') });
    if (/\/comment$/.test(path)) return failComment ? reply(500, { errorMessages: ['down'] }) : reply(201, { id: '10360' });
    if (init.method === 'POST') return failCreate ? reply(400, { errorMessages: ['bad'] }) : reply(201, { key: `BEP-${n++}` });
    return reply(204);
  };
  return { fetch, calls };
}

const reviewer = (result) => {
  const seen = { calls: 0, input: undefined, opts: undefined };
  const fn = async (input, opts) => {
    seen.calls += 1;
    seen.input = input;
    seen.opts = opts;
    return typeof result === 'function' ? result() : result;
  };
  return { fn, seen };
};
const PASS = { ok: true, pass: true, findings: [{ severity: 'note', item: 'size', message: 'fine' }], tokens: 1800, costUsd: 0.01 };
const FAIL_TWO = { ok: true, pass: false, findings: [{ severity: 'must-fix', item: 'acceptance', itemId: 2, message: 'AC is vague' }, { severity: 'must-fix', item: 'docs', itemId: 4, message: 'no docs task' }] };
const FAIL = { ok: true, pass: false, findings: [{ severity: 'must-fix', item: 'acceptance', message: 'AC is vague' }, { severity: 'should-fix', item: 'docs', message: 'add a docs task' }] };

const stop = (review, jira, extra = {}) =>
  defaultHandlers['task.closing']({
    event: 'task.closing', data: {}, payload: {}, cwd, stateDir: join(cwd, '.bep'), getPieces: () => [], review,
    jira: jira && { site: 'https://x.atlassian.net', credential: 'c', getAuth: () => 'Basic zzz', fetch: jira.fetch },
    ...extra,
  });
const abs = (p) => `${cwd}/${p}`;
const pending = () => JSON.parse(readFileSync(join(cwd, '.bep', 'pending-plans.json'), 'utf8')).pending;
const comments = (jira) => jira.calls.filter((c) => /\/comment$/.test(c.path));

describe('plan review in task.closing', () => {
  it('syncs, reviews, posts one comment on the Epic, clears pending and reports tokens and cost', async () => {
    const jira = mockJira();
    const rv = reviewer(PASS);
    const r = await stop(rv.fn, jira);
    expect(r.decision).toBe('allow');
    expect(r.tokens).toBe(1800);
    expect(r.costUsd).toBe(0.01);
    expect(pending()).toEqual({});
    expect(comments(jira)).toHaveLength(1);
    expect(comments(jira)[0].path).toContain('/issue/BEP-100/comment');
    expect(JSON.stringify(comments(jira)[0].body)).toContain('Plan review: PASS');
    expect(rv.seen.input.artifacts[0].text).toContain('BEP-100');
    expect(rv.seen.input.checklist).toContain('Human-owner tasks are separated');
    expect(rv.seen.input.checklist).not.toMatch(/\bDean\b/);
    expect(rv.seen.opts.timeoutMs).toBe(100000);
  });

  it('passes humanLabel from the hook context into the Jira create requests', async () => {
    const jira = mockJira();
    await stop(reviewer(PASS).fn, jira, { humanLabel: 'owner-x' });
    const creates = jira.calls.filter((c) => c.method === 'POST' && !/\/comment$/.test(c.path));
    expect(creates.some((c) => (c.body.fields.labels ?? []).includes('owner-x'))).toBe(true);
    expect(creates.some((c) => (c.body.fields.labels ?? []).includes('human'))).toBe(false);
  });

  it('blocks with the findings on a must-fix, still posts the comment, keeps the plan pending', async () => {
    const jira = mockJira();
    const r = await stop(reviewer(FAIL).fn, jira);
    expect(r.decision).toBe('block');
    expect(r.reason).toContain('AC is vague');
    expect(r.reason).toContain('add a docs task');
    expect(r.checks).toContainEqual(expect.objectContaining({ name: 'plan-review', mustFix: 1, mustFixFindings: [{ item: 'acceptance', message: 'AC is vague' }] }));
    expect(JSON.stringify(comments(jira)[0].body)).toContain('Plan review: FAIL');
    expect(pending()[abs(PLAN)]).toBe(1);
  });

  it('does not review again when the plan is unchanged since a passing review', async () => {
    const jira = mockJira();
    const rv = reviewer(PASS);
    await stop(rv.fn, jira);
    writeFileSync(join(cwd, '.bep', 'pending-plans.json'), JSON.stringify({ pending: { [PLAN]: 0 } }));
    const r = await stop(rv.fn, jira);
    expect(r.decision).toBe('allow');
    expect(rv.seen.calls).toBe(1);
    expect(comments(jira)).toHaveLength(1);
    expect(pending()).toEqual({});
  });

  it('re-blocks an unchanged plan after a failing review with the stored findings, no reviewer call; reviews again after an edit', async () => {
    const jira = mockJira();
    const rv = reviewer(() => (rv.seen.calls === 1 ? FAIL_TWO : PASS));
    expect((await stop(rv.fn, jira)).decision).toBe('block');
    const again = await stop(rv.fn, jira);
    expect(again.decision).toBe('block');
    expect(again.reason).toContain('AC is vague');
    expect(again.reason).toContain('unchanged since the last review');
    expect(rv.seen.calls).toBe(1);
    expect(comments(jira)).toHaveLength(1);
    writeFileSync(join(cwd, PLAN), readFileSync(join(cwd, PLAN), 'utf8').replace('Write schema', 'Write the schema').replace('after: Write schema', 'after: Write the schema'));
    expect((await stop(rv.fn, jira)).decision).toBe('allow');
    expect(rv.seen.calls).toBe(2);
  });

  it('confirms a single-item failure with one more run: a passing re-run allows with a note on the Epic', async () => {
    const jira = mockJira();
    const rv = reviewer(() => (rv.seen.calls === 1 ? { ...FAIL, findings: [{ ...FAIL.findings[0], itemId: 7 }] } : PASS));
    const r = await stop(rv.fn, jira);
    expect(r.decision).toBe('allow');
    expect(rv.seen.calls).toBe(2);
    expect(r.checks).toContainEqual(expect.objectContaining({ name: 'plan-review', ok: true, confirmation: expect.objectContaining({ ran: true, verdict: 'pass' }) }));
    expect(JSON.stringify(comments(jira)[0].body)).toContain('raised must-fix on item 7');
  });

  it('blocks when the confirmation run also fails', async () => {
    const rv = reviewer(FAIL);
    const r = await stop(rv.fn, mockJira());
    expect(r.decision).toBe('block');
    expect(rv.seen.calls).toBe(2);
    expect(r.checks).toContainEqual(expect.objectContaining({ name: 'plan-review', confirmation: expect.objectContaining({ ran: true, verdict: 'fail' }) }));
  });

  it('does not re-run a failure on two distinct checklist items', async () => {
    const rv = reviewer(FAIL_TWO);
    const r = await stop(rv.fn, mockJira());
    expect(r.decision).toBe('block');
    expect(rv.seen.calls).toBe(1);
  });

  it('does not re-sync an unchanged plan while its review keeps failing; re-syncs after an edit', async () => {
    const jira = mockJira();
    const rv = reviewer(FAIL);
    await stop(rv.fn, jira);
    const writes = () => jira.calls.filter((c) => (c.method === 'PUT' || c.method === 'POST') && !/\/comment$/.test(c.path)).length;
    const afterFirst = writes();
    expect(afterFirst).toBeGreaterThan(0);
    const again = await stop(rv.fn, jira);
    expect(again.decision).toBe('block');
    expect(writes()).toBe(afterFirst);
    expect(again.checks).toEqual(expect.arrayContaining([{ name: 'jira-sync', skipped: 'unchanged since last sync' }]));
    writeFileSync(join(cwd, PLAN), readFileSync(join(cwd, PLAN), 'utf8').replace('Write schema', 'Write the schema').replace('after: Write schema', 'after: Write the schema'));
    await stop(rv.fn, jira);
    expect(writes()).toBeGreaterThan(afterFirst);
  });

  it('escalates Jira issues under the epic that the plan no longer has', async () => {
    const jira = mockJira();
    const fetch = async (url, init) => (url.includes('/search/jql')
      ? { ok: true, status: 200, text: async () => JSON.stringify({ issues: [{ key: 'BEP-999' }] }) }
      : jira.fetch(url, init));
    const r = await stop(reviewer(PASS).fn, { ...jira, fetch });
    expect(r.decision).toBe('allow');
    expect(r.escalation).toContain('no longer in the plan (not deleted): BEP-999');
  });

  it('fails closed when the reviewer is unavailable', async () => {
    const jira = mockJira();
    const r = await stop(reviewer({ ok: false, reason: 'timed out after 100s' }).fn, jira);
    expect(r.decision).toBe('block');
    expect(r.reason).toContain('reviewer unavailable: timed out after 100s');
    expect(comments(jira)).toHaveLength(0);
    expect(pending()[abs(PLAN)]).toBe(1);
  });

  it('shares the loop guard: allows with an escalation after 3 blocks while stop_hook_active', async () => {
    const rv = reviewer({ ok: false, reason: 'down' });
    for (let i = 0; i < 3; i += 1) expect((await stop(rv.fn, mockJira(), { data: { stopHookActive: true } })).decision).toBe('block');
    const r = await stop(rv.fn, mockJira(), { data: { stopHookActive: true } });
    expect(r.decision).toBe('allow');
    expect(r.escalation).toContain('plan review still failing after 3 blocked attempts');
    expect(r.systemMessage).toContain('plan review still failing');
    expect(rv.seen.calls).toBe(3);
  });

  it('blocks with the error when the Jira sync fails, without reviewing', async () => {
    const rv = reviewer(PASS);
    const r = await stop(rv.fn, mockJira({ failCreate: true }));
    expect(r.decision).toBe('block');
    expect(r.reason).toContain('Jira sync');
    expect(rv.seen.calls).toBe(0);
    expect(pending()[abs(PLAN)]).toBe(1);
  });

  it('reviews without Jira config and escalates that sync was skipped', async () => {
    const rv = reviewer(PASS);
    const r = await stop(rv.fn, undefined);
    expect(r.decision).toBe('allow');
    expect(r.escalation).toContain('without Jira sync');
    expect(rv.seen.calls).toBe(1);
  });

  it('names the Jira config problem in the skipped-sync escalation', async () => {
    const rv = reviewer(PASS);
    const r = await stop(rv.fn, undefined, { jiraProblem: 'cannot read jira config nope.json' });
    expect(r.decision).toBe('allow');
    expect(r.escalation).toContain('ran without Jira sync (Jira config problem: cannot read jira config nope.json)');
  });

  it('escalates, but does not block, when the comment cannot be posted', async () => {
    const r = await stop(reviewer(PASS).fn, mockJira({ failComment: true }));
    expect(r.decision).toBe('allow');
    expect(r.escalation).toContain('could not post the plan review comment on BEP-100');
    expect(pending()).toEqual({});
  });

  it('returns a systemMessage when the comment cannot be posted, and logs the failed check', async () => {
    const r = await stop(reviewer(PASS).fn, mockJira({ failComment: true }));
    expect(r.systemMessage).toContain('could not post the plan review comment on BEP-100');
    expect(r.checks).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'plan-comment', ok: false, issue: 'BEP-100' })]));
  });

  it('logs the created comment id on success and sends no systemMessage', async () => {
    const r = await stop(reviewer(PASS).fn, mockJira());
    expect(r.checks).toEqual(expect.arrayContaining([{ name: 'plan-comment', ok: true, issue: 'BEP-100', commentId: '10360' }]));
    expect(r.systemMessage).toBeUndefined();
  });

  it('puts each finding item in the posted comment body', async () => {
    const jira = mockJira();
    await stop(reviewer(FAIL).fn, jira);
    const body = JSON.stringify(comments(jira)[0].body);
    expect(body).toContain('[acceptance] AC is vague');
    expect(body).toContain('[docs] add a docs task');
  });

  it('passes the spec named by plan.spec to the reviewer when it exists', async () => {
    mkdirSync(join(cwd, 'docs/engineering-practices/specs'), { recursive: true });
    writeFileSync(join(cwd, 'docs/engineering-practices/specs/design.md'), 'SPEC TEXT');
    const rv = reviewer(PASS);
    await stop(rv.fn, mockJira());
    expect(rv.seen.input.spec).toBe('SPEC TEXT');
  });

  it('logs costUsd through runHook', async () => {
    const log = join(cwd, '.bep', 'events.jsonl');
    await runHook('Stop', { cwd }, { log, review: reviewer(PASS).fn });
    const line = JSON.parse(readFileSync(log, 'utf8').trim().split('\n')[0]);
    expect(line).toMatchObject({ event: 'task.closing', decision: 'allow', tokens: 1800, costUsd: 0.01 });
  });

  it('defers sync and review when the hook deadline is near: allows, keeps the plan pending, says so', async () => {
    const jira = mockJira();
    const rv = reviewer(PASS);
    const r = await stop(rv.fn, jira, { deadline: Date.now() + 1000 });
    expect(r.decision).toBe('allow');
    expect(r.systemMessage).toContain('deferred');
    expect(rv.seen.calls).toBe(0);
    expect(jira.calls).toEqual([]);
    expect(pending()[abs(PLAN)]).toBe(0);
  });

  it('caps the reviewer timeout at the time left before the deadline', async () => {
    const rv = reviewer(PASS);
    await stop(rv.fn, mockJira(), { deadline: Date.now() + 50000 });
    expect(rv.seen.opts.timeoutMs).toBeLessThanOrEqual(45000);
  });

  it('defers the rest of the Jira sync when the deadline passes mid-sync', async () => {
    const rv = reviewer(PASS);
    const jira = mockJira();
    const realNow = Date.now;
    let offset = 0;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
    // Each Jira call "takes" 6s, so the third item no longer fits before the deadline.
    const slow = { ...jira, fetch: async (url, init) => { offset += 6000; return jira.fetch(url, init); } };
    try {
      const r = await stop(rv.fn, slow, { deadline: realNow() + 25000 });
      expect(r.decision).toBe('allow');
      expect(r.systemMessage).toContain('the rest of the Jira sync');
      expect(jira.calls).toHaveLength(2);
      expect(rv.seen.calls).toBe(0);
      expect(pending()[abs(PLAN)]).toBe(0);
    } finally {
      now.mockRestore();
    }
  });
});
