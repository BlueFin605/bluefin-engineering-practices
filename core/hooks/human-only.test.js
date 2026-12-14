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
    expect(humanOnlyCommands({ humanOnlyCommands: ['  npm  run deploy '] })).toEqual([['gh', 'pr', 'merge'], ['gh', 'workflow', 'run'], ['gh', 'run', 'rerun'], ['npm', 'run', 'deploy']]);
  });
});

describe('human-only bypasses (BEP-110)', () => {
  it.each([
    'echo hi\ngh pr merge 5',
    'echo hi\r\ngh pr merge 5',
    'FOO=1 gh pr merge 5',
    'command gh pr merge 5',
    'env GH_TOKEN=x gh pr merge 5',
    'sudo gh pr merge 5',
    '/usr/bin/gh pr merge 5',
    'gh.exe pr merge 5',
    '( gh pr merge 5 )',
    'bash -c "gh pr merge 5"',
    'sh -c "gh pr merge 5"',
    'pwsh -c "gh pr merge 5"',
    'echo $(gh pr merge 5)',
    'echo `gh pr merge 5`',
    'eval "gh pr merge 5"',
    'gh -R=o/r pr merge 5',
    'gh --repo=o/r pr merge 5',
    'gh --hostname example.com pr merge 5',
    'gh api repos/o/r/pulls/5/merge -X PUT',
    'gh api -X PUT repos/o/r/pulls/5/merge/',
    'gh api --method PUT /repos/o/r/pulls/12/merge',
    'gh api repos/o/r/dispatches/ -f event_type=x',
    'gh api graphql -f query="mutation { mergePullRequest(input: {pullRequestId: \\"x\\"}) { clientMutationId } }"',
    "gh api graphql -f query='mutation { enablePullRequestAutoMerge(input: {}) { clientMutationId } }'",
    'gh run rerun 123',
    'gh run rerun 123 --failed',
  ])('denies %s', async (command) => {
    expect(denied(await run(command))).toBe(true);
  });
  it('says to run a hidden command unwrapped', async () => {
    expect(reasonOf(await run('echo $(gh pr merge 5)'))).toMatch(/run it unwrapped so the guard can check it/);
  });
  it.each([
    'gh api repos/o/r/pulls/5',
    'gh api repos/o/r/pulls/5/merge-info',
    'gh api graphql -f query="{ viewer { login } }"',
    'gh run list',
    'gh run view 123',
    'echo $(git rev-parse HEAD)',
    'git commit -m "$(cat <<\'EOF\'\nClose gh pr merge and git push bypasses\nEOF\n)"',
  ])('allows %s', async (command) => {
    expect((await run(command)).output).toBeNull();
  });
  it('checks the PowerShell tool', async () => {
    const ps = (command) => runHook('PreToolUse', { ...pre(command), tool_name: 'PowerShell' }, { log: undefined, projectDir: CWD, sleep: () => {} });
    for (const c of ['gh pr merge 5', 'echo hi; gh pr merge 5', '& gh.exe pr merge 5', 'iex "gh pr merge 5"', 'Invoke-Expression "gh pr merge 5"', 'echo hi\ngh pr merge 5']) {
      expect(denied(await ps(c))).toBe(true);
    }
    expect((await ps('gh pr view 5; echo "gh pr merge"')).output).toBeNull();
  });
  it('fails closed when the human-only check throws', async () => {
    const r = await run('gh pr view 5', { humanOnlyCommands: /** @type {any} */ (42) });
    expect(denied(r)).toBe(true);
    expect(reasonOf(r)).toMatch(/could not check/);
  });
  it('fails closed when the command cannot be parsed', async () => {
    const wrap = (c) => `bash -c '${c.replace(/'/g, "'\\''")}'`;
    let deep = 'gh pr view 5';
    for (let i = 0; i < 9; i += 1) deep = wrap(deep);
    const r = await run(deep);
    expect(denied(r)).toBe(true);
    expect(reasonOf(r)).toMatch(/could not check/);
    expect((await run(wrap(wrap('gh pr view 5')))).output).toBeNull();
  });
});
