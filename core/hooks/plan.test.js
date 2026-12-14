import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadPieces } from '../loader/index.js';
import { defaultHandlers } from './handlers.js';
import { runHook } from './run.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const validPlan = readFileSync(join(root, 'test', 'fixtures', 'work-breakdown', 'valid.yaml'), 'utf8');
const ADAPTER = join(root, 'adapters', 'aidlc', 'index.js');
const PACK = join(root, 'practices');
const PLAN_DIR = 'aidlc/spaces/default/intents/261126-sample-intent/inception/delivery-planning';

let cwd;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'bep-plan-')).replace(/\\/g, '/');
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

const getPieces = () => loadPieces([PACK]);
const passReview = async () => ({ ok: true, pass: true, findings: [] });
const ctx = (event, data = {}) => ({ event, data, payload: {}, cwd, stateDir: join(cwd, '.bep'), getPieces, review: passReview });
const draft = (data = { planPath: `${PLAN_DIR}/bolt-plan.md`, changedFiles: [`${PLAN_DIR}/bolt-plan.md`] }) =>
  defaultHandlers['plan.drafted'](ctx('plan.drafted', data));
const stop = (stopHookActive = false) => defaultHandlers['task.closing'](ctx('task.closing', { stopHookActive }));
const py = () => `${cwd}/${PLAN_DIR}/plan.yaml`;
const pendingState = () => JSON.parse(readFileSync(join(cwd, '.bep', 'pending-plans.json'), 'utf8')).pending;
const writePlanYaml = (text, dir = PLAN_DIR) => {
  mkdirSync(join(cwd, dir), { recursive: true });
  writeFileSync(join(cwd, dir, 'plan.yaml'), text);
};

