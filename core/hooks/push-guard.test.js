import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { mapEvents } from './core-adapter.js';
import { buildResponse, runHook } from './run.js';
import { pushedBranches, refspecBranch } from './push-guard.js';

const CWD = resolve('/work/repo');
/** Recorded PreToolUse payload for a Bash call. */
const pre = (command) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: CWD, tool_input: { command } });
const git = (branch = 'feature/x') => vi.fn((args) => {
  if (args[0] === 'symbolic-ref') return `${branch}\n`;
  throw new Error(`unexpected git ${args.join(' ')}`);
});
const gh = (reply) => vi.fn((file, args) => (typeof reply === 'function' ? reply(file, args) : reply));
/** The push.requested events a PreToolUse payload maps to (the human-only `action.requested` is covered in human-only.test.js). */
const pushEvents = (payload) => mapEvents('PreToolUse', payload).filter((e) => e.event !== 'action.requested');
const run = (command, exec, g = git()) => runHook('PreToolUse', pre(command), { exec, git: g, sleep: () => {}, log: undefined, projectDir: CWD });

describe('push.requested mapping', () => {
  it('maps git push on PreToolUse with its remote and refspecs', () => {
    expect(pushEvents(pre('git push -u origin feature/x HEAD:y'))).toEqual([{ event: 'push.requested', data: { repoDir: CWD, refs: ['origin', 'feature/x', 'HEAD:y'] } }]);
  });
  it('ignores non-push commands, dry runs, deletes and gh pr create', () => {
    for (const c of ['git status', 'git push --dry-run', 'gh pr create --fill', 'ls']) {
      expect(pushEvents(pre(c))).toEqual([]);
    }
  });
  it('maps a delete as a deleting push on PreToolUse and not at all on PostToolUse', () => {
    expect(pushEvents(pre('git push --delete origin x'))).toEqual([{ event: 'push.requested', data: { repoDir: CWD, refs: ['origin', 'x'], deleting: true } }]);
    expect(pushEvents(pre('git push origin :x'))[0].data.deleting).toBe(true);
    expect(mapEvents('PostToolUse', { ...pre('git push --delete origin x'), tool_response: '' }, { exec: vi.fn() })).toEqual([]);
  });
  it('does not emit pr.changed on PreToolUse', () => {
    expect(pushEvents(pre('gh pr create')).map((e) => e.event)).not.toContain('pr.changed');
  });
});

describe('branch resolution', () => {
  it('uses explicit refspec destinations', () => {
    expect(refspecBranch('feature/x')).toBe('feature/x');
    expect(refspecBranch('HEAD:x')).toBe('x');
    expect(refspecBranch('+src:refs/heads/x')).toBe('x');
    expect(refspecBranch('refs/tags/v1')).toBeUndefined();
  });
  it('falls back to the current branch with no refspec or a bare HEAD', () => {
    expect(pushedBranches(['origin'], CWD, git('cur'))).toEqual(['cur']);
    expect(pushedBranches([], CWD, git('cur'))).toEqual(['cur']);
    expect(pushedBranches(['origin', 'HEAD'], CWD, git('cur'))).toEqual(['cur']);
    expect(pushedBranches(['origin', 'a', 'HEAD:b'], CWD, git('cur'))).toEqual(['a', 'b']);
  });
  it('resolves nothing on a detached HEAD', () => {
    expect(pushedBranches(['origin'], CWD, () => { throw new Error('detached'); })).toEqual([]);
  });
});

