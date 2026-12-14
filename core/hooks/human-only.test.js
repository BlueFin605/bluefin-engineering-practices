import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { mapEvents } from './core-adapter.js';
import { humanOnlyMatch } from './human-only.js';
import { runHook } from './run.js';
import { humanOnlyCommands } from './config.js';

const CWD = resolve('/work/repo');
const pre = (command) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: CWD, tool_input: { command } });
const run = (command, config = {}) => runHook('PreToolUse', pre(command), { log: undefined, projectDir: CWD, sleep: () => {}, ...config });
const reasonOf = (r) => r.output?.hookSpecificOutput?.permissionDecisionReason;
const denied = (r) => r.output?.hookSpecificOutput?.permissionDecision === 'deny';

describe('action.requested mapping', () => {
  it('offers every parsed command, git with its subcommand', () => {
    const [e] = mapEvents('PreToolUse', pre('cd sub && npm run deploy -- --prod; git status'));
    expect(e.event).toBe('action.requested');
    expect(e.data.commands.map((c) => c.tokens)).toEqual([['npm', 'run', 'deploy', '--', '--prod'], ['git', 'status']]);
  });
  it('is raised alongside push.requested and never on PostToolUse', () => {
    expect(mapEvents('PreToolUse', pre('git push origin x')).map((e) => e.event)).toEqual(['action.requested', 'push.requested']);
    expect(mapEvents('PostToolUse', { ...pre('npm test'), tool_response: '' })).toEqual([]);
  });
});

describe('human-only denials', () => {
  it.each([
    'gh pr merge 12',
    'gh pr merge --squash --auto',
    'gh -R owner/repo pr merge 3',
    'gh workflow run deploy.yml',
    'gh workflow run deploy.yml -f env=prod',
    'gh api repos/o/r/dispatches -f event_type=deploy',
    'gh api -X POST repos/o/r/actions/workflows/1/dispatches --input body.json',
    'gh api "repos/o/r/dispatches?x=1"',
    'cd /tmp && gh pr merge 5',
    'git status; gh pr merge 5',
  ])('denies %s', async (command) => {
    const r = await run(command);
    expect(denied(r)).toBe(true);
    expect(reasonOf(r)).toMatch(/human-only/);
  });

  it('names the configured human owner and says to raise a human task', async () => {
    const r = await run('gh pr merge 1', { humanOwner: 'the product owner' });
    expect(reasonOf(r)).toContain('the product owner');
    expect(reasonOf(r)).toMatch(/raise a human task/);
  });

  it('falls back to a generic human when no humanOwner is set', async () => {
    const r = await run('gh workflow run x.yml');
    expect(reasonOf(r)).toContain('a human');
    expect(reasonOf(r)).toMatch(/raise a human task/);
  });

  it('denies a configured extra command, by leading words', async () => {
    const config = { humanOnlyCommands: ['npm run deploy', 'terraform apply'] };
    expect(denied(await run('npm run deploy -- --prod', config))).toBe(true);
    expect(denied(await run('cd infra && terraform apply -auto-approve', config))).toBe(true);
    expect(denied(await run('npm run build', config))).toBe(false);
    expect(denied(await run('npm run deploy'))).toBe(false); // not configured
  });
});

describe('human-only look-alikes are allowed', () => {
  it.each([
    'gh pr view 12',
    'gh pr list',
    'gh pr create --fill',
    'gh pr checks',
    'gh workflow list',
    'gh workflow view deploy.yml',
    'gh api repos/o/r/pulls',
    'gh api repos/o/r/dispatches-info',
    'echo "gh pr merge"',
    "echo 'gh workflow run x' && ls",
    'git commit -m "gh pr merge"',
    'npm test',
  ])('allows %s', async (command) => {
    const r = await run(command);
    expect(r.output).toBeNull();
  });
});

describe('humanOnlyMatch and humanOnlyCommands', () => {
  it('returns the matched command, or undefined', () => {
    const prefixes = humanOnlyCommands({});
    expect(humanOnlyMatch(['gh', 'pr', 'merge'], prefixes)).toBe('gh pr merge');
    expect(humanOnlyMatch(['gh', 'api', 'x/dispatches'], prefixes)).toBe('gh api .../dispatches');
    expect(humanOnlyMatch(['gh', 'pr'], prefixes)).toBeUndefined();
    expect(humanOnlyMatch([], prefixes)).toBeUndefined();
  });
  it('adds configured prefixes to the built-in ones', () => {
    expect(humanOnlyCommands({ humanOnlyCommands: ['  npm  run deploy '] })).toEqual([['gh', 'pr', 'merge'], ['gh', 'workflow', 'run'], ['npm', 'run', 'deploy']]);
  });
});
