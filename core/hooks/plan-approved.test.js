import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseConfig } from './config.js';
import { readFileSync } from 'node:fs';
import { defaultHandlers } from './handlers.js';

const DIR = 'aidlc/spaces/default/intents/x/inception/delivery-planning';

const PLAN = `project: BEP
initiative: init-x
spec: s.md
epic: { title: E, description: d, key: BEP-1 }
stories:
  - title: S1
    scope: s
    key: BEP-2
    tasks:
      - { title: A, description: d, files: [], acceptance: [a], owner: claude, key: BEP-3 }
      - { title: B, description: d, files: [], acceptance: [a], owner: claude, key: BEP-4, after: A }
  - title: S2
    scope: s
    key: BEP-5
    tasks:
      - { title: Merge, description: d, files: [], acceptance: [a], owner: human, key: BEP-6, after: BEP-4 }
  - title: S3
    scope: s
    key: BEP-7
    tasks:
      - { title: Creds, description: d, files: [], acceptance: [a], owner: human, key: BEP-8 }
`;

const TRANSITIONS = [
  { id: '11', name: 'Ready', to: { name: 'Ready' } },
  { id: '12', name: 'Wait', to: { name: 'Waiting for Action' } },
];

let cwd;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'bep-approved-'));
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

const writePlan = (text = PLAN) => {
  mkdirSync(join(cwd, DIR), { recursive: true });
  writeFileSync(join(cwd, DIR, 'plan.yaml'), text);
};

/** Mock Jira: status per key, transitions list (or per-key lists), call log. */
function mockJira({ statuses = {}, transitions = TRANSITIONS, transitionsByKey = {}, failCreate = false } = {}) {
  let nextKey = 100;
  /** @type {Array<{method: string, path: string, body?: any}>} */
  const calls = [];
  const fetch = async (url, init) => {
    const path = new URL(url).pathname + new URL(url).search;
    const method = init.method;
    calls.push({ method, path, body: init.body ? JSON.parse(init.body) : undefined });
    const json = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });
    let m;
    if ((m = /\/issue\/([A-Z]+-\d+)\?fields=status/.exec(path))) return json({ fields: { status: { name: statuses[m[1]] ?? 'Backlog' } } });
    if (method === 'GET' && (m = /\/issue\/([A-Z]+-\d+)\/transitions$/.exec(path))) return json({ transitions: transitionsByKey[m[1]] ?? transitions });
    if (method === 'POST' && /\/transitions$/.test(path)) return { ok: true, status: 204, text: async () => '' };
    if (method === 'POST' && /\/issue$/.test(path)) {
      if (failCreate) return { ok: false, status: 500, text: async () => 'boom' };
      return { ok: true, status: 201, text: async () => JSON.stringify({ key: `BEP-${nextKey++}` }) };
    }
    if (method === 'GET' && /\/search\/jql/.test(path)) return json({ issues: [] });
    if (method === 'PUT') return { ok: true, status: 204, text: async () => '' };
    return { ok: false, status: 404, text: async () => '{}' };
  };
  return { fetch, calls };
}

const approve = (jira, data = { recordDir: 'aidlc/spaces/default/intents/x' }, extra = {}) =>
  defaultHandlers['plan.approved']({
    event: 'plan.approved', data, payload: {}, cwd, stateDir: join(cwd, '.bep'), getPieces: () => [],
    ...extra,
    jira: jira && { site: 'https://x.atlassian.net', credential: 'c', getAuth: () => 'Basic zzz', ...jira },
  });
const moved = (calls) => calls.filter((c) => c.method === 'POST' && /transitions$/.test(c.path)).map((c) => c.path.match(/BEP-\d+/)[0] + ':' + c.body.transition.id);