describe('push guard decisions', () => {
  it('denies a push to a branch whose PR is merged and none is open', async () => {
    const exec = gh(JSON.stringify([{ number: 3, state: 'MERGED' }, { number: 7, state: 'MERGED' }]));
    const { output } = await run('git push origin feature/x', exec);
    expect(exec).toHaveBeenCalledWith('gh', ['pr', 'list', '--head', 'feature/x', '--state', 'all', '--json', 'state,number,isCrossRepository'], expect.objectContaining({ cwd: CWD }));
    expect(output).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'PR #7 for this branch is already merged; start a new branch from the default branch.' } });
  });
  it('ignores merged fork PRs that share the branch name', async () => {
    const forkOnly = JSON.stringify([{ number: 4, state: 'MERGED', isCrossRepository: true }]);
    expect((await run('git push origin feature/y', gh(forkOnly))).output).toBeNull();
    const mixed = JSON.stringify([{ number: 4, state: 'MERGED', isCrossRepository: true }, { number: 2, state: 'MERGED', isCrossRepository: false }]);
    expect((await run('git push origin feature/y', gh(mixed))).output.hookSpecificOutput.permissionDecision).toBe('deny');
  });
  it('resolves the current branch for a bare git push', async () => {
    const exec = gh(JSON.stringify([{ number: 5, state: 'MERGED' }]));
    const { output } = await run('git push', exec, git('fix/y'));
    expect(exec.mock.calls[0][1][3]).toBe('fix/y');
    expect(output.hookSpecificOutput.permissionDecision).toBe('deny');
  });
  it('allows when the branch has an open PR, even beside a merged one', async () => {
    const { output } = await run('git push origin feature/x', gh(JSON.stringify([{ number: 3, state: 'MERGED' }, { number: 9, state: 'OPEN' }])));
    expect(output).toBeNull();
  });
  it('allows when the branch has no PR, or only a closed one', async () => {
    expect((await run('git push origin feature/x', gh('[]'))).output).toBeNull();
    expect((await run('git push origin feature/x', gh(JSON.stringify([{ number: 2, state: 'CLOSED' }])))).output).toBeNull();
  });
  it('asks, with a reason, when gh fails', async () => {
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const { output } = await run('git push origin feature/x', gh(() => { throw new Error('gh: command not found'); }));
      expect(output.hookSpecificOutput.permissionDecision).toBe('ask');
      expect(output.hookSpecificOutput.permissionDecisionReason).toMatch(/could not check whether this branch's PR already merged \(gh: command not found\)/);
      expect(spy.mock.calls.join('')).toMatch(/could not run, asking/);
    } finally {
      spy.mockRestore();
    }
  });
  it('asks on unparseable gh output', async () => {
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect((await run('git push origin feature/x', gh('not json'))).output.hookSpecificOutput.permissionDecision).toBe('ask');
    } finally {
      spy.mockRestore();
    }
  });
  it('asks when the push command could not be read', async () => {
    const { output } = await runHook('PreToolUse', pre('git push origin feature/x'), { adapters: [{ mapEvents: () => [{ event: 'push.requested', data: { repoDir: CWD, refs: [], parseError: 'bad quote' } }] }], exec: gh('[]'), git: git(), log: undefined, projectDir: CWD });
    expect(output.hookSpecificOutput.permissionDecision).toBe('ask');
    expect(output.hookSpecificOutput.permissionDecisionReason).toMatch(/bad quote/);
  });
  it('does not call gh for a command that is not a push', async () => {
    const exec = gh('[]');
    expect((await run('git status', exec)).output).toBeNull();
  });
});

describe('buildResponse PreToolUse', () => {
  it('turns a block into a permission deny', () => {
    expect(buildResponse('PreToolUse', { decision: 'block', reason: 'no' })).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'no' } });
  });
});

