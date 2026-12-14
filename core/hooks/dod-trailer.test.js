import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultGit, scanRepos } from './dod.js';
import { defaultHandlers } from './handlers.js';
import { recordSnapshot, takeHeads } from './session-files.js';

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
const begin = () => recordSnapshot({ cwd: work, stateDir: state }, [], Date.now(), 's1', takeHeads(scanRepos(defaultGit, work)));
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
});
