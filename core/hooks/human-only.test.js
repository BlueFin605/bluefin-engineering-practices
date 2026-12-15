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
    expect(reasonOf(await run('eval "gh pr merge 5"'))).toMatch(/run it unwrapped so the guard can check it/);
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

describe('shell parser round 2 (BEP-114)', () => {
  const git = (args) => {
    if (args[0] === 'symbolic-ref') return 'feature/x\n';
    if (args[0] === 'for-each-ref') return 'feature/x\n';
    return '';
  };
  const guard = (command, tool = 'Bash', config = {}) =>
    runHook('PreToolUse', { ...pre(command), tool_name: tool }, { log: undefined, projectDir: CWD, sleep: () => {}, git, exec: () => '[]', ...config });
  const ps = (command, config) => guard(command, 'PowerShell', config);
  const pushes = (command, tool = 'Bash') => mapEvents('PreToolUse', { ...pre(command), tool_name: tool }, { exec: () => '[]' }).filter((e) => e.event === 'push.requested');
  const heredoc = (body) => `git commit -m "$(cat <<'EOF'\n${body}\nEOF\n)"`;

  describe('here-documents inside a substitution', () => {
    it('allows a heredoc commit with an apostrophe, then a feature push, and raises push.requested for it', async () => {
      const command = `${heredoc("Don't push yet")} && git push -u origin feature/x`;
      expect((await guard(command)).output).toBeNull();
      expect(pushes(command).map((e) => e.data.refs)).toEqual([['origin', 'feature/x']]);
    });
    it('allows parentheses and quotes in the body', async () => {
      expect((await guard(`${heredoc("Don't break (things) \"or\" `this`")} && git push -u origin feature/x`)).output).toBeNull();
    });
    it.each(['<<-EOF', '<<EOF', '<<"EOF"'])('skips a %s body', async (op) => {
      const command = `git commit -m "$(cat ${op}\nDon't (stop)\nEOF\n)" && git push origin feature/x`;
      expect((await guard(command)).output).toBeNull();
      expect(pushes(command)).toHaveLength(1);
    });
    it('denies a push to master after it', async () => {
      expect(denied(await guard(`${heredoc("Don't push yet")} && git push origin master`))).toBe(true);
    });
    it('denies a configured human-only command after it', async () => {
      expect(denied(await guard(`${heredoc("Don't stop")} && npm run deploy`, 'Bash', { humanOnlyCommands: ['npm run deploy'] }))).toBe(true);
    });
  });

  describe('PowerShell here-strings', () => {
    it.each([`@'\nDon't push\n'@`, `@"\nDon't (push)\n"@`])('denies a push to master after %s', async (s) => {
      expect(denied(await ps(`git commit -m ${s}; git push origin master`))).toBe(true);
    });
    it('allows a feature push after a here-string, and raises push.requested for it', async () => {
      const command = `git commit -m @'\nDon't push\n'@; git push origin feature/x`;
      expect((await ps(command)).output).toBeNull();
      expect(pushes(command, 'PowerShell').map((e) => e.data.refs)).toEqual([['origin', 'feature/x']]);
    });
    it('denies a human-only command after a here-string', async () => {
      expect(denied(await ps(`gh pr create --title t --body @'\nit's done (mostly)\n'@; gh pr merge 5`))).toBe(true);
    });
    it('does not end a here-string at a quote-at that is not at the start of a line', async () => {
      expect(denied(await ps(`git commit -m @'\nsay '@ here\n'@; gh pr merge 5`))).toBe(true);
    });
    it('checks substitutions inside a double-quoted here-string', async () => {
      expect(denied(await ps(`git commit -m @"\n$(gh pr merge 5)\n"@`))).toBe(true);
    });
  });

  describe('programs worked out at run time', () => {
    it.each([
      ['Bash', 'g=git; $g push origin master'],
      ['Bash', 'G=gh; "$G" pr merge 5'],
      ['Bash', 'x=ls; $x'],
      ['Bash', '$(echo gh) pr merge 5'],
      ['Bash', '`echo gh` pr merge 5'],
      ['Bash', '${G} pr view 5'],
      ['PowerShell', "$g='git'; & $g push origin master"],
      ['PowerShell', "$g='gh'; & $g pr view 5"],
      ['PowerShell', '& (Get-Command gh) pr merge 5'],
      ['PowerShell', '. $script'],
    ])('denies %s: %s', async (tool, command) => {
      const r = await guard(command, tool);
      expect(denied(r)).toBe(true);
      expect(reasonOf(r)).toMatch(/run it unwrapped so the guard can check it/);
    });
    it.each([
      ['Bash', 'echo $HOME && ls "$PWD"'],
      ['Bash', 'for f in *.js; do echo $f; done'],
      ['PowerShell', '$b = git branch --show-current; echo $b'],
      ['PowerShell', '$env:FOO = "1"; npm test'],
      ['PowerShell', "Get-ChildItem | Where-Object { $_.Name -like '*push*' }"],
    ])('allows %s: %s', async (tool, command) => {
      expect((await guard(command, tool)).output).toBeNull();
    });
    it('checks the command on the right of a PowerShell assignment', async () => {
      expect(denied(await ps('$r = gh pr merge 5'))).toBe(true);
    });
  });

  describe('commands inside substitutions are parsed and checked', () => {
    it.each([
      ['Bash', 'PR=$(gh pr view --json number -q .number); echo $PR'],
      ['Bash', "gh run watch $(gh run list -L1 --json databaseId -q '.[0].databaseId')"],
      ['Bash', 'gh pr checks $(gh pr view --json number -q .number) --watch'],
      ['Bash', 'echo "$(git log --oneline -5)" | grep push'],
      ['Bash', 'echo `gh pr view 5`'],
      ['PowerShell', '(gh pr view 5 --json state | ConvertFrom-Json).state'],
      ['PowerShell', '$s = (gh pr view 5 --json state | ConvertFrom-Json).state'],
    ])('allows %s: %s', async (tool, command) => {
      expect((await guard(command, tool)).output).toBeNull();
    });
    it.each([
      ['Bash', 'x=$(gh pr merge 5)'],
      ['Bash', 'echo "$(gh pr merge 5)"'],
      ['Bash', 'echo `gh pr merge 5`'],
      ['Bash', 'echo $(echo $(gh pr merge 5))'],
      ['Bash', 'echo $(npm run deploy)'],
      ['PowerShell', '(gh pr merge 5)'],
      ['PowerShell', 'echo "$(gh pr merge 5)"'],
    ])('denies %s: %s', async (tool, command) => {
      const r = await guard(command, tool, { humanOnlyCommands: ['npm run deploy'] });
      expect(denied(r)).toBe(true);
      expect(reasonOf(r)).toMatch(/human-only action/);
    });
    it('applies the push guard to a push inside a substitution', async () => {
      expect(denied(await guard('echo $(git push origin master)'))).toBe(true);
      expect(pushes('x=$(git push origin feature/x)').map((e) => e.data.refs)).toEqual([['origin', 'feature/x']]);
    });
    it('still asks for a literal branch when the push target is computed', async () => {
      expect(reasonOf(await guard('git push origin $(echo master)'))).toMatch(/name the branch literally/);
    });
    it('denies a substitution nested too deep to parse', async () => {
      let deep = 'gh pr view 5';
      for (let i = 0; i < 10; i += 1) deep = `echo $(${deep})`;
      const r = await guard(deep);
      expect(denied(r)).toBe(true);
      expect(reasonOf(r)).toMatch(/could not check/);
    });
    it('checks substitutions in an unquoted here-document body, not in a quoted one', async () => {
      expect(denied(await guard('cat <<EOF\n$(gh pr merge 5)\nEOF'))).toBe(true);
      expect((await guard("cat <<'EOF'\n$(gh pr merge 5)\nEOF")).output).toBeNull();
    });
  });

  describe('wrappers', () => {
    it.each([
      'watch gh pr merge 5',
      'watch -n 2 gh pr merge 5',
      'watch -d -n 2 "gh pr merge 5"',
      'watch --interval=2 gh pr merge 5',
      'find . -exec gh pr merge 5 \\;',
      "find . -name x -execdir gh pr merge {} ';'",
      'find . -exec echo {} + -exec gh pr merge 5 \\;',
    ])('denies %s', async (command) => {
      expect(denied(await guard(command))).toBe(true);
    });
    it.each(['watch -n 5 gh pr checks', 'find . -name "*.js" -exec grep -l push {} +', 'find . -type f'])('allows %s', async (command) => {
      expect((await guard(command)).output).toBeNull();
    });
  });
});