describe('protected branches', () => {
  const denied = async (command, g, extra) => {
    const exec = gh('[]');
    const { output } = await runHook('PreToolUse', pre(command), { exec, git: g ?? git(), sleep: () => {}, log: undefined, projectDir: CWD, ...extra });
    return output?.hookSpecificOutput;
  };
  it.each([
    'git push origin master',
    'git push origin HEAD:main',
    'git push origin x:master',
    'git push origin +x:master',
    'git push origin refs/heads/master',
    'git push origin x:refs/heads/main',
    'git push --force origin master',
    'git push -f origin master',
    'git push --force-with-lease origin main',
    'git push origin feature/x master',
    'git -C sub push origin master',
    'cd sub && git push origin master',
    'git status; git push origin master',
  ])('denies %s', async (command) => {
    const d = await denied(command);
    expect(d.permissionDecision).toBe('deny');
    expect(d.permissionDecisionReason).toMatch(/feature branch and a pull request/);
  });
  it('denies a bare push, or push to a remote, while the current branch is protected', async () => {
    expect((await denied('git push', git('master'))).permissionDecision).toBe('deny');
    expect((await denied('git push origin', git('main'))).permissionDecision).toBe('deny');
    expect((await denied('git push -u origin HEAD', git('master'))).permissionDecision).toBe('deny');
  });
  it('denies deleting a protected branch', async () => {
    for (const c of ['git push --delete origin master', 'git push -d origin main', 'git push origin :master']) {
      const d = await denied(c);
      expect(d.permissionDecision).toBe('deny');
      expect(d.permissionDecisionReason).toMatch(/Deleting/);
    }
  });
  it('allows feature branches and deleting them', async () => {
    for (const c of ['git push origin feature/x', 'git push origin feature/x:feature/x', 'git push -u origin HEAD', 'git push --force origin feature/x', 'git push origin master-fix', 'git push origin x:masterful']) {
      const exec = gh('[]');
      expect((await runHook('PreToolUse', pre(c), { exec, git: git('feature/x'), sleep: () => {}, log: undefined, projectDir: CWD })).output).toBeNull();
    }
    expect((await denied('git push --delete origin feature/x'))).toBeUndefined();
  });
  it('is not fooled by quoted text, and does not guard other commands', async () => {
    expect(await denied('echo "git push origin master"')).toBeUndefined();
    expect(await denied('git commit -m "git push origin master"')).toBeUndefined();
    expect(await denied('git pull origin master')).toBeUndefined();
  });
  it('does not guard a dry run or a tag push', async () => {
    expect(await denied('git push --dry-run origin master')).toBeUndefined();
    expect(await denied('git push origin tag v1')).toBeUndefined();
  });
  it('fails open when the current branch cannot be read', async () => {
    const d = await denied('git push', () => { throw new Error('not a repo'); });
    expect(d).toBeUndefined();
  });
  it('uses the configured protected branches', async () => {
    expect((await denied('git push origin release', git(), { protectedBranches: ['release'] })).permissionDecision).toBe('deny');
    expect(await denied('git push origin master', git(), { protectedBranches: ['release'] })).toBeUndefined();
  });
});

