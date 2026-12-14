import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultGit, scanRepos } from './dod.js';
import { defaultHandlers } from './handlers.js';
import { recordSnapshot, takeHeads, takeRemotes } from './session-files.js';

vi.setConfig({ testTimeout: 60000, hookTimeout: 60000 });

let base;
let work;
let state;
const git = (args, cwd = work) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, stdio: 'pipe' });
const write = (file, text, cwd = work) => {
  mkdirSync(join(cwd, file, '..'), { recursive: true });
  writeFileSync(join(cwd, file), text);
};
let n = 0;
/** Commit a new file with the given message. */
const commit = (message) => {
  n += 1;
  write(`f${n}.txt`, `${n}\n`);
  git(['add', '.']);
  git(['commit', '-q', '-m', message]);
};
/** Start the session: its baseline records today's HEAD per repo. */
const begin = () => {
  const scans = scanRepos(defaultGit, work);
  recordSnapshot({ cwd: work, stateDir: state }, [], Date.now(), 's1', takeHeads(scans), takeRemotes(defaultGit, scans));
};
/** A baseline written before remote tips were snapshotted. */
const beginLegacy = () => recordSnapshot({ cwd: work, stateDir: state }, [], Date.now(), 's1', takeHeads(scanRepos(defaultGit, work)));
const stop = (extra = {}) =>
  defaultHandlers['task.closing']({ event: 'task.closing', data: {}, payload: { session_id: 's1' }, cwd: work, stateDir: state, getPieces: () => [], ...extra });

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'bep-trailer-')).replace(/\\/g, '/');
  work = `${base}/work`;
  state = `${base}/state`;
  mkdirSync(work);
  git(['init', '-q', '-b', 'feature/x'], work);
  git(['config', 'user.email', 't@example.com']);
  git(['config', 'user.name', 'T']);
  commit('seed');
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe('commit trailer check at task.closing', () => {
  it('allows when every new commit carries the trailer', async () => {
    begin();
    commit('first\n\nKanban: BEP-1');
    commit('second\n\nBody text.\n\nKanban: ABC2-42\nCo-Authored-By: A <a@example.com>');
    expect((await stop()).decision).toBe('allow');
  });

  it('blocks and lists the commit that lacks it', async () => {
    begin();
    commit('good\n\nKanban: BEP-1');
    commit('forgot the trailer');
    const missing = git(['log', '-1', '--format=%h']).trim();
    const r = await stop();
    expect(r.decision).toBe('block');
    expect(r.reason).toContain('Kanban: <PROJECT>-<n>');
    expect(r.reason).toContain(`${missing} forgot the trailer`);
    expect(r.reason).not.toContain('good');
  });

  it('rejects a trailer whose value is not PROJECT-n', async () => {
    begin();
    commit('bad value\n\nKanban: soon');
    expect((await stop()).decision).toBe('block');
  });

  it('skips merge commits', async () => {
    git(['switch', '-q', '-c', 'side']);
    commit('side work\n\nKanban: BEP-2');
    git(['switch', '-q', 'feature/x']);
    begin();
    git(['merge', '--no-ff', '-q', '-m', 'Merge side', 'side']);
    expect(git(['log', '-1', '--format=%p']).trim().split(' ')).toHaveLength(2);
    // the merged-in commit carries a trailer; the merge itself has none
    expect((await stop()).decision).toBe('allow');
  });

  it('uses the trailer key from config', async () => {
    begin();
    commit('tracked elsewhere\n\nTicket: BEP-7');
    expect((await stop()).decision).toBe('block');
    expect((await stop({ trailerKey: 'Ticket' })).decision).toBe('allow');
  });

  it('does nothing when the session made no commits', async () => {
    begin();
    const calls = [];
    const r = await stop({ git: (args, cwd) => (calls.push(args[0]), defaultGit(args, cwd)) });
    expect(r.decision).toBe('allow');
    expect(calls).not.toContain('log');
  });

  it('does nothing without a recorded baseline', async () => {
    commit('no trailer');
    expect((await stop()).decision).toBe('allow');
  });

  it('fails open when git log fails', async () => {
    begin();
    commit('no trailer');
    const r = await stop({ git: (args, cwd) => (args[0] === 'log' ? (() => { throw new Error('boom'); })() : defaultGit(args, cwd)) });
    expect(r.decision).toBe('allow');
  });

  it('costs one git log per repo', async () => {
    begin();
    commit('a\n\nKanban: BEP-1');
    commit('b\n\nKanban: BEP-1');
    const calls = [];
    await stop({ git: (args, cwd) => (calls.push(args[0]), defaultGit(args, cwd)) });
    expect(calls.filter((c) => c === 'log')).toHaveLength(1);
  });

  describe('ignores commits the session did not make', () => {
    let up;
    /** A bare "origin" with master, cloned into work (remote-tracking refs exist). */
    const withOrigin = () => {
      up = `${base}/up`;
      const other = `${base}/other`;
      git(['init', '-q', '--bare', '-b', 'master', up], base);
      git(['switch', '-q', '-c', 'master']);
      git(['remote', 'add', 'origin', up]);
      git(['push', '-q', 'origin', 'master']);
      git(['clone', '-q', up, other], base);
      git(['config', 'user.email', 'o@example.com'], other);
      git(['config', 'user.name', 'O'], other);
      return other;
    };
    const otherCommit = (other, msg) => {
      write(`o${(n += 1)}.txt`, 'x', other);
      git(['add', '.'], other);
      git(['commit', '-q', '-m', msg], other);
      git(['push', '-q', 'origin', 'master'], other);
    };

    it('a pulled GitHub web squash commit (own author, noreply committer)', async () => {
      const other = withOrigin();
      begin();
      write('web.txt', 'x', other);
      git(['add', '.'], other);
      execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'web squash, no trailer'], {
        cwd: other, stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_EMAIL: 'noreply@github.com' },
      });
      git(['push', '-q', 'origin', 'master'], other);
      git(['pull', '-q', '--no-rebase', '--ff-only', 'origin', 'master']);
      expect((await stop()).decision).toBe('allow');
    });

    it('flags a backdated own commit made during the session', async () => {
      begin();
      write('back.txt', 'x');
      git(['add', '.']);
      const past = '2020-01-01T00:00:00 +0000';
      execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'backdated, no trailer', '--date', past], { cwd: work, stdio: 'pipe' });
      const r = await stop();
      expect(r.decision).toBe('block');
      expect(r.reason).toContain('backdated, no trailer');
    });

    it('does not flag an own pre-session commit that a rebase re-committed', async () => {
      const other = withOrigin();
      git(['switch', '-q', '-c', 'feature/y']);
      commit('old own, no trailer');
      begin();
      otherCommit(other, 'theirs');
      git(['fetch', '-q', 'origin']);
      git(['rebase', '-q', 'origin/master']);
      expect((await stop()).decision).toBe('allow');
    });

    it('flags the session\'s own un-trailered commit that it pushed before Stop', async () => {
      withOrigin();
      git(['switch', '-q', '-c', 'feature/y']);
      begin();
      commit('pushed, no trailer');
      git(['push', '-q', '-u', 'origin', 'feature/y']);
      const r = await stop();
      expect(r.decision).toBe('block');
      expect(r.reason).toContain('pushed, no trailer');
    });

    it('passes the session\'s own trailered commit that it pushed', async () => {
      withOrigin();
      git(['switch', '-q', '-c', 'feature/y']);
      begin();
      commit('pushed\n\nKanban: BEP-1');
      git(['push', '-q', '-u', 'origin', 'feature/y']);
      expect((await stop()).decision).toBe('allow');
    });

    it('a pull of others\' commits authored during the session, after the session pushed its own', async () => {
      const other = withOrigin();
      begin();
      commit('mine\n\nKanban: BEP-1');
      git(['push', '-q', 'origin', 'feature/x:refs/heads/feature/x']);
      otherCommit(other, 'theirs, no trailer');
      git(['pull', '-q', '--no-rebase', 'origin', 'master']);
      expect((await stop()).decision).toBe('allow');
    });

    it('without a remote snapshot (older baseline) falls back to excluding every remote ref', async () => {
      withOrigin();
      git(['switch', '-q', '-c', 'feature/y']);
      beginLegacy();
      commit('pushed, no trailer');
      git(['push', '-q', '-u', 'origin', 'feature/y']);
      expect((await stop()).decision).toBe('allow');
    });

    it('costs two git calls at Stop (log and config) and one for-each-ref at the baseline', async () => {
      withOrigin();
      const calls = [];
      const spy = (args, cwd, input) => (calls.push(args[0]), defaultGit(args, cwd, input));
      const scans = scanRepos(defaultGit, work);
      expect(Object.keys(takeRemotes(spy, scans))).toHaveLength(1);
      expect(calls).toEqual(['for-each-ref']);
      begin();
      commit('a\n\nKanban: BEP-1');
      calls.length = 0;
      await stop({ git: spy });
      expect(calls.filter((c) => c === 'log')).toHaveLength(1);
      expect(calls.filter((c) => c === 'config')).toHaveLength(1);
    });

    it('a pull that brings others\' commits', async () => {
      const other = withOrigin();
      begin();
      otherCommit(other, 'theirs, no trailer');
      git(['pull', '-q', '--no-rebase', '--ff-only', 'origin', 'master']);
      expect((await stop()).decision).toBe('allow');
    });

    it('a rebase onto upstream checks only the session\'s own rebased commits', async () => {
      const other = withOrigin();
      begin();
      commit('mine ok\n\nKanban: BEP-1');
      otherCommit(other, 'theirs, no trailer');
      git(['fetch', '-q', 'origin']);
      git(['rebase', '-q', 'origin/master']);
      expect((await stop()).decision).toBe('allow');
      commit('mine, no trailer');
      const r = await stop();
      expect(r.decision).toBe('block');
      expect(r.reason).toContain('mine, no trailer');
      expect(r.reason).not.toContain('theirs');
      expect(r.reason).not.toContain('mine ok');
    });

    it('a merge of origin/master', async () => {
      const other = withOrigin();
      begin();
      commit('mine\n\nKanban: BEP-1');
      otherCommit(other, 'theirs, no trailer');
      git(['fetch', '-q', 'origin']);
      git(['merge', '-q', '--no-ff', '-m', 'Merge origin', 'origin/master']);
      expect((await stop()).decision).toBe('allow');
    });

    it('a switch to a branch with older un-trailered commits', async () => {
      git(['switch', '-q', '-c', 'old']);
      write('old.txt', 'x');
      git(['add', '.']);
      const past = '2020-01-01T00:00:00 +0000';
      execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'old, no trailer'], {
        cwd: work, stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_DATE: past, GIT_COMMITTER_DATE: past },
      });
      git(['switch', '-q', 'feature/x']);
      begin();
      git(['switch', '-q', 'old']);
      expect((await stop()).decision).toBe('allow');
    });

    it('still flags the session\'s own un-trailered commit after switching branch', async () => {
      git(['switch', '-q', '-c', 'other-branch']);
      begin();
      commit('mine, no trailer');
      const r = await stop();
      expect(r.decision).toBe('block');
      expect(r.reason).toContain('mine, no trailer');
    });
  });
});
