import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runHook } from '../../core/hooks/run.js';
import { createAdapter, isApproveCommand, isScopeCommand, mapEvents as envMapEvents, parseAuditBlocks } from './index.js';
import { tokenize } from '../../core/shell.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, '..', '..', 'test', 'fixtures', 'aidlc');
const ADAPTER = join(here, 'index.js');
const INTENT = '261126-sample-intent';
const PLAN_DIR = `aidlc/spaces/default/intents/${INTENT}/inception/delivery-planning`;

let work;
let cwd;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'bep-aidlc-'));
  cwd = work.replace(/\\/g, '/');
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

/** Copy the fixture audit shards into `<root>/spaces/default/intents/<intent>/audit/`. */
function installShards(root = 'aidlc', only) {
  for (const intent of readdirSync(join(fixtures, 'shards'))) {
    if (only && intent !== only) continue;
    cpSync(join(fixtures, 'shards', intent), join(work, root, 'spaces', 'default', 'intents', intent, 'audit'), { recursive: true });
  }
}

function writePlan(content = '# Bolt plan\n', dir = PLAN_DIR) {
  mkdirSync(join(work, dir), { recursive: true });
  writeFileSync(join(work, dir, 'bolt-plan.md'), content);
}

const payload = (name) => JSON.parse(readFileSync(join(fixtures, 'hooks', `${name}.json`), 'utf8').replaceAll('__CWD__', cwd.replaceAll('\\', '\\\\')));
const adapter = (options) => createAdapter({ stateFile: '.bep/state.json', ...options });
const run = (a, name, hook = 'PostToolUse') => a.mapEvents(hook, payload(name));
const statePath = () => join(work, '.bep', 'state.json');

describe('plan.drafted', () => {
  it.each(['write-bolt-plan', 'edit-bolt-plan'])('emits for %s', (name) => {
    writePlan();
    const events = run(adapter(), name);
    expect(events).toHaveLength(1);
    expect(events[0].event).toBe('plan.drafted');
    expect(events[0].data).toMatchObject({
      recordDir: `aidlc/spaces/default/intents/${INTENT}`,
      planPath: `${PLAN_DIR}/bolt-plan.md`,
      changedFiles: [`${PLAN_DIR}/bolt-plan.md`],
    });
    expect(events[0].data.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each(['write-questions', 'write-other-stage', 'write-unrelated'])('ignores %s', (name) => {
    writePlan();
    expect(run(adapter(), name)).toEqual([]);
  });

  it('emits nothing when the draft file is missing', () => {
    expect(run(adapter(), 'write-bolt-plan')).toEqual([]);
  });

  it('dedupes by content hash and re-emits on change', () => {
    const a = adapter();
    writePlan('one');
    const first = run(a, 'write-bolt-plan');
    expect(first).toHaveLength(1);
    expect(run(a, 'edit-bolt-plan')).toEqual([]);
    writePlan('two');
    const again = run(a, 'edit-bolt-plan');
    expect(again).toHaveLength(1);
    expect(again[0].data.hash).not.toBe(first[0].data.hash);
  });

  it('honours stage and draftArtifact options', () => {
    const dir = `aidlc/spaces/default/intents/${INTENT}/inception/other-stage`;
    mkdirSync(join(work, dir), { recursive: true });
    writeFileSync(join(work, dir, 'plan.md'), 'x');
    const p = payload('write-bolt-plan');
    p.tool_input.file_path = `${cwd}/${dir}/plan.md`;
    const events = adapter({ stage: 'other-stage', draftArtifact: 'plan.md' }).mapEvents('PostToolUse', p);
    expect(events.map((e) => e.event)).toEqual(['plan.drafted']);
  });

  it('uses a non-default recordsRoot', () => {
    writePlan('x', 'docs/ai/spaces/default/intents/' + INTENT + '/inception/delivery-planning');
    const p = payload('write-bolt-plan');
    p.tool_input.file_path = `${cwd}\\docs\\ai\\spaces\\default\\intents\\${INTENT}\\inception\\delivery-planning\\bolt-plan.md`;
    const events = adapter({ recordsRoot: 'docs/ai' }).mapEvents('PostToolUse', p);
    expect(events[0].data.recordDir).toBe(`docs/ai/spaces/default/intents/${INTENT}`);
    // the default root does not see it
    expect(adapter().mapEvents('PostToolUse', p)).toEqual([]);
  });

  it('never writes the state file inside the records root', () => {
    writePlan();
    const a = createAdapter({ stateFile: 'aidlc/state.json' });
    expect(run(a, 'write-bolt-plan')).toHaveLength(1);
    expect(existsSync(join(work, 'aidlc', 'state.json'))).toBe(false);
  });

  it.each([
    ['the projectDir option', (p) => adapter({ projectDir: cwd }).mapEvents('PostToolUse', p)],
    ['the runner projectDir', (p) => adapter().mapEvents('PostToolUse', p, { projectDir: cwd })],
  ])('anchors records, state and paths to %s when the session cd-ed into a submodule', (_, map) => {
    writePlan();
    const sub = join(work, 'libs', 'sub');
    mkdirSync(sub, { recursive: true });
    const p = { ...payload('write-bolt-plan'), cwd: sub.replace(/\\/g, '/') };
    const events = map(p);
    expect(events.map((e) => e.data.planYamlPath)).toEqual([`${PLAN_DIR}/plan.yaml`]);
    expect(existsSync(statePath())).toBe(true);
    expect(existsSync(join(sub, '.bep'))).toBe(false);
  });
});

/** Write adapter state that has seen every fixture record with no approval yet (a steady-state install). */
function seed(root = 'aidlc', file = statePath()) {
  const approvals = Object.fromEntries(readdirSync(join(fixtures, 'shards')).map((i) => [`${root}/spaces/default/intents/${i}`, '']));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ plans: {}, approvals }));
}