describe('plan repos', () => {
  it('names the repo configured for the plan project, else the repo holding the plan', () => {
    mkdirSync(`${cwd}/.git`);
    mkdirSync(`${cwd}/${PLAN_DIR}`, { recursive: true });
    writeFileSync(`${cwd}/${PLAN_DIR}/plan.yaml`, validPlan);
    const project = /^project:\s*(\S+)/m.exec(validPlan)[1].replace(/['"]/g, '');
    const data = { planYamlPath: `${PLAN_DIR}/plan.yaml` };
    expect(defaultHandlers['plan.drafted'](ctx('plan.drafted', data)).repos).toEqual([cwd.split('/').pop()]);
    const mapped = { ...ctx('plan.drafted', data), repos: [{ repo: 'target-repo', project }] };
    expect(defaultHandlers['plan.drafted'](mapped).repos).toEqual(['target-repo']);
  });
});

describe('plan.drafted', () => {
  it('injects the work-breakdown piece and records the plan.yaml as pending', () => {
    const r = draft();
    expect(r.decision).toBe('allow');
    expect(r.additionalContext).toContain('## Practice: work-breakdown');
    expect(pendingState()).toEqual({ [py()]: 0 });
  });

  it('prefers data.planYamlPath', () => {
    draft({ planPath: 'a/bolt-plan.md', planYamlPath: 'b/plan.yaml', changedFiles: [] });
    expect(Object.keys(pendingState())).toEqual([`${cwd}/b/plan.yaml`]);
  });

  it('anchors pending paths to projectDir, not the cwd of a cd into a submodule', async () => {
    const sub = join(cwd, 'libs', 'sub').replace(/\\/g, '/');
    mkdirSync(sub, { recursive: true });
    const inSub = (event, data) => ({ ...ctx(event, data), cwd: sub, projectDir: cwd });
    defaultHandlers['plan.drafted'](inSub('plan.drafted', { planPath: `${PLAN_DIR}/bolt-plan.md`, changedFiles: [] }));
    expect(pendingState()).toEqual({ [py()]: 0 });
    writePlanYaml(validPlan);
    const r = await defaultHandlers['task.closing'](inSub('task.closing', { stopHookActive: false }));
    expect(r.decision).toBe('allow');
    expect(pendingState()).toEqual({});
  });

  it('reads older pending files keyed relative to the project root', async () => {
    mkdirSync(join(cwd, '.bep'), { recursive: true });
    writeFileSync(join(cwd, '.bep', 'pending-plans.json'), JSON.stringify({ pending: { [`${PLAN_DIR}/plan.yaml`]: 2 } }));
    const r = await stop();
    expect(r.reason).toContain(`${PLAN_DIR}/plan.yaml is missing`);
    expect(pendingState()).toEqual({ [py()]: 3 });
  });
});

describe('task.closing plan check', () => {
  it('allows when nothing is pending, even with a corrupt state file', async () => {
    expect(await stop()).toEqual({ decision: 'allow' });
    mkdirSync(join(cwd, '.bep'), { recursive: true });
    writeFileSync(join(cwd, '.bep', 'pending-plans.json'), '{not json');
    expect(await stop()).toEqual({ decision: 'allow' });
  });

  it('blocks when plan.yaml is missing', async () => {
    draft();
    const r = await stop();
    expect(r.decision).toBe('block');
    expect(r.reason).toContain(`${PLAN_DIR}/plan.yaml is missing`);
    expect(r.reason).toContain('stop again');
    expect(pendingState()[py()]).toBe(1);
  });

  it('blocks with the errors when plan.yaml is invalid', async () => {
    draft();
    writePlanYaml(validPlan.replace('project: BEP', 'project: bep'));
    const r = await stop();
    expect(r.decision).toBe('block');
    expect(r.reason).toContain('project: "bep" does not match');
  });

  it('allows and clears pending when plan.yaml is valid', async () => {
    draft();
    writePlanYaml(validPlan);
    const r = await stop();
    expect(r.decision).toBe('allow');
    expect(r.escalation).toContain('without Jira sync');
    expect(pendingState()).toEqual({});
    expect(await stop()).toEqual({ decision: 'allow' });
  });

  it('loop guard: allows with an escalation after 3 blocks while stop_hook_active, leaving it pending', async () => {
    draft();
    for (let i = 0; i < 3; i += 1) expect((await stop(true)).decision).toBe('block');
    const r = await stop(true);
    expect(r.decision).toBe('allow');
    expect(r.escalation).toBe(`plan.yaml still invalid after 3 blocked attempts: ${PLAN_DIR}/plan.yaml — stop and ask the human owner`);
    expect(r.systemMessage).toBe(r.escalation);
    expect(pendingState()[py()]).toBe(3);
  });

  it('loop guard does not trigger without stop_hook_active', async () => {
    draft();
    for (let i = 0; i < 5; i += 1) expect((await stop(false)).decision).toBe('block');
  });

  it('a re-draft resets the block count', async () => {
    draft();
    for (let i = 0; i < 3; i += 1) await stop(true);
    draft();
    expect(pendingState()[py()]).toBe(0);
    expect((await stop(true)).decision).toBe('block');
  });
});

describe('end to end with the aidlc adapter', () => {
  const config = () => ({ review: passReview, adapters: [ADAPTER], packs: [PACK], log: join(cwd, '.bep', 'events.jsonl') });
  const writePayload = () => ({
    cwd,
    tool_name: 'Write',
    tool_input: { file_path: `${cwd}/${PLAN_DIR}/bolt-plan.md` },
  });

  it('Write of bolt-plan.md then Stop with no plan.yaml blocks; a valid plan.yaml releases it', async () => {
    mkdirSync(join(cwd, PLAN_DIR), { recursive: true });
    writeFileSync(join(cwd, PLAN_DIR, 'bolt-plan.md'), '# Bolt plan\n');

    const post = await runHook('PostToolUse', writePayload(), config());
    expect(post.output.hookSpecificOutput.additionalContext).toContain('work-breakdown');
    expect(readFileSync(join(cwd, '.bep', 'pending-plans.json'), 'utf8')).toContain(`${PLAN_DIR}/plan.yaml`);

    const blocked = await runHook('Stop', { cwd }, config());
    expect(blocked.output.decision).toBe('block');
    expect(blocked.output.reason).toContain(`${PLAN_DIR}/plan.yaml is missing`);

    writePlanYaml(validPlan);
    const allowed = await runHook('Stop', { cwd }, config());
    expect(allowed.output).toBeNull();
    expect(existsSync(join(cwd, '.bep', 'events.jsonl'))).toBe(true);
  });

  it('after a cd into a submodule, keeps state, records and drafts anchored to projectDir', async () => {
    const sub = join(cwd, 'libs', 'sub').replace(/\\/g, '/');
    mkdirSync(sub, { recursive: true });
    mkdirSync(join(cwd, PLAN_DIR), { recursive: true });
    writeFileSync(join(cwd, PLAN_DIR, 'bolt-plan.md'), '# Bolt plan\n');
    const cfg = { review: passReview, adapters: [ADAPTER], packs: [PACK], projectDir: cwd };

    const post = await runHook('PostToolUse', { ...writePayload(), cwd: sub }, cfg);
    expect(post.output.hookSpecificOutput.additionalContext).toContain('work-breakdown');
    expect(existsSync(join(cwd, '.bep', 'pending-plans.json'))).toBe(true);
    expect(existsSync(join(cwd, '.bep', 'aidlc-adapter.json'))).toBe(true);
    expect(existsSync(join(sub, '.bep'))).toBe(false);

    writePlanYaml(validPlan);
    const allowed = await runHook('Stop', { cwd: sub }, cfg);
    expect(allowed.output).toBeNull();
  });
});