describe('plan.approved', () => {
  it('moves claude work and its parents to Ready, looking transitions up per issue', async () => {
    writePlan();
    const { fetch, calls } = mockJira();
    const r = await approve({ fetch });
    expect(r.decision).toBe('allow');
    expect(r.escalation).toBeUndefined();
    expect(moved(calls)).toEqual(expect.arrayContaining(['BEP-1:11', 'BEP-2:11', 'BEP-3:11', 'BEP-4:11']));
    expect(calls.filter((c) => c.method === 'GET' && c.path.endsWith('/transitions'))).toHaveLength(moved(calls).length);
    expect(r.checks).toEqual(expect.arrayContaining([{ key: 'BEP-3', from: 'Backlog', to: 'Ready', ok: true }]));
  });

  it('uses each issue\'s own transition ids (workflows differ by issue type)', async () => {
    writePlan();
    const { fetch, calls } = mockJira({ transitionsByKey: { 'BEP-2': [{ id: '71', name: 'Ready', to: { name: 'Ready' } }] } });
    await approve({ fetch });
    expect(moved(calls)).toEqual(expect.arrayContaining(['BEP-2:71', 'BEP-3:11']));
  });

  it('never drags work that left Backlog back: In Progress and Done stay put', async () => {
    writePlan();
    const { fetch, calls } = mockJira({ statuses: { 'BEP-3': 'In Progress', 'BEP-4': 'Done', 'BEP-8': 'Ready' } });
    const r = await approve({ fetch });
    const keys = moved(calls).map((m) => m.split(':')[0]);
    expect(keys).not.toContain('BEP-3');
    expect(keys).not.toContain('BEP-4');
    expect(keys).not.toContain('BEP-8');
    expect(r.escalation).toBeUndefined();
    expect(r.checks).toEqual(expect.arrayContaining([
      { key: 'BEP-3', from: 'In Progress', to: 'Ready', ok: true, skipped: 'not in Backlog' },
      { key: 'BEP-4', from: 'Done', to: 'Ready', ok: true, skipped: 'not in Backlog' },
    ]));
  });

  it('stops before the hook deadline and says which tickets were not moved', async () => {
    writePlan();
    const { fetch, calls } = mockJira();
    const r = await defaultHandlers['plan.approved']({
      event: 'plan.approved', data: { recordDir: 'aidlc/spaces/default/intents/x' }, payload: {}, cwd, getPieces: () => [],
      deadline: Date.now() + 1000, jira: { site: 'https://x.atlassian.net', credential: 'c', getAuth: () => 'Basic zzz', fetch },
    });
    expect(r.decision).toBe('allow');
    expect(calls).toEqual([]);
    expect(r.systemMessage).toContain('BEP-3');
  });

  it('leaves human tasks with after, and their human-only story, alone', async () => {
    writePlan();
    const { fetch, calls } = mockJira();
    await approve({ fetch });
    const keys = moved(calls).map((m) => m.split(':')[0]);
    expect(keys).not.toContain('BEP-6');
    expect(keys).not.toContain('BEP-5');
  });

  it('moves a human task without after, and its human-only story, to Waiting for Action', async () => {
    writePlan();
    const { fetch, calls } = mockJira();
    await approve({ fetch });
    expect(moved(calls)).toEqual(expect.arrayContaining(['BEP-8:12', 'BEP-7:12']));
  });

  it('honours custom status names from config', async () => {
    writePlan();
    const { fetch, calls } = mockJira({
      statuses: Object.fromEntries(['BEP-1', 'BEP-2', 'BEP-3', 'BEP-4', 'BEP-5', 'BEP-7', 'BEP-8'].map((k) => [k, 'Icebox'])),
      transitions: [{ id: '21', name: 'x', to: { name: 'To Do' } }, { id: '22', name: 'y', to: { name: 'Blocked' } }],
    });
    const r = await approve({ fetch }, undefined, { statuses: { backlog: 'Icebox', ready: 'To Do', waitingForHuman: 'Blocked' } });
    expect(r.escalation).toBeUndefined();
    expect(moved(calls)).toEqual(expect.arrayContaining(['BEP-3:21', 'BEP-8:22', 'BEP-7:22']));
    expect(r.checks).toEqual(expect.arrayContaining([{ key: 'BEP-8', from: 'Icebox', to: 'Blocked', ok: true }]));
  });

  it('skips an issue already in the target status', async () => {
    writePlan();
    const { fetch, calls } = mockJira({ statuses: { 'BEP-3': 'Ready' } });
    const r = await approve({ fetch });
    expect(moved(calls).map((m) => m.split(':')[0])).not.toContain('BEP-3');
    expect(r.checks).toEqual(expect.arrayContaining([{ key: 'BEP-3', from: 'Ready', to: 'Ready', ok: true, skipped: 'already there' }]));
  });

  it('escalates, without throwing, when a target status is missing', async () => {
    writePlan();
    const { fetch } = mockJira({ transitions: [TRANSITIONS[1]] });
    const r = await approve({ fetch });
    expect(r.decision).toBe('allow');
    expect(r.escalation).toContain('BEP-3 -> Ready');
    expect(r.checks.filter((c) => !c.ok).length).toBeGreaterThan(0);
    expect(r.checks).toEqual(expect.arrayContaining([{ key: 'BEP-8', from: 'Backlog', to: 'Waiting for Action', ok: true }]));
  });

  it('uses data.planYamlPath when given', async () => {
    mkdirSync(join(cwd, 'elsewhere'), { recursive: true });
    writeFileSync(join(cwd, 'elsewhere', 'plan.yaml'), PLAN);
    const { fetch, calls } = mockJira();
    await approve({ fetch }, { planYamlPath: 'elsewhere/plan.yaml' });
    expect(moved(calls)).toContain('BEP-3:11');
  });

  it('escalates when plan.yaml is missing', async () => {
    const { fetch, calls } = mockJira();
    const missing = await approve({ fetch });
    expect(missing.escalation).toContain('run the sync first');
    expect(calls).toEqual([]);
  });

  it('escalates when Jira is not configured', async () => {
    writePlan();
    const r = await defaultHandlers['plan.approved']({
      event: 'plan.approved', data: { recordDir: 'aidlc/spaces/default/intents/x' }, payload: {}, cwd, getPieces: () => [],
    });
    expect(r.decision).toBe('allow');
    expect(r.escalation).toContain('Jira is not configured');
  });

  it('names the Jira config problem when one is set', async () => {
    writePlan();
    const r = await defaultHandlers['plan.approved']({
      event: 'plan.approved', data: { recordDir: 'aidlc/spaces/default/intents/x' }, payload: {}, cwd, getPieces: () => [], jiraProblem: 'no "jira" block',
    });
    expect(r.decision).toBe('allow');
    expect(r.escalation).toContain('Jira config problem: no "jira" block');
    expect(r.escalation).toContain('tickets were not moved');
  });
});

