import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildResponse, mergeResults, runHook as runHookIn } from './run.js';

// Without a log path the hook state goes to `<project>/.bep`, and these tests use the repo checkout as cwd. Default the
// log to a temp dir so a run leaves nothing behind in the repo.
const stateRoot = mkdtempSync(join(tmpdir(), 'bep-run-state-'));
afterAll(() => rmSync(stateRoot, { recursive: true, force: true }));
const runHook = (type, payload, config = {}) => runHookIn(type, payload, { ...config, log: config.log ?? join(stateRoot, 'log.jsonl') });

describe('mergeResults', () => {
  it('allows when nothing blocks and concatenates contexts', () => {
    expect(mergeResults([{ decision: 'allow', additionalContext: 'a' }, { decision: 'allow' }, { decision: 'allow', additionalContext: 'b' }])).toEqual({
      decision: 'allow',
      additionalContext: 'a\n\nb',
    });
  });

  it('any block wins and reasons are joined', () => {
    const m = mergeResults([{ decision: 'allow' }, { decision: 'block', reason: 'r1' }, { decision: 'block', reason: 'r2' }]);
    expect(m).toEqual({ decision: 'block', reason: 'r1\n\nr2' });
  });
});

describe('buildResponse', () => {
  it('Stop: allow is silent, block is decision JSON', () => {
    expect(buildResponse('Stop', { decision: 'allow' })).toBeNull();
    expect(buildResponse('Stop', { decision: 'allow', additionalContext: 'x' })).toBeNull();
    expect(buildResponse('Stop', { decision: 'block', reason: 'no' })).toEqual({ decision: 'block', reason: 'no' });
  });

  it('PostToolUse: context goes in hookSpecificOutput', () => {
    expect(buildResponse('PostToolUse', { decision: 'allow', additionalContext: 'x' })).toEqual({
      hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'x' },
    });
  });

  it('an allow with a systemMessage is not silent, for Stop and PostToolUse', () => {
    expect(buildResponse('Stop', { decision: 'allow', systemMessage: 'gave up: ask the owner' })).toEqual({ systemMessage: 'gave up: ask the owner' });
    expect(buildResponse('PostToolUse', { decision: 'allow', systemMessage: 'm' })).toEqual({ systemMessage: 'm' });
    expect(buildResponse('PostToolUse', { decision: 'allow', additionalContext: 'x', systemMessage: 'm' })).toEqual({
      hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'x' },
      systemMessage: 'm',
    });
    expect(buildResponse('Stop', { decision: 'block', reason: 'r', systemMessage: 'm' })).toEqual({ decision: 'block', reason: 'r', systemMessage: 'm' });
  });
});

describe('mergeResults systemMessage', () => {
  it('joins system messages from every result', () => {
    expect(mergeResults([{ decision: 'allow', systemMessage: 'a' }, { decision: 'allow' }, { decision: 'block', reason: 'r', systemMessage: 'b' }]))
      .toEqual({ decision: 'block', reason: 'r', systemMessage: 'a\nb' });
  });
});