describe('protected-branch bypasses (BEP-110)', () => {
  const decide = async (command, opts = {}) => {
    const exec = gh('[]');
    const payload = { ...pre(command), ...(opts.tool && { tool_name: opts.tool }) };
    const { output } = await runHook('PreToolUse', payload, { exec, git: opts.git ?? git(), sleep: () => {}, log: undefined, projectDir: CWD });
    return output?.hookSpecificOutput?.permissionDecision ?? 'allow';
  };
  it.each([
    'echo hi\ngit push origin master',
    'git push origin master 2>&1',
    'git push origin master 2> /dev/null',
    'git push -o ci.skip origin master',
    'git push --push-option ci.skip origin master',
    'git push --receive-pack git-receive-pack origin master',
    'git push --repo origin origin master',
    'git --git-dir .git push origin master',
    'git --work-tree . push origin master',
    'git --namespace x push origin master',
    'git push origin "refs/heads/*:refs/heads/*"',
    'git push origin "ma*"',
    'git push --mirror origin',
    'FOO=1 git push origin master',
    'env git push origin master',
    'sudo git push origin master',
    '/usr/bin/git push origin master',
    'git.exe push origin master',
    '( git push origin master )',
    'bash -c "git push origin master"',
    'git push origin $BRANCH',
    'git push origin HEAD:ma{s,}ter',
  ])('denies %s', async (command) => {
    expect(await decide(command)).toBe('deny');
  });
  it.each([
    'git push origin feature/x; git push origin master',
    'git push origin feature/x && git push origin main',
    'git push --repo=origin master',
    'git push --repo origin master',
    'git push --push-option=x origin master',
    'git push --receive-pack=x origin master',
    'git push --exec=x origin master',
    'git push origin master~0',
    'git push origin master^',
    'git push origin master^0',
    'git push origin master@{0}',
    'git push origin master~2',
    'git push origin HEAD~1:master',
    'git push origin x:master~0',
    'git push origin refs/heads/master~0',
  ])('denies %s (BEP-117)', async (command) => {
    expect(await decide(command)).toBe('deny');
  });
  it.each([
    'git push origin feature/x && git push origin feature/y',
    'git push origin feature/x~0',
    'git push --repo=origin feature/x',
    'git push --push-option=x origin feature/x',
  ])('allows %s (BEP-117)', async (command) => {
    expect(await decide(command)).toBe('allow');
  });
  it('raises one push.requested per push', () => {
    const evs = pushEvents(pre('git push origin a; cd sub && git push origin b'));
    expect(evs.map((e) => e.data.refs)).toEqual([['origin', 'a'], ['origin', 'b']]);
    expect(evs[1].data.repoDir).toBe(resolve(CWD, 'sub'));
  });
  it('treats @ like HEAD', async () => {
    expect(await decide('git push origin @', { git: git('master') })).toBe('deny');
    expect(await decide('git push origin @', { git: git('feature/x') })).toBe('allow');
  });
  it('denies --all only when a protected branch exists locally', async () => {
    const heads = (list) => vi.fn((args) => {
      if (args[0] === 'for-each-ref') return list.join('\n');
      if (args[0] === 'symbolic-ref') return 'feature/x\n';
      throw new Error(`unexpected git ${args.join(' ')}`);
    });
    expect(await decide('git push --all origin', { git: heads(['feature/x', 'master']) })).toBe('deny');
    expect(await decide('git push --all origin', { git: heads(['feature/x']) })).toBe('allow');
    expect(await decide('git push --all origin', { git: () => { throw new Error('boom'); } })).toBe('deny');
  });
  it('allows a feature push from a master checkout', async () => {
    expect(await decide('git push -u origin feature/x', { git: git('master') })).toBe('allow');
  });
  it('guards the PowerShell tool too', async () => {
    expect(await decide('git push origin master', { tool: 'PowerShell' })).toBe('deny');
    expect(await decide('cd sub; & git.exe push origin master 2>&1', { tool: 'PowerShell' })).toBe('deny');
    expect(await decide('git push origin feature/x', { tool: 'PowerShell' })).toBe('allow');
  });
  it('checks a push inside a substitution, and denies one hidden in eval', async () => {
    for (const c of ['echo $(git push origin master)', 'echo `git push origin master`', 'eval "git push origin x"']) {
      expect(await decide(c)).toBe('deny');
    }
    expect(await decide('echo `git push origin x`')).not.toBe('deny');
  });
  it.each([
    ['git push origin $(git branch --show-current)', 'Bash'],
    ['git push origin "$(git branch --show-current)"', 'Bash'],
    ['git push origin $(git rev-parse --abbrev-ref HEAD)', 'Bash'],
    ['git push origin `git branch --show-current`', 'Bash'],
    ['git push origin (git branch --show-current)', 'PowerShell'],
    ['git push origin $(git branch --show-current)', 'PowerShell'],
    ['git push origin HEAD:$(git branch --show-current)', 'Bash'],
  ])('resolves the current-branch idiom %s to the current branch', async (command, tool) => {
    expect(await decide(command, { tool, git: git('feature/x') })).toBe('allow');
    expect(await decide(command, { tool, git: git('master') })).toBe('deny');
  });
  it('treats a heads/<protected> destination like refs/heads/<protected>', async () => {
    expect(await decide('git push origin HEAD:heads/master')).toBe('deny');
    expect(await decide('git push origin HEAD:heads/feature/x')).toBe('allow');
  });
  it('still denies other substitutions', async () => {
    expect(await decide('git push origin $(git branch --show-current)x')).toBe('deny');
    expect(await decide('git push origin $(echo master)')).toBe('deny');
  });
  it('fails closed when the protected-branch check throws', async () => {
    const { output } = await runHook('PreToolUse', pre('git push origin master'), {
      exec: gh('[]'), git: git(), sleep: () => {}, log: undefined, projectDir: CWD, protectedBranches: /** @type {any} */ (42),
    });
    expect(output.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(output.hookSpecificOutput.permissionDecisionReason).toMatch(/could not check/);
  });
});