describe('gh api reruns, merges and protected refs (BEP-118)', () => {
  it.each([
    'gh api -X POST repos/o/r/actions/runs/123/rerun',
    'gh api repos/o/r/actions/runs/123/rerun/ --method POST',
    'gh api repos/o/r/actions/runs/123/rerun-failed-jobs -X POST',
    'gh api repos/o/r/actions/runs/123/rerun-failed-jobs/',
    'gh api -X POST repos/o/r/merges -f base=master -f head=x',
    'gh api repos/o/r/merges -f base=master -f head=x',
    'gh api -X PATCH repos/o/r/git/refs/heads/master -f sha=abc',
    'gh api -X DELETE repos/o/r/git/refs/heads/main',
    'gh api repos/o/r/git/refs/heads/master -f sha=abc -F force=true',
    'gh api --method=PATCH repos/o/r/git/refs/heads/master',
  ])('denies %s', async (command) => {
    expect(denied(await run(command))).toBe(true);
  });
  it.each([
    'gh api repos/o/r/actions/runs/123',
    'gh api repos/o/r/actions/runs/123/jobs',
    'gh api repos/o/r/git/refs/heads/master',
    'gh api -X GET repos/o/r/git/refs/heads/master',
    'gh api -X PATCH repos/o/r/git/refs/heads/feature/x -f sha=abc',
    'gh api repos/o/r/merges/abc',
  ])('allows %s', async (command) => {
    expect(denied(await run(command))).toBe(false);
  });
});
