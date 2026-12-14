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
const run = (command, exec, g = git()) => runHook('PreToolUse', pre(command), { exec, git: g, sleep: () => {}, log: undefined, projectDir: CWD });

describe('push.requested mapping', () => {
  it('maps git push on PreToolUse with its remote and refspecs', () => {
    expect(mapEvents('PreToolUse', pre('git push -u origin feature/x HEAD:y'))).toEqual([{ event: 'push.requested', data: { repoDir: CWD, refs: ['origin', 'feature/x', 'HEAD:y'] } }]);
  });
  it('ignores non-push commands, dry runs, deletes and gh pr create', () => {
    for (const c of ['git status', 'git push --dry-run', 'git push --delete origin x', 'git push origin :x', 'gh pr create --fill', 'ls']) {
      expect(mapEvents('PreToolUse', pre(c))).toEqual([]);
    }
  });
  it('does not emit pr.changed on PreToolUse', () => {
    expect(mapEvents('PreToolUse', pre('gh pr create')).map((e) => e.event)).not.toContain('pr.changed');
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
    expect((await run('git push origin master', gh(forkOnly))).output).toBeNull();
    const mixed = JSON.stringify([{ number: 4, state: 'MERGED', isCrossRepository: true }, { number: 2, state: 'MERGED', isCrossRepository: false }]);
    expect((await run('git push origin master', gh(mixed))).output.hookSpecificOutput.permissionDecision).toBe('deny');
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
  it('fails open, with a message, when gh fails', async () => {
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const { output } = await run('git push origin feature/x', gh(() => { throw new Error('gh: command not found'); }));
      expect(output.hookSpecificOutput).toBeUndefined();
      expect(output.systemMessage).toMatch(/gh: command not found/);
      expect(spy.mock.calls.join('')).toMatch(/failed open/);
    } finally {
      spy.mockRestore();
    }
  });
  it('fails open on unparseable gh output', async () => {
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect((await run('git push origin feature/x', gh('not json'))).output.systemMessage).toBeDefined();
    } finally {
      spy.mockRestore();
    }
  });
  it('does not call gh for a command that is not a push', async () => {
    const exec = gh('[]');
    expect((await run('git status', exec)).output).toBeNull();
    expect(exec).not.toHaveBeenCalled();
  });
});

describe('buildResponse PreToolUse', () => {
  it('turns a block into a permission deny', () => {
    expect(buildResponse('PreToolUse', { decision: 'block', reason: 'no' })).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'no' } });
  });
});