describe('--jira-config', () => {
  const write = (obj) => {
    writeFileSync(join(cwd, 'cfg.json'), JSON.stringify(obj));
  };

  it('reads practices.jira by default', () => {
    write({ practices: { jira: { site: 'https://x.atlassian.net', credential: 'c' } } });
    expect(parseConfig(['--jira-config', 'cfg.json'], {}, cwd).jira).toEqual({ site: 'https://x.atlassian.net', credential: 'c' });
  });

  it('honours --jira-config-path', () => {
    write({ a: { b: { site: 's', credential: 'c' } } });
    expect(parseConfig(['--jira-config=cfg.json', '--jira-config-path', 'a.b'], {}, cwd).jira).toEqual({ site: 's', credential: 'c' });
  });

  it('reads a jira key from BEP_CONFIG', () => {
    write({ jira: { site: 's', credential: 'c' } });
    expect(parseConfig([], { BEP_CONFIG: 'cfg.json' }, cwd).jira).toEqual({ site: 's', credential: 'c' });
  });

  it('is undefined when unset; a bad block or file leaves jira undefined and names the problem', () => {
    expect(parseConfig([], {}, cwd).jira).toBeUndefined();
    expect(parseConfig([], {}, cwd).jiraProblem).toBeUndefined();
    write({ practices: { jira: { site: 's' } } });
    let c = parseConfig(['--jira-config', 'cfg.json'], {}, cwd);
    expect(c.jira).toBeUndefined();
    expect(c.jiraProblem).toMatch(/site.*credential/);
    c = parseConfig(['--jira-config', 'nope.json'], {}, cwd);
    expect(c.jira).toBeUndefined();
    expect(c.jiraProblem).toMatch(/cannot read jira config .*nope\.json/);
    writeFileSync(join(cwd, 'bad.json'), '{not json');
    expect(parseConfig(['--jira-config', 'bad.json'], {}, cwd).jiraProblem).toMatch(/cannot read jira config/);
    write({ other: {} });
    c = parseConfig(['--jira-config', 'cfg.json', '--jira-config-path', 'a.b'], {}, cwd);
    expect(c.jira).toBeUndefined();
    expect(c.jiraProblem).toMatch(/no "a\.b" block/);
  });
});

