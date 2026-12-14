import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mapEvents } from './core-adapter.js';
import { defaultHandlers } from './handlers.js';
import { runHook } from './run.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const validPlan = readFileSync(join(root, 'test', 'fixtures', 'work-breakdown', 'valid.yaml'), 'utf8');
const DIR = 'aidlc/spaces/default/intents/x/inception/delivery-planning';
const PLAN = `${DIR}/plan.yaml`;

let cwd;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'bep-written-')).replace(/\\/g, '/');
  mkdirSync(join(cwd, DIR), { recursive: true });
  writeFileSync(join(cwd, PLAN), validPlan);
  mkdirSync(join(cwd, '.bep'), { recursive: true });
  writeFileSync(join(cwd, '.bep', 'pending-plans.json'), JSON.stringify({ pending: { [PLAN]: 0 } }));
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

function mockJira({ failComment = false } = {}) {
  const calls = [];
  let n = 100;
  const fetch = async (url, init) => {
    const path = new URL(url).pathname;
    calls.push({ method: init.method, path });
    const reply = (status, data) => ({ ok: status < 400, status, text: async () => (data ? JSON.stringify(data) : '') });
    if (/\/comment$/.test(path)) return failComment ? reply(500, { errorMessages: ['down'] }) : reply(201, { id: '10360' });
    if (init.method === 'POST') return reply(201, { key: `BEP-${n++}` });
    return reply(204);
  };
  return { fetch, calls };
}
const creates = (jira) => jira.calls.filter((c) => c.method === 'POST' && !/\/comment$/.test(c.path));
const PASS = { ok: true, pass: true, findings: [], tokens: 10, costUsd: 0 };
const FAIL = { ok: true, pass: false, findings: [{ severity: 'must-fix', item: 'acceptance', message: 'AC is vague' }] };

const run = (file, jira, review = async () => PASS) =>
  runHook('PostToolUse', { hook_event_name: 'PostToolUse', session_id: 's1', cwd, tool_name: 'Write', tool_input: { file_path: file }, tool_response: {} }, {
    log: join(cwd, '.bep', 'log.jsonl'),
    projectDir: cwd,
    review,
    jira: { site: 'https://x.atlassian.net', credential: 'c', getAuth: () => 'Basic zzz', fetch: jira.fetch },
  });
const ctxOf = (file) => ({ event: 'plan.written', data: { file }, payload: {}, cwd, stateDir: join(cwd, '.bep'), getPieces: () => [] });

describe('plan.written mapping', () => {
  it('maps a Write/Edit/MultiEdit of plan.yaml', () => {
    for (const tool_name of ['Write', 'Edit', 'MultiEdit']) {
      const ev = mapEvents('PostToolUse', { tool_name, cwd, tool_input: { file_path: `${cwd}/${PLAN}` } });
      expect(ev).toEqual([{ event: 'plan.written', data: { file: `${cwd}/${PLAN}` } }]);
    }
  });
  it('ignores other files and tools', () => {
    expect(mapEvents('PostToolUse', { tool_name: 'Write', cwd, tool_input: { file_path: `${cwd}/${DIR}/bolt-plan.md` } })).toEqual([]);
    expect(mapEvents('PostToolUse', { tool_name: 'Read', cwd, tool_input: { file_path: `${cwd}/${PLAN}` } })).toEqual([]);
  });
});

describe('plan.written handler (PostToolUse)', () => {
  it('syncs a pending plan once, writes keys back, keeps it pending for the Stop backstop', async () => {
    const jira = mockJira();
    const out = await run(`${cwd}/${PLAN}`, jira);
    expect(out.output).toBeNull();
    expect(creates(jira).length).toBeGreaterThan(0);
    expect(readFileSync(join(cwd, PLAN), 'utf8')).toContain('BEP-100');
    expect(Object.keys(JSON.parse(readFileSync(join(cwd, '.bep', 'pending-plans.json'), 'utf8')).pending)).toHaveLength(1);
  });

  it('a second Write with unchanged content does not sync again', async () => {
    const jira = mockJira();
    await run(`${cwd}/${PLAN}`, jira);
    const before = jira.calls.length;
    await run(`${cwd}/${PLAN}`, jira);
    expect(jira.calls.length).toBe(before);
  });

  it('an invalid plan returns the errors as additionalContext and does not sync', async () => {
    writeFileSync(join(cwd, PLAN), 'epic: {}\n');
    const jira = mockJira();
    const out = await run(`${cwd}/${PLAN}`, jira);
    expect(out.output.hookSpecificOutput.additionalContext).toContain('plan.yaml');
    expect(out.output.decision).toBeUndefined();
    expect(jira.calls).toHaveLength(0);
  });

  it('must-fix review findings come back as additionalContext, not a block', async () => {
    const jira = mockJira();
    const out = await run(`${cwd}/${PLAN}`, jira, async () => FAIL);
    expect(out.output.decision).toBeUndefined();
    expect(out.output.hookSpecificOutput.additionalContext).toContain('AC is vague');
  });

  it('a failed comment post comes back as a systemMessage; success logs the comment id', async () => {
    const bad = await run(`${cwd}/${PLAN}`, mockJira({ failComment: true }));
    expect(bad.output.systemMessage).toContain('could not post the plan review comment');
    writeFileSync(join(cwd, PLAN), validPlan);
    rmSync(join(cwd, '.bep', 'reviews.json'), { force: true });
    const ok = await defaultHandlers['plan.written']({ ...ctxOf(`${cwd}/${PLAN}`), jira: { site: 'https://x.atlassian.net', credential: 'c', getAuth: () => 'Basic zzz', fetch: mockJira().fetch }, review: async () => PASS });
    expect(ok.checks).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'plan-comment', ok: true, commentId: '10360' })]));
    expect(ok.systemMessage).toBeUndefined();
  });

  it('words the must-fix message cleanly for the approval step', async () => {
    const out = await run(`${cwd}/${PLAN}`, mockJira(), async () => FAIL);
    const text = out.output.hookSpecificOutput.additionalContext;
    expect(text).toContain('Fix plan.yaml before asking for approval.');
    expect(text).not.toContain('and before asking');
    expect(text).not.toContain('stop again');
  });

  it('words the needs-initiative message cleanly for the approval step', async () => {
    const project = /^project:\s*(\S+)/m.exec(validPlan)?.[1];
    const jira = { site: 'https://x.atlassian.net', credential: 'c', getAuth: () => 'Basic zzz', fetch: mockJira().fetch };
    const r = await defaultHandlers['plan.written']({ ...ctxOf(`${cwd}/${PLAN}`), jira, review: async () => PASS, repos: [{ project, active: 'init-someone-else' }] });
    expect(r.additionalContext).toContain('did not run');
    expect(r.additionalContext).toContain('Fix plan.yaml before asking for approval.');
    expect(r.additionalContext).not.toContain('and before asking');
    expect(r.additionalContext).not.toContain('stop again');
  });

  it('ignores a plan.yaml that is not pending', async () => {
    const jira = mockJira();
    const r = await defaultHandlers['plan.written'](ctxOf(`${cwd}/other/plan.yaml`));
    expect(r).toEqual({ decision: 'allow' });
    expect(jira.calls).toHaveLength(0);
  });
});
