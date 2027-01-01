import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { defaultExec, explainExecError, findPrCommand, mapEvents } from './core-adapter.js';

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

describe('explainExecError', () => {
  const enoent = Object.assign(new Error('spawnSync gh ENOENT'), { code: 'ENOENT' });
  it('names the folder when that is what is missing, not the program', () => {
    expect(explainExecError(enoent, resolve('/no/such/folder'))).toMatchObject({ message: `the folder ${resolve('/no/such/folder')} does not exist`, cause: enoent });
  });
  it('is what defaultExec throws for a missing folder', () => {
    vi.stubEnv('BEP_TEST', '');
    try {
      expect(() => defaultExec(process.execPath, ['--version'], { cwd: resolve('/no/such/folder') })).toThrow(/the folder .* does not exist/);
    } finally {
      vi.stubEnv('BEP_TEST', '1');
    }
  });
  it('leaves every other error alone', () => {
    const other = new Error('boom');
    expect(explainExecError(enoent, process.cwd())).toBe(enoent);
    expect(explainExecError(other, resolve('/no/such/folder'))).toBe(other);
  });
});

describe('mapEvents pr.changed', () => {
  it('looks up the pull request in the folder a variable names', () => {
    const { exec, calls } = mockExec(view({ number: 42, url: URL, state: 'OPEN' }));
    const events = mapEvents('PostToolUse', bash('B=../other\ncd "$B" && git push'), { exec });
    expect(calls[0].cwd).toBe(resolve(CWD, '../other'));
    expect(events[0].data.repoDir).toBe(resolve(CWD, '../other'));
  });

  it('maps gh pr create using the URL in stdout, without calling gh', () => {
    const { exec, calls } = mockExec('');
    const events = mapEvents('PostToolUse', bash('gh pr create --title x --body y', { tool_response: { stdout: `Creating...\n${URL}\n` } }), { exec });
    expect(events).toEqual([{ event: 'pr.changed', data: { repoDir: CWD, pr: 42, url: URL } }]);
    expect(calls).toHaveLength(0);
  });

  it('maps every pull request that was created, each with the directory it was created from', () => {
    const { exec } = mockExec('');
    const other = 'https://github.com/acme/other/pull/9';
    const created = (command) => mapEvents('PostToolUse', bash(command, { tool_response: { stdout: `pushed\n${URL}\nsee ${URL}0 too\n${other}\r\n` } }), { exec }).map((e) => e.data);
    expect(created('gh pr create --fill; cd sub && gh pr create --fill')).toEqual([
      { repoDir: CWD, pr: 42, url: URL },
      { repoDir: resolve(CWD, 'sub'), pr: 9, url: other },
    ]);
  });

  it('does not guess from the branch here when create named another repo and printed no URL', () => {
    for (const repo of ['-R acme/other', '--repo acme/other', '--repo=acme/other']) {
      const { exec, calls } = mockExec(view({ number: 7, url: URL, state: 'OPEN' }));
      const events = mapEvents('PostToolUse', bash(`gh pr create ${repo} --fill`), { exec });
      expect(events).toEqual([{ event: 'pr.changed', data: { repoDir: CWD, unavailable: expect.stringContaining('no URL') } }]);
      expect(calls).toHaveLength(0);
    }
  });

  it('reviews none when the output has more pull requests than were created, and says so', () => {
    const { exec, calls } = mockExec('');
    const stdout = `${URL}\nhttps://github.com/acme/widgets/pull/41\n`;
    const events = mapEvents('PostToolUse', bash('gh pr create --fill; gh pr list --json url', { tool_response: { stdout } }), { exec });
    expect(events).toEqual([{ event: 'pr.changed', data: { repoDir: CWD, unavailable: expect.stringContaining('2 pull request URLs for 1') } }]);
    expect(calls).toHaveLength(0);
  });

  it('reports a pull request whose URL is missing next to one that was printed', () => {
    const { exec } = mockExec('');
    const events = mapEvents('PostToolUse', bash('gh pr create --fill; cd sub; gh pr create --fill', { tool_response: { stdout: `${URL}\n` } }), { exec });
    expect(events.map((e) => e.data)).toEqual([
      { repoDir: CWD, pr: 42, url: URL },
      { repoDir: CWD, unavailable: expect.stringContaining('1 pull request URL for 2') },
    ]);
  });

  it('looks at each create when none printed a URL', () => {
    const { exec, calls } = mockExec(view({ number: 7, url: URL, state: 'OPEN' }));
    const events = mapEvents('PostToolUse', bash('gh pr create --fill; gh pr create -R acme/other --fill'), { exec });
    expect(events.map((e) => e.data)).toEqual([{ repoDir: CWD, pr: 7, url: URL }, { repoDir: CWD, unavailable: expect.stringContaining('no URL') }]);
    expect(calls).toHaveLength(1);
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

  it('emits nothing, and writes no failure to stderr, when a push has no PR (gh pr view fails)', () => {
    const writes = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((s) => (writes.push(String(s)), true));
    try {
      const { exec } = mockExec(() => { throw new Error('no pull requests found for branch'); });
      expect(mapEvents('PostToolUse', bash('git push'), { exec })).toEqual([]);
      const { exec: exec2 } = mockExec(() => { throw Object.assign(new Error('Command failed: gh pr view'), { stderr: 'no pull requests found for branch "x"' }); });
      expect(mapEvents('PostToolUse', bash('git push'), { exec: exec2 })).toEqual([]);
    } finally {
      spy.mockRestore();
    }
    expect(writes.filter((w) => w.includes('detection failed'))).toEqual([]);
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

  it('retries a transient gh pr view failure and then maps the PR', () => {
    const sleeps = [];
    let n = 0;
    const exec = () => {
      if (n++ < 2) throw new Error('Post "https://api.github.com/graphql": dial tcp: i/o timeout');
      return view({ number: 42, url: URL, state: 'OPEN' });
    };
    const events = mapEvents('PostToolUse', bash('git push'), { exec, sleep: (ms) => sleeps.push(ms) });
    expect(events[0].data.pr).toBe(42);
    expect(sleeps).toEqual([1000, 2000]);
  });

  it('refuses to spawn the real runner under test (BEP_TEST), so unstubbed tests fail loudly', () => {
    expect(() => defaultExec('gh', ['pr', 'view'], { cwd: CWD })).toThrow(/inject exec/);
    delete globalThis.__bepRealExec; // expected hit; keep the setup-file guard quiet
  });

  it('does not start a retry with less time left than the per-call timeout', () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const exec = vi.fn(() => { throw new Error('spawnSync gh ETIMEDOUT'); });
    const events = mapEvents('PostToolUse', bash('git push'), { exec, sleep: () => {}, deadline: Date.now() + 5_000 });
    expect(exec).toHaveBeenCalledTimes(1);
    expect(events[0].data.unavailable).toContain('ETIMEDOUT');
    err.mockRestore();
  });

  it('surfaces a detection failure as pr.changed {unavailable} once retries are exhausted', () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const exec = vi.fn(() => { throw new Error('spawnSync gh ETIMEDOUT'); });
      const events = mapEvents('PostToolUse', bash('git push'), { exec, sleep: () => {} });
      expect(exec).toHaveBeenCalledTimes(3);
      expect(events).toEqual([{ event: 'pr.changed', data: { repoDir: CWD, unavailable: 'spawnSync gh ETIMEDOUT' } }]);
    } finally {
      err.mockRestore();
    }
  });

  it('surfaces non-transient gh errors and garbage output without retrying, and does not throw', () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const exec = vi.fn(() => { throw new Error('gh: not logged in'); });
      expect(mapEvents('PostToolUse', bash('git push'), { exec, sleep: () => {} })[0].data.unavailable).toBe('gh: not logged in');
      expect(exec).toHaveBeenCalledTimes(1);
      expect(mapEvents('PostToolUse', bash('git push'), { exec: () => 'not json' })[0].data.unavailable).toBeTruthy();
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

describe('mapEvents pr.changed with several pushes (BEP-117)', () => {
  const post = (command) => ({ tool_name: 'Bash', cwd: CWD, tool_input: { command }, tool_response: '' });
  const view = () => vi.fn(() => JSON.stringify({ number: 7, url: 'u', state: 'OPEN' }));
  it('emits one pr.changed for pushes from the same directory', () => {
    const exec = view();
    const events = mapEvents('PostToolUse', post('git push origin a && git push origin b'), { exec });
    expect(events).toHaveLength(1);
    expect(exec).toHaveBeenCalledTimes(1);
  });
  it('emits one per directory and skips deleting pushes', () => {
    const events = mapEvents('PostToolUse', post('git push origin a; cd sub && git push origin b; git push --delete origin c'), { exec: view() });
    expect(events.map((e) => e.data.repoDir)).toEqual([CWD, resolve(CWD, 'sub')]);
    expect(mapEvents('PostToolUse', post('git push --delete origin a'), { exec: view() })).toEqual([]);
  });
});

describe('findPrCommand', () => {
  it('splits compound commands and prefers create over push', () => {
    expect(findPrCommand('git push; gh pr create --fill', CWD)?.kind).toBe('create');
    expect(findPrCommand('false || git push | cat', CWD)).toEqual({ kind: 'push', dir: CWD, refs: [] });
  });
});