const SHARD = () => join(work, 'aidlc/spaces/default/intents', INTENT, 'audit', 'pj-000001-r01-aaaaaaaaaaaa.md');
const appendApproval = (ts) => writeFileSync(SHARD(), `${readFileSync(SHARD(), 'utf8')}\n## Gate Approved\n**Timestamp**: ${ts}\n**Event**: GATE_APPROVED\n**Stage**: delivery-planning\n`);

describe('plan.approved', () => {
  beforeEach(() => {
    installShards();
    seed();
  });

  it.each(['bash-approve-bare', 'bash-approve-cd', 'bash-approve-bun', 'bash-approve-orchestrate-ts'])('emits for %s', (name) => {
    const events = run(adapter(), name);
    expect(events.map((e) => e.event)).toEqual(['plan.approved', 'plan.approved']);
    const byRecord = Object.fromEntries(events.map((e) => [e.data.recordDir, e.data.approvedAt]));
    expect(byRecord).toEqual({
      [`aidlc/spaces/default/intents/${INTENT}`]: '2026-11-26T09:30:00Z',
      'aidlc/spaces/default/intents/261127-second-intent': '2026-11-27T10:00:00Z',
    });
  });

  it.each(['bash-awaiting-approval', 'bash-rejected', 'bash-revised', 'bash-approve-other-stage', 'bash-unrelated'])('ignores %s', (name) => {
    const before = readFileSync(statePath(), 'utf8');
    expect(run(adapter(), name)).toEqual([]);
    expect(readFileSync(statePath(), 'utf8')).toBe(before);
  });

  it('carries planYamlPath for the stage directory', () => {
    const events = run(adapter(), 'bash-approve-bare');
    expect(events.map((e) => e.data.planYamlPath).sort()).toEqual([
      `aidlc/spaces/default/intents/${INTENT}/inception/delivery-planning/plan.yaml`,
      'aidlc/spaces/default/intents/261127-second-intent/inception/delivery-planning/plan.yaml',
    ]);
  });

  it('advances the cursor: a second approve with no new row emits nothing', () => {
    const a = adapter();
    expect(run(a, 'bash-approve-bare')).toHaveLength(2);
    expect(run(a, 'bash-approve-bare')).toEqual([]);
  });

  it('emits again when a newer row appears', () => {
    const a = adapter();
    run(a, 'bash-approve-bare');
    appendApproval('2026-11-28T01:00:00Z');
    const events = run(a, 'bash-approve-bare');
    expect(events).toHaveLength(1);
    expect(events[0].data.approvedAt).toBe('2026-11-28T01:00:00Z');
  });

  it('emits nothing when the engine refused (command matches, no row)', () => {
    rmSync(join(work, 'aidlc'), { recursive: true, force: true });
    installShards('aidlc', '261126-sample-intent');
    writeFileSync(SHARD(), readFileSync(SHARD(), 'utf8').split('## Gate Approved').slice(0, 3).join('## Gate Approved'));
    expect(run(adapter(), 'bash-approve-bare')).toEqual([]);
  });

  it('counts an Approves Together follower', () => {
    rmSync(join(work, 'aidlc'), { recursive: true, force: true });
    installShards('aidlc', '261127-second-intent');
    const events = run(adapter(), 'bash-approve-bare');
    expect(events).toHaveLength(1);
    expect(events[0].data).toEqual({ recordDir: 'aidlc/spaces/default/intents/261127-second-intent', approvedAt: '2026-11-27T10:00:00Z', planYamlPath: 'aidlc/spaces/default/intents/261127-second-intent/inception/delivery-planning/plan.yaml' });
  });

  it('reconciles on Stop without a command', () => {
    const a = adapter();
    expect(a.mapEvents('Stop', { cwd, hook_event_name: 'Stop' })).toHaveLength(2);
    expect(a.mapEvents('Stop', { cwd, hook_event_name: 'Stop' })).toEqual([]);
  });

  it('uses a non-default recordsRoot', () => {
    rmSync(join(work, 'aidlc'), { recursive: true, force: true });
    installShards('docs/ai');
    seed('docs/ai');
    expect(adapter().mapEvents('Stop', { cwd })).toEqual([]);
    const events = adapter({ recordsRoot: 'docs/ai' }).mapEvents('Stop', { cwd });
    expect(events.map((e) => e.data.recordDir).sort()).toEqual([
      'docs/ai/spaces/default/intents/261126-sample-intent',
      'docs/ai/spaces/default/intents/261127-second-intent',
    ]);
  });
});

