import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkInitiative, loadRepoInitiatives, suggestInitiative } from './initiative.js';
import { syncPlanFile } from './plan-sync.js';

const PLAN = (extra = '', initiative = 'init-other') => `project: ABC
initiative: ${initiative}
${extra}spec: docs/spec.md
epic:
  title: Add Widget Export!
  description: d
stories:
  - title: S
    scope: s
    tasks:
      - title: T
        description: d
        files: []
        acceptance: [ok]
        owner: claude
`;
const REPOS = [{ repo: 'widgets', project: 'ABC', active: 'init-main', branches: { 'feature/x': 'init-x' } }];

describe('suggestInitiative', () => {
  it('derives init-<slug> from the epic title', () => {
    expect(suggestInitiative('Add Widget Export!')).toBe('init-add-widget-export');
    expect(suggestInitiative('')).toBe('init-new');
  });
});

describe('checkInitiative', () => {
  const plan = { project: 'ABC', initiative: 'init-other', epic: { title: 'Add Widget Export!' } };
  it('passes with no config for the project', () => {
    expect(checkInitiative(plan, [], 'main')).toEqual({ ok: true });
    expect(checkInitiative(plan, [{ project: 'ZZZ', active: 'init-a' }], 'main')).toEqual({ ok: true });
  });
  it('passes for the active initiative and for a branch mapping', () => {
    expect(checkInitiative({ ...plan, initiative: 'init-main' }, REPOS, 'master').ok).toBe(true);
    expect(checkInitiative({ ...plan, initiative: 'init-x' }, REPOS, 'feature/x').ok).toBe(true);
  });
  it('passes when confirmed', () => {
    expect(checkInitiative({ ...plan, initiativeConfirmed: true }, REPOS, 'master').ok).toBe(true);
  });
  it('asks the human otherwise, with a suggestion and the existing initiatives', () => {
    const r = checkInitiative(plan, REPOS, 'master');
    expect(r.ok).toBe(false);
    expect(r.message).toContain('Ask the human');
    expect(r.message).toContain('init-add-widget-export');
    expect(r.message).toContain('init-main');
    expect(r.message).toContain('init-x');
    expect(r.message).toContain('initiativeConfirmed: true');
  });
  it('does not accept a branch mapping for another branch', () => {
    expect(checkInitiative({ ...plan, initiative: 'init-x' }, REPOS, 'master').ok).toBe(false);
  });
});

describe('loadRepoInitiatives', () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bep-init-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  it('reads jira blocks from <dir>/*/config.json and skips bad files', () => {
    mkdirSync(join(dir, 'a'));
    mkdirSync(join(dir, 'b'));
    mkdirSync(join(dir, 'c'));
    writeFileSync(join(dir, 'a', 'config.json'), JSON.stringify({ a: { jira: { repo: 'widgets', project: 'ABC', active: 'init-main', branches: { 'feature/x': 'init-x' } } } }));
    writeFileSync(join(dir, 'b', 'config.json'), '{nope');
    writeFileSync(join(dir, 'c', 'config.json'), JSON.stringify({ c: { other: 1 } }));
    expect(loadRepoInitiatives(dir)).toEqual([{ repo: 'widgets', project: 'ABC', active: 'init-main', branches: { 'feature/x': 'init-x' } }]);
    expect(loadRepoInitiatives(join(dir, 'missing'))).toEqual([]);
  });
});

describe('syncPlanFile initiative gate', () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bep-initsync-')).replace(/\\/g, '/');
    mkdirSync(join(dir, 'widgets'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const run = async (planText, repos) => {
    const file = join(dir, 'plan.yaml');
    writeFileSync(file, planText);
    const calls = [];
    let n = 1;
    const fetch = async (url, init) => {
      calls.push(init.method);
      return { ok: true, status: 200, text: async () => JSON.stringify({ key: `ABC-${n++}`, issues: [] }) };
    };
    const ctx = { cwd: dir, projectDir: dir, stateDir: join(dir, '.bep'), repos, git: () => 'master\n', jira: { site: 'https://x.atlassian.net', credential: 'c', getAuth: () => 'x', fetch } };
    const r = await syncPlanFile(ctx, file, 'plan.yaml');
    return { r, calls, text: readFileSync(file, 'utf8') };
  };

  it('does not sync an unknown initiative and says to ask the human', async () => {
    const { r, calls } = await run(PLAN(), REPOS);
    expect(r.ok).toBe(false);
    expect(r.needsInitiative).toBe(true);
    expect(r.error).toContain('Ask the human');
    expect(calls).toEqual([]);
  });
  it('syncs when initiativeConfirmed is true', async () => {
    const { r, calls } = await run(PLAN('initiativeConfirmed: true\n'), REPOS);
    expect(r.ok).toBe(true);
    expect(calls.length).toBeGreaterThan(0);
  });
  it('syncs the active initiative', async () => {
    expect((await run(PLAN('', 'init-main'), REPOS)).r.ok).toBe(true);
  });
  it('syncs a branch-mapped initiative', async () => {
    const repos = [{ ...REPOS[0], branches: { master: 'init-other' } }];
    expect((await run(PLAN(), repos)).r.ok).toBe(true);
  });
  it('syncs as before when the project has no repo config', async () => {
    expect((await run(PLAN(), [])).r.ok).toBe(true);
    expect((await run(PLAN(), undefined)).r.ok).toBe(true);
  });
});
