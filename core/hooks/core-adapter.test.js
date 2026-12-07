import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { findPrCommand, mapEvents } from './core-adapter.js';

const CWD = resolve('/work/repo');
const bash = (command, extra = {}) => ({ tool_name: 'Bash', cwd: CWD, tool_input: { command }, tool_response: { stdout: '' }, ...extra });
const view = (obj) => JSON.stringify(obj);
const URL = 'https://github.com/acme/widgets/pull/42';

/** exec mock: replies with `reply` (string or function), records calls. */
const mockExec = (reply) => {
  const calls = [];
  const exec = vi.fn((file, args, opts) => {
    calls.push({ file, args, cwd: opts.cwd });
    return typeof reply === 'function' ? reply(file, args, opts) : reply;
  });
  return { exec, calls };
};

describe('mapEvents pr.changed', () => {
  it('maps gh pr create using the URL in stdout, without calling gh', () => {
    const { exec, calls } = mockExec('');
    const events = mapEvents('PostToolUse', bash('gh pr create --title x --body y', { tool_response: { stdout: `Creating...\n${URL}\n` } }), { exec });
    expect(events).toEqual([{ event: 'pr.changed', data: { repoDir: CWD, pr: 42, url: URL } }]);
    expect(calls).toHaveLength(0);
  });

  it('falls back to gh pr view when create printed no URL', () => {
    const { exec, calls } = mockExec(view({ number: 7, url: 'https://github.com/acme/widgets/pull/7', state: 'OPEN' }));
    const events = mapEvents('PostToolUse', bash('gh pr create --fill'), { exec });
    expect(events[0].data).toEqual({ repoDir: CWD, pr: 7, url: 'https://github.com/acme/widgets/pull/7' });
    expect(calls[0]).toEqual({ file: 'gh', args: ['pr', 'view', '--json', 'number,url,state'], cwd: CWD });
  });

  it('maps cd x && git push when the branch has an open PR, running gh in the cd target', () => {
    const { exec, calls } = mockExec(view({ number: 42, url: URL, state: 'OPEN' }));
    const events = mapEvents('PostToolUse', bash('cd sub/dir && git push origin feature/x'), { exec });
    expect(events).toEqual([{ event: 'pr.changed', data: { repoDir: resolve(CWD, 'sub/dir'), pr: 42, url: URL } }]);
    expect(calls[0].cwd).toBe(resolve(CWD, 'sub/dir'));
  });

  it('honours git -C <dir>', () => {
    const { exec, calls } = mockExec(view({ number: 1, url: URL, state: 'OPEN' }));
    mapEvents('PostToolUse', bash('git -C ../other push -u origin x'), { exec });
    expect(calls[0].cwd).toBe(resolve(CWD, '../other'));
  });

  it('emits nothing when a push has no PR (gh pr view fails)', () => {
    const { exec } = mockExec(() => { throw new Error('no pull requests found for branch'); });
    expect(mapEvents('PostToolUse', bash('git push'), { exec })).toEqual([]);
  });

  it('emits nothing for a closed or merged PR', () => {
    for (const state of ['CLOSED', 'MERGED']) {
      const { exec } = mockExec(view({ number: 3, url: URL, state }));
      expect(mapEvents('PostToolUse', bash('git push'), { exec })).toEqual([]);
    }
  });

  it.each(['git push --delete origin x', 'git push origin :x', 'git push --tags', 'git push --dry-run', 'git status', 'echo hi'])('does not look for a PR for "%s"', (command) => {
    const { exec, calls } = mockExec(view({ number: 3, url: URL, state: 'OPEN' }));
    const events = mapEvents('PostToolUse', bash(command), { exec });
    expect(calls).toHaveLength(0);
    expect(events).toEqual([]);
  });

  it('does not throw and emits nothing on gh error or garbage output', () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(mapEvents('PostToolUse', bash('git push'), { exec: () => { throw new Error('gh: not logged in'); } })).toEqual([]);
      expect(mapEvents('PostToolUse', bash('git push'), { exec: () => 'not json' })).toEqual([]);
      expect(err).toHaveBeenCalled();
    } finally {
      err.mockRestore();
    }
  });

  it('ignores non-Bash tools and other hook types', () => {
    const { exec, calls } = mockExec('{}');
    expect(mapEvents('PostToolUse', { tool_name: 'Write', tool_input: { command: 'git push' } }, { exec })).toEqual([]);
    expect(mapEvents('PostToolUse', { tool_name: 'Bash', tool_input: {} }, { exec })).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('still maps Stop to task.closing', () => {
    expect(mapEvents('Stop', { stop_hook_active: true })).toEqual([{ event: 'task.closing', data: { stopHookActive: true } }]);
  });
});

describe('findPrCommand', () => {
  it('splits compound commands and prefers create over push', () => {
    expect(findPrCommand('git push; gh pr create --fill', CWD)?.kind).toBe('create');
    expect(findPrCommand('false || git push | cat', CWD)).toEqual({ kind: 'push', dir: CWD });
  });
});