describe('plan.approved with no cursor (first run, lost state, other project dir)', () => {
  beforeEach(() => installShards());
  const at = (iso) => adapter({ now: () => Date.parse(iso) });

  it('seeds every record from its newest approval on Stop and replays no history', () => {
    const a = at('2026-12-08T00:00:00Z');
    expect(a.mapEvents('Stop', { cwd })).toEqual([]);
    expect(JSON.parse(readFileSync(statePath(), 'utf8')).approvals).toEqual({
      [`aidlc/spaces/default/intents/${INTENT}`]: '2026-11-26T09:30:00Z',
      'aidlc/spaces/default/intents/261127-second-intent': '2026-11-27T10:00:00Z',
    });
    appendApproval('2026-12-08T01:00:00Z');
    const events = a.mapEvents('Stop', { cwd });
    expect(events.map((e) => e.data.approvedAt)).toEqual(['2026-12-08T01:00:00Z']);
  });

  it('after an approve command, emits only approvals from the last 10 minutes', () => {
    const events = run(at('2026-11-27T10:05:00Z'), 'bash-approve-bare');
    expect(events.map((e) => e.data.recordDir)).toEqual(['aidlc/spaces/default/intents/261127-second-intent']);
    expect(run(at('2026-11-27T10:05:00Z'), 'bash-approve-bare')).toEqual([]);
  });

  it('emits nothing for an approve command when every approval is old', () => {
    expect(run(at('2026-12-08T00:00:00Z'), 'bash-approve-bare')).toEqual([]);
  });

  it('treats a corrupt state file as no cursor', () => {
    mkdirSync(join(work, '.bep'), { recursive: true });
    writeFileSync(statePath(), '{not json');
    expect(run(at('2026-11-27T10:05:00Z'), 'bash-approve-bare')).toHaveLength(1);
    expect(JSON.parse(readFileSync(statePath(), 'utf8')).approvals).toBeTypeOf('object');
  });

  it('does not read shards last modified at or before the cursor', () => {
    const a = at('2026-12-08T00:00:00Z');
    a.mapEvents('Stop', { cwd });
    // A newer row in a shard whose mtime predates the cursor is never read.
    appendApproval('2026-12-08T03:00:00Z');
    const old = new Date('2026-11-26T09:30:00Z');
    utimesSync(SHARD(), old, old);
    expect(a.mapEvents('Stop', { cwd })).toEqual([]);
    const now = new Date();
    utimesSync(SHARD(), now, now);
    expect(a.mapEvents('Stop', { cwd }).map((e) => e.data.approvedAt)).toEqual(['2026-12-08T03:00:00Z']);
  });

  it('marks a record with no audit yet as seen, so its first approval later emits', () => {
    const fresh = join(work, 'aidlc/spaces/default/intents/261208-new');
    mkdirSync(fresh, { recursive: true });
    const a = at('2026-12-08T00:00:00Z');
    a.mapEvents('Stop', { cwd });
    mkdirSync(join(fresh, 'audit'));
    writeFileSync(join(fresh, 'audit', 'pj-1.md'), '## Gate Approved\n**Timestamp**: 2026-12-08T02:00:00Z\n**Event**: GATE_APPROVED\n**Stage**: delivery-planning\n');
    expect(a.mapEvents('Stop', { cwd }).map((e) => e.data.recordDir)).toEqual(['aidlc/spaces/default/intents/261208-new']);
  });
});