describe('runHook', () => {
  it('maps Stop to task.closing with stopHookActive and allows by default', async () => {
    let seen;
    const out = await runHook('Stop', { cwd: process.cwd(), stop_hook_active: true }, {
      handlers: { 'task.closing': ({ data }) => ((seen = data), { decision: 'allow' }) },
    });
    expect(seen).toEqual({ stopHookActive: true });
    expect(out).toEqual({ output: null, exitCode: 0 });
  });

  it('hands humanOwner and humanLabel from config to the handler context', async () => {
    let seen;
    await runHook('Stop', { cwd: process.cwd() }, {
      humanOwner: 'Pat', humanLabel: 'owner-x',
      handlers: { 'task.closing': (ctx) => ((seen = ctx), { decision: 'allow' }) },
    });
    expect(seen).toMatchObject({ humanOwner: 'Pat', humanLabel: 'owner-x' });
  });

  it('gives each handler a deadline inside the hook timeout (deadlineMs, default 270s)', async () => {
    let deadline;
    const handlers = { 'task.closing': (ctx) => ((deadline = ctx.deadline), { decision: 'allow' }) };
    const before = Date.now();
    await runHook('Stop', { cwd: process.cwd() }, { handlers });
    expect(deadline - before).toBeGreaterThanOrEqual(269000);
    expect(deadline - before).toBeLessThanOrEqual(271000);
    await runHook('Stop', { cwd: process.cwd() }, { handlers, deadlineMs: 5000 });
    expect(deadline - Date.now()).toBeLessThanOrEqual(5000);
  });

  it('shows a give-up systemMessage on an allowed Stop', async () => {
    const out = await runHook('Stop', { cwd: process.cwd() }, {
      handlers: { 'task.closing': () => ({ decision: 'allow', escalation: 'e', systemMessage: 'stop and ask the human owner' }) },
    });
    expect(out.output).toEqual({ systemMessage: 'stop and ask the human owner' });
  });

  it('logs the repos a handler names instead of the cwd repo: one repo as repo, several as repos', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bep-run-repos-'));
    try {
      const log = join(dir, 'log.jsonl');
      const result = (repos) => ({ 'task.closing': () => ({ decision: 'allow', repos }) });
      await runHook('Stop', { cwd: dir }, { log, handlers: result(['widgets']) });
      await runHook('Stop', { cwd: dir }, { log, handlers: result(['widgets', 'gadgets', 'widgets']) });
      await runHook('Stop', { cwd: dir }, { log, handlers: result(undefined) });
      const [one, two, none] = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      expect(one.repo).toBe('widgets');
      expect(one.repos).toBeUndefined();
      expect(two).toMatchObject({ repo: 'widgets', repos: ['widgets', 'gadgets'] });
      expect(none.repo).toBe(basename(dir));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('logs a short reason on a block and on an escalation, cut to 300 characters', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bep-run-reason-'));
    try {
      const log = join(dir, 'log.jsonl');
      await runHook('Stop', { cwd: dir }, { log, handlers: { 'task.closing': () => ({ decision: 'block', reason: 'r'.repeat(1000) }) } });
      await runHook('Stop', { cwd: dir }, { log, handlers: { 'task.closing': () => ({ decision: 'allow', escalation: 'gave up' }) } });
      await runHook('Stop', { cwd: dir }, { log, handlers: { 'task.closing': () => ({ decision: 'allow' }) } });
      const [blocked, escalated, plain] = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      expect(blocked.reason).toHaveLength(300);
      expect(blocked.reason.startsWith('rrr')).toBe(true);
      expect(escalated.reason).toBe('gave up');
      expect(plain.reason).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not log an allowed action.requested that ran no checks, but logs a denied one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bep-run-action-'));
    try {
      const log = join(dir, 'log.jsonl');
      const pre = (command) => ({ cwd: dir, tool_name: 'Bash', tool_input: { command } });
      await runHook('PreToolUse', pre('ls'), { log, projectDir: dir });
      expect(existsSync(log)).toBe(false);
      await runHook('PreToolUse', pre('gh pr merge 5'), { log, projectDir: dir });
      const lines = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      expect(lines.map((l) => [l.event, l.decision])).toEqual([['action.requested', 'block']]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('logs contextChars for an event that injects context, and omits it otherwise', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bep-run-ctx-'));
    try {
      const log = join(dir, 'log.jsonl');
      await runHook('Stop', { cwd: dir }, { log, handlers: { 'task.closing': () => ({ decision: 'allow', additionalContext: 'x'.repeat(123) }) } });
      await runHook('Stop', { cwd: dir }, { log, handlers: { 'task.closing': () => ({ decision: 'allow' }) } });
      const [injected, none] = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      expect(injected.contextChars).toBe(123);
      expect(none.contextChars).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('blocks Stop when the handler blocks', async () => {
    const out = await runHook('Stop', { cwd: process.cwd() }, { handlers: { 'task.closing': () => ({ decision: 'block', reason: 'not done' }) } });
    expect(out.output).toEqual({ decision: 'block', reason: 'not done' });
  });

  it('fails open when a handler throws', async () => {
    const out = await runHook('Stop', { cwd: process.cwd() }, { handlers: { 'task.closing': () => { throw new Error('boom'); } } });
    expect(out).toEqual({ output: null, exitCode: 0 });
  });

  it('fails open when an adapter cannot be loaded', async () => {
    // A stub, as the real gate would lint this repo.
    const seen = [];
    const handlers = { 'task.closing': (ctx) => (seen.push(ctx.event), { decision: 'allow' }) };
    const out = await runHook('Stop', { cwd: process.cwd() }, { adapters: ['/nonexistent/adapter.js'], handlers });
    expect(out).toEqual({ output: null, exitCode: 0 });
    expect(seen).toEqual(['task.closing']);
  });

  it('asks on PreToolUse when a handler throws', async () => {
    const out = await runHook('PreToolUse', { cwd: process.cwd(), tool_name: 'Bash', tool_input: { command: 'ls' } }, { handlers: { 'action.requested': () => { throw new Error('boom'); } } });
    expect(out.exitCode).toBe(0);
    expect(out.output.hookSpecificOutput.permissionDecision).toBe('ask');
    expect(out.output.hookSpecificOutput.permissionDecisionReason).toMatch(/could not check this call.*boom/);
  });

  it('asks on PreToolUse when an adapter cannot be loaded', async () => {
    const out = await runHook('PreToolUse', { cwd: process.cwd() }, { adapters: ['/nonexistent/adapter.js'] });
    expect(out.output.hookSpecificOutput.permissionDecision).toBe('ask');
  });

  it('still denies gh pr merge when an extra adapter throws or cannot be loaded', async () => {
    const payload = { cwd: process.cwd(), tool_name: 'Bash', tool_input: { command: 'gh pr merge 5' } };
    for (const adapters of [[{ mapEvents() { throw new Error('x'); } }], ['/nonexistent/adapter.js']]) {
      const out = await runHook('PreToolUse', payload, { adapters, log: undefined });
      expect(out.output.hookSpecificOutput.permissionDecision).toBe('deny');
    }
  });

  it('keeps the events of the adapters that worked, and asks for the one that failed', async () => {
    const seen = [];
    const out = await runHook('PreToolUse', { cwd: process.cwd(), tool_name: 'Bash', tool_input: { command: 'ls' } }, {
      adapters: [{ mapEvents() { throw new Error('x'); } }, { mapEvents: () => [{ event: 'custom.event', data: {} }] }],
      handlers: { 'custom.event': () => { seen.push('ran'); return { decision: 'allow' }; } },
    });
    expect(seen).toEqual(['ran']);
    expect(out.output.hookSpecificOutput.permissionDecision).toBe('ask');
  });

  it('lets a handler block beat the ask from a crashed handler', async () => {
    const out = await runHook('PreToolUse', { cwd: process.cwd(), tool_name: 'Bash', tool_input: { command: 'git push' } }, {
      handlers: { 'action.requested': () => { throw new Error('boom'); }, 'push.requested': () => ({ decision: 'block', reason: 'no' }) },
    });
    expect(out.output.hookSpecificOutput.permissionDecision).toBe('deny');
  });
});

describe('jira config problem', () => {
  const allow = { 'task.closing': () => ({ decision: 'allow' }) };
  const run = (dir, jiraProblem) => runHook('Stop', { cwd: dir }, { log: join(dir, '.bep', 'log.jsonl'), handlers: allow, jiraProblem });

  it('shows a systemMessage once per distinct problem and clears when the config loads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bep-jp-'));
    try {
      const first = await run(dir, 'cannot read jira config x: ENOENT');
      expect(first.output.systemMessage).toContain('cannot read jira config x: ENOENT');
      expect((await run(dir, 'cannot read jira config x: ENOENT')).output).toBeNull();
      expect((await run(dir, 'another problem')).output.systemMessage).toContain('another problem');
      expect((await run(dir, undefined)).output).toBeNull();
      expect(existsSync(join(dir, '.bep', 'jira-config-problem.json'))).toBe(false);
      expect((await run(dir, 'another problem')).output.systemMessage).toContain('another problem');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes the problem to handlers so escalations can name it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bep-jp-'));
    try {
      let seen;
      await runHook('Stop', { cwd: dir }, { projectDir: dir, jiraProblem: 'p', handlers: { 'task.closing': (c) => ((seen = c.jiraProblem), { decision: 'allow' }) }, log: join(dir, '.bep', 'l.jsonl') });
      expect(seen).toBe('p');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('config warnings', () => {
  const allow = { 'task.closing': () => ({ decision: 'allow' }) };
  const run = (dir, configWarnings) => runHook('Stop', { cwd: dir }, { log: join(dir, '.bep', 'log.jsonl'), handlers: allow, configWarnings });

  it('shows ignored bad config values once per distinct set, and clears when fixed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bep-cw-'));
    try {
      const w = ['BEP_CONFIG "protectedBranches" must be a non-empty list'];
      expect((await run(dir, w)).output.systemMessage).toContain('protectedBranches');
      expect((await run(dir, w)).output).toBeNull();
      expect((await run(dir, [])).output).toBeNull();
      expect((await run(dir, w)).output.systemMessage).toContain('protectedBranches');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('runHook session file tracking', () => {
  it('records edits, snapshots at the first event and attributes Bash changes on Stop', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bep-run-sf-')).replace(/\\/g, '/');
    try {
      const status = (files) => `# branch.oid abc\0# branch.head feature/x\0${files.map((f) => `? ${f}\0`).join('')}`;
      let dirty = ['pre.ts'];
      const git = (args) => (args[0] === 'rev-parse' ? `${dir}/repo\n` : args[0] === 'status' ? status(dirty) : '');
      const base = { session_id: 's1', cwd: `${dir}/repo` };
      const config = { projectDir: `${dir}/repo`, log: `${dir}/state/log.jsonl`, git, handlers: { 'task.closing': () => ({ decision: 'allow' }) } };
      await runHook('PostToolUse', { ...base, tool_name: 'Edit', tool_input: { file_path: `${dir}/repo/a.ts` }, agent_id: 'ag1' }, config);
      dirty = ['pre.ts', 'a.ts', 'fmt.ts'];
      await runHook('Stop', { ...base, stop_hook_active: false }, config);
      const { sessionFileEntries } = await import('./session-files.js');
      expect(sessionFileEntries({ cwd: `${dir}/repo`, stateDir: `${dir}/state` }, 's1')).toEqual([
        { file: `${dir}/repo/a.ts`, source: 'edit', agentId: 'ag1' },
        { file: `${dir}/repo/fmt.ts`, source: 'bash' },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('scans from the project root, not the payload cwd, after a cd into a nested repo', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bep-run-root-')).replace(/\\/g, '/');
    try {
      const roots = [];
      const git = (args, cwd) => {
        if (args[0] === 'rev-parse') {
          roots.push(cwd);
          return `${cwd}\n`;
        }
        return args[0] === 'status' ? '# branch.oid abc\0# branch.head feature/x\0' : '';
      };
      const config = { projectDir: `${dir}/repo`, log: `${dir}/state/log.jsonl`, git, handlers: { 'task.closing': () => ({ decision: 'allow' }) } };
      await runHook('Stop', { session_id: 's1', cwd: `${dir}/repo/libs/sub` }, config);
      expect(roots.length).toBeGreaterThan(0);
      expect(roots.every((r) => r === `${dir}/repo`)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('initiative on logged events', () => {
    const repos = [{ repo: 'widgets', project: 'WID', active: 'init-active', branches: { 'feature/a': 'init-a' } }, { repo: 'gadgets', project: 'GAD', active: 'init-gad' }];
    /** A project dir holding repo checkouts on the given branches. */
    const project = (heads) => {
      const dir = mkdtempSync(join(tmpdir(), 'bep-run-init-'));
      for (const [name, branch] of Object.entries(heads)) {
        mkdirSync(join(dir, name, '.git'), { recursive: true });
        writeFileSync(join(dir, name, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`);
      }
      return dir;
    };
    const lastLine = (log) => JSON.parse(readFileSync(log, 'utf8').trim().split('\n').pop());
    const closing = (repoNames) => ({ 'task.closing': () => ({ decision: 'allow', repos: repoNames }) });

    it('the branch mapping wins over the active initiative', async () => {
      const dir = project({ widgets: 'feature/a' });
      try {
        const log = join(dir, 'log.jsonl');
        await runHook('Stop', { cwd: join(dir, 'widgets') }, { log, projectDir: dir, repos, handlers: closing(undefined) });
        expect(lastLine(log).initiative).toBe('init-a');
        expect(lastLine(log).initiatives).toBeUndefined();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('falls back to the active initiative when the branch is unmapped', async () => {
      const dir = project({ widgets: 'feature/other' });
      try {
        const log = join(dir, 'log.jsonl');
        await runHook('Stop', { cwd: join(dir, 'widgets') }, { log, projectDir: dir, repos, handlers: closing(undefined) });
        expect(lastLine(log).initiative).toBe('init-active');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('omits the field without config, or for a repo the config does not list', async () => {
      const dir = project({ widgets: 'feature/a', other: 'main' });
      try {
        const log = join(dir, 'log.jsonl');
        await runHook('Stop', { cwd: join(dir, 'widgets') }, { log, projectDir: dir, handlers: closing(undefined) });
        expect('initiative' in lastLine(log)).toBe(false);
        await runHook('Stop', { cwd: join(dir, 'other') }, { log, projectDir: dir, repos, handlers: closing(undefined) });
        expect('initiative' in lastLine(log)).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('an event naming several repos logs the first initiative plus an initiatives array', async () => {
      const dir = project({ widgets: 'feature/a', gadgets: 'main' });
      try {
        const log = join(dir, 'log.jsonl');
        await runHook('Stop', { cwd: join(dir, 'widgets') }, { log, projectDir: dir, repos, handlers: closing(['widgets', 'gadgets']) });
        expect(lastLine(log)).toMatchObject({ repo: 'widgets', repos: ['widgets', 'gadgets'], initiative: 'init-a', initiatives: ['init-a', 'init-gad'] });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("a handler's own initiatives (plan events) win over the repo lookup", async () => {
      const dir = project({ widgets: 'feature/a' });
      try {
        const log = join(dir, 'log.jsonl');
        const handlers = { 'task.closing': () => ({ decision: 'allow', repos: ['widgets'], initiatives: ['init-from-plan'] }) };
        await runHook('Stop', { cwd: join(dir, 'widgets') }, { log, projectDir: dir, repos, handlers });
        expect(lastLine(log).initiative).toBe('init-from-plan');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