const UNKEYED = `project: BEP
initiative: init-x
spec: s.md
epic: { title: E, description: d }
stories:
  - title: S1
    scope: s
    tasks:
      - { title: A, description: d, files: [], acceptance: [a], owner: claude }
`;
const planOnDisk = () => readFileSync(join(cwd, DIR, 'plan.yaml'), 'utf8');

describe('plan.approved without keys runs the sync itself', () => {
  it('syncs, writes keys back, then moves the new Backlog tickets to Ready', async () => {
    writePlan(UNKEYED);
    const { fetch, calls } = mockJira();
    const r = await approve({ fetch });
    expect(r.escalation).toBeUndefined();
    expect(planOnDisk()).toContain('BEP-100');
    expect(calls.some((c) => c.method === 'POST' && /\/issue$/.test(c.path))).toBe(true);
    expect(moved(calls).length).toBeGreaterThan(0);
    expect(moved(calls).every((m) => m.endsWith(':11'))).toBe(true);
  });

  it('escalates with the sync error and moves nothing when the sync fails', async () => {
    writePlan(UNKEYED);
    const { fetch, calls } = mockJira({ failCreate: true });
    const r = await approve({ fetch });
    expect(r.decision).toBe('allow');
    expect(r.escalation).toContain('sync failed');
    expect(r.escalation).toMatch(/500|boom/);
    expect(moved(calls)).toEqual([]);
  });

  it('escalates with the validation errors and does not sync an invalid plan', async () => {
    writePlan('epic: {}\n');
    const { fetch, calls } = mockJira();
    const r = await approve({ fetch });
    expect(r.decision).toBe('allow');
    expect(r.escalation).toContain('invalid');
    expect(r.escalation).toContain('- ');
    expect(calls).toEqual([]);
  });

  it('leaves an already-keyed plan alone: no sync, only moves', async () => {
    writePlan();
    const { fetch, calls } = mockJira();
    await approve({ fetch });
    expect(calls.some((c) => c.method === 'POST' && /\/issue$/.test(c.path))).toBe(false);
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    expect(planOnDisk()).toBe(PLAN);
  });

it('tells the human and the model when the initiative is unconfirmed, and moves nothing', async () => {
    writePlan(UNKEYED);
    const { fetch, calls } = mockJira();
    const r = await defaultHandlers['plan.approved']({
      event: 'plan.approved', data: { recordDir: 'aidlc/spaces/default/intents/x' }, payload: {}, cwd, stateDir: join(cwd, '.bep'), getPieces: () => [],
      jira: { site: 'https://x.atlassian.net', credential: 'c', getAuth: () => 'Basic zzz', fetch },
      repos: [{ project: 'BEP', active: 'init-other' }],
    });
    expect(r.decision).toBe('allow');
    expect(r.escalation).toContain('not confirmed');
    expect(r.systemMessage).toContain('Ask the human which initiative');
    expect(r.additionalContext).toContain('Ask the human which initiative');
    expect(moved(calls)).toEqual([]);
  });

  it('tells the human and the model when the sync fails', async () => {
    writePlan(UNKEYED);
    const r = await approve({ fetch: mockJira({ failCreate: true }).fetch });
    expect(r.systemMessage).toContain('sync failed');
    expect(r.additionalContext).toContain('sync failed');
  });
});