describe('robustness and helpers', () => {
  it('never throws on odd payloads', () => {
    const a = adapter();
    for (const p of [null, undefined, 'x', {}, { tool_name: 'Write' }, { tool_name: 'Write', tool_input: { file_path: 5 } }, { tool_name: 'Bash', tool_input: {} }, { cwd: 7 }]) {
      expect(() => a.mapEvents('PostToolUse', p)).not.toThrow();
      expect(() => a.mapEvents('Stop', p)).not.toThrow();
    }
    expect(a.mapEvents('SessionStart', {})).toEqual([]);
  });

  it('module-level mapEvents reads options from the environment', () => {
    expect(envMapEvents('PostToolUse', { cwd, tool_name: 'Write', tool_input: { file_path: `${cwd}/x.txt` } })).toEqual([]);
  });

  it('writes a stderr line when mapping fails, and still does not throw', () => {
    const payload = {};
    Object.defineProperty(payload, 'cwd', { get() { throw new Error('boom'); } });
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(adapter().mapEvents('PostToolUse', payload)).toEqual([]);
      expect(spy.mock.calls.map((c) => String(c[0])).join('')).toContain('boom');
    } finally {
      spy.mockRestore();
    }
  });

  it('tokenizes compound commands with quotes', () => {
    expect(tokenize(`cd a && x --r "a b" ; y 'c && d' | z`)).toEqual([['cd', 'a'], ['x', '--r', 'a b'], ['y', 'c && d'], ['z']]);
  });

  it('recognises approve commands in any flag order and rejects look-alikes', () => {
    expect(isApproveCommand('aidlc engine orchestrate report --result approved --stage delivery-planning', 'delivery-planning')).toBe(true);
    expect(isApproveCommand('echo "aidlc engine orchestrate report --stage delivery-planning --result approved"', 'delivery-planning')).toBe(false);
    expect(isApproveCommand('aidlc engine orchestrate next --stage delivery-planning --result approved', 'delivery-planning')).toBe(false);
  });

  it('parses audit blocks', () => {
    const blocks = parseAuditBlocks('## A\n**Event**: X\n**Stage**: s\n\n## B\n**Event**: Y\n');
    expect(blocks).toEqual([{ Event: 'X', Stage: 's' }, { Event: 'Y' }]);
  });
});

describe('end to end through runHook', () => {
  it('logs plan.drafted and plan.approved', async () => {
    installShards();
    writePlan();
    const log = join(work, 'logs', 'events.jsonl');
    const config = { adapters: [ADAPTER], log };
    const env = { BEP_AIDLC_STATE: join(work, '.bep', 'e2e.json') };
    seed('aidlc', env.BEP_AIDLC_STATE);
    Object.assign(process.env, env);
    try {
      await runHook('PostToolUse', payload('write-bolt-plan'), config);
      await runHook('PostToolUse', payload('bash-approve-bare'), config);
    } finally {
      delete process.env.BEP_AIDLC_STATE;
    }
    const events = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l).event);
    expect(events).toEqual(['plan.drafted', 'plan.approved', 'plan.approved']);
  });
});

describe('work.scoped', () => {
  const INTENTS = 'aidlc/spaces/default/intents';
  const DESC = 'Add dark mode to beta-app';
  function writeIntent(repos, description = DESC) {
    mkdirSync(join(work, INTENTS, INTENT), { recursive: true });
    writeFileSync(join(work, INTENTS, 'intents.json'), JSON.stringify([{ uuid: 'u1', slug: 'sample-intent', dirName: INTENT, scope: 'classic', repos, status: 'in-flight' }]));
    writeFileSync(join(work, INTENTS, INTENT, 'project-description.json'), JSON.stringify(description));
  }

  it('emits repos and description after intent create', () => {
    writeIntent(['alpha-app']);
    expect(run(adapter(), 'bash-intent-create')).toEqual([{ event: 'work.scoped', data: { recordDir: `${INTENTS}/${INTENT}`, repos: ['alpha-app'], description: DESC } }]);
  });

  it('is quiet when the scope has not changed, and emits again when repos change', () => {
    writeIntent(['alpha-app']);
    const a = adapter();
    expect(run(a, 'bash-intent-create')).toHaveLength(1);
    expect(run(a, 'bash-intent-create')).toEqual([]);
    writeIntent(['beta-app']);
    expect(run(a, 'bash-intent-set-repos')[0].data.repos).toEqual(['beta-app']);
  });

  it('does not replay a record that is old when first seen', () => {
    writeIntent(['alpha-app']);
    const old = new Date(Date.now() - 3600_000);
    utimesSync(join(work, INTENTS, INTENT, 'project-description.json'), old, old);
    expect(run(adapter(), 'bash-intent-create')).toEqual([]);
  });

  it('ignores unrelated commands and Stop', () => {
    writeIntent(['alpha-app']);
    expect(run(adapter(), 'bash-unrelated')).toEqual([]);
    expect(run(adapter(), 'bash-intent-create', 'Stop')).toEqual([]);
  });

  it('recognises intent commands', () => {
    expect(isScopeCommand('aidlc intent create --scope x')).toBe(true);
    expect(isScopeCommand('bun .claude/tools/aidlc.ts intent add-repo beta-app')).toBe(true);
    expect(isScopeCommand('aidlc intent list')).toBe(false);
    expect(isScopeCommand('git commit -m "intent create"')).toBe(false);
  });
});
