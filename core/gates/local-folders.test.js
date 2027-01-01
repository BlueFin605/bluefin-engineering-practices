import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { inspect, submoduleReport } from './local-folders.js';

vi.setConfig({ testTimeout: 60000, hookTimeout: 60000 });

const ID = ['-c', 'user.email=t@example.com', '-c', 'user.name=T', '-c', 'commit.gpgsign=false', '-c', 'protocol.file.allow=always'];
let template;
let base;
let main;
const git = (args, cwd = main) => execFileSync('git', [...ID, ...args], { cwd, encoding: 'utf8', windowsHide: true, stdio: 'pipe' }).trim();
const commit = (name, cwd = main) => {
  writeFileSync(join(cwd, name), 'x\n');
  git(['add', name], cwd);
  git(['commit', '-q', '-m', name], cwd);
};
/** A bare origin with one commit on master, and a clone of it: copies of the template, which is built once. */
const cloned = (name) => {
  const dir = `${base}/${name}`;
  cpSync(`${template}/seed.git`, `${dir}.git`, { recursive: true });
  cpSync(`${template}/seed`, dir, { recursive: true });
  const config = `${dir}/.git/config`;
  writeFileSync(config, readFileSync(config, 'utf8').replace(/url = .*/, `url = ${dir}.git`));
  return dir;
};
/** Merge `branch` with a merge commit and push, as a merged pull request does. */
const mergePr = (branch) => {
  git(['checkout', '-q', 'master']);
  git(['merge', '-q', '--no-ff', '-m', `merge ${branch}`, branch]);
  git(['push', '-q', 'origin', 'master']);
};
const report = async (cwd = main) => (await inspect(cwd)).message;

beforeAll(() => {
  template = mkdtempSync(join(tmpdir(), 'bep-folders-template-')).replace(/\\/g, '/');
  const dir = `${template}/seed`;
  git(['init', '-q', '--bare', '-b', 'master', 'seed.git'], template);
  git(['clone', '-q', `${dir}.git`, 'seed'], template);
  git(['checkout', '-q', '-B', 'master'], dir);
  commit('seed', dir);
  git(['push', '-q', '-u', 'origin', 'master'], dir);
  git(['remote', 'set-head', 'origin', 'master'], dir);
});
afterAll(() => rmSync(template, { recursive: true, force: true }));
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'bep-folders-')).replace(/\\/g, '/');
  main = cloned('work');
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe('local folder check', () => {
  it('passes on a tidy clone', async () => {
    expect(await inspect(main)).toEqual({ code: 0, message: 'ok: local folders are tidy' });
  });

  it('reports the main folder off the default branch, also when run from a linked worktree', async () => {
    git(['worktree', 'add', '-q', '-b', 'mine', `${base}/wt`]);
    git(['checkout', '-q', '-b', 'old']);
    expect((await inspect(main)).code).toBe(1);
    expect(await report(`${base}/wt`)).toContain('main folder is on old, not master');
  });

  it('fetches, then reports the default branch behind origin', async () => {
    git(['clone', '-q', 'work.git', 'other'], base);
    commit('b', `${base}/other`);
    git(['push', '-q', 'origin', 'master'], `${base}/other`);
    expect(await report()).toContain('master is 1 commit behind origin/master');
    // Report only: the branch itself has not moved.
    expect(git(['log', '--format=%s', 'master'])).toBe('seed');
  });

  it('fetches again only once the last fetch is 10 minutes old, and never prunes', async () => {
    git(['push', '-q', 'origin', 'master:refs/heads/topic']);
    git(['fetch', '-q', 'origin']);
    git(['config', 'fetch.prune', 'true']);
    git(['clone', '-q', 'work.git', 'other'], base);
    commit('b', `${base}/other`);
    git(['push', '-q', 'origin', 'master', ':topic'], `${base}/other`);
    expect((await inspect(main)).code).toBe(0);
    const old = Date.now() / 1000 - 601;
    utimesSync(`${main}/.git/FETCH_HEAD`, old, old);
    expect(await report()).toContain('master is 1 commit behind origin/master');
    expect(git(['branch', '-r'])).toContain('origin/topic');
  });

  it('reports merged branches and worktrees, and says which worktree has changes', async () => {
    git(['worktree', 'add', '-q', '-b', 'feature/done', `${base}/wt`]);
    commit('a', `${base}/wt`);
    git(['branch', 'feature/plain', 'feature/done']);
    mergePr('feature/done');
    writeFileSync(`${base}/wt/unsaved`, 'x');
    const out = await report();
    expect(out).toMatch(/merged worktrees: .*wt \(has changes\)/);
    expect(out).toContain('merged branches: feature/plain');
    expect(out).not.toContain('merged branches: feature/done');
    expect(existsSync(`${base}/wt/unsaved`)).toBe(true);
  });

  it('does not call a worktree that was only just cut merged', async () => {
    git(['worktree', 'add', '-q', '-b', 'fresh', `${base}/wt`]);
    commit('later');
    git(['push', '-q', 'origin', 'master']);
    expect((await inspect(main)).code).toBe(0);
  });

  it('reports prunable worktrees and leaves them registered', async () => {
    git(['worktree', 'add', '-q', '-b', 'gone', `${base}/wt`]);
    rmSync(`${base}/wt`, { recursive: true, force: true });
    expect(await report()).toMatch(/prunable worktrees: .*wt/);
    expect(git(['worktree', 'list'])).toContain('/wt');
  });

  it('reports branches with commits on no remote, not pushed ones', async () => {
    git(['checkout', '-q', '-b', 'pushed']);
    commit('p');
    git(['push', '-q', 'origin', 'pushed']);
    git(['checkout', '-q', '-b', 'local-only']);
    commit('l');
    git(['checkout', '-q', 'master']);
    expect(await report()).toMatch(/commits on no remote: local-only$/m);
  });

  it('shortens long lists', async () => {
    git(['checkout', '-q', '-b', 'b0']);
    commit('a');
    mergePr('b0');
    for (let i = 1; i < 8; i++) git(['branch', `b${i}`, 'b0']);
    expect(await report()).toContain('merged branches: b0, b1, b2 (+5 more)');
  });

  it('compares each submodule with the pin on the default branch, and reports its own leftovers', async () => {
    const mod = cloned('mod');
    git(['submodule', 'add', '-q', `${base}/mod.git`, 'a-tidy-pin']);
    git(['submodule', 'add', '-q', `${base}/mod.git`, 'mod']);
    git(['commit', '-q', '-m', 'add mod']);
    git(['push', '-q', 'origin', 'master']);
    expect((await inspect(main)).code).toBe(0);
    commit('m2', mod);
    git(['push', '-q', 'origin', 'master'], mod);
    git(['fetch', '-q'], `${main}/mod`);
    git(['update-index', '--cacheinfo', `160000,${git(['rev-parse', 'HEAD'], mod)},mod`]);
    git(['commit', '-q', '-m', 'pin mod']);
    git(['push', '-q', 'origin', 'master']);
    git(['branch', 'extra'], `${main}/mod`);
    git(['branch', 'extra'], `${main}/a-tidy-pin`);
    const out = await report();
    expect(out).toContain('submodule mod: 1 commit behind its pin; 1 merged branch\n- submodule a-tidy-pin: 1 merged branch');
  });

  it('says when a submodule is ahead of its pin or off its default branch, and when one cannot be checked', async () => {
    cloned('mod');
    git(['submodule', 'add', '-q', `${base}/mod.git`, 'mod']);
    git(['submodule', 'add', '-q', `${base}/mod.git`, 'broken']);
    git(['commit', '-q', '-m', 'add']);
    git(['push', '-q', 'origin', 'master']);
    git(['checkout', '-q', '-b', 'topic'], `${main}/mod`);
    commit('m2', `${main}/mod`);
    git(['remote', 'remove', 'origin'], `${main}/broken`);
    git(['worktree', 'add', '-q', '-b', 'mine', `${base}/wt`], `${main}/mod`);
    for (const cwd of [`${main}/mod`, `${base}/wt`]) expect(await report(cwd)).toContain('main folder is on topic, not master');
    const out = await report();
    expect(out).toContain('submodule mod: 1 commit ahead of its pin; on topic, not master; commits on no remote: mine, topic');
    expect(out).toMatch(/submodule broken: could not be checked \(.*origin/);
  });

  it('handles a repository whose git directory is elsewhere', async () => {
    git(['clone', '-q', '--separate-git-dir', `${base}/elsewhere`, 'work.git', 'split'], base);
    expect((await inspect(`${base}/split`)).code).toBe(0);
    git(['checkout', '-q', '-b', 'old'], `${base}/split`);
    expect(await report(`${base}/split`)).toContain('main folder is on old, not master');
  });

  it('says when the submodule list cannot be read', async () => {
    writeFileSync(`${main}/.gitmodules`, '[broken');
    expect(await report()).toContain('submodules could not be checked');
  });

  it('cuts a long submodule list, never the ones off their pin', () => {
    const tidyPin = Array.from({ length: 11 }, (_, i) => `- submodule s${i}: 1 merged branch`);
    const out = submoduleReport([...tidyPin, '- submodule late: not at its pin']);
    expect(out).toHaveLength(6);
    expect(out[0]).toBe('- submodule late: not at its pin');
    expect(out[5]).toBe('- and 7 more submodules');
  });

  it('fails open: no origin, not a repository, or an origin that cannot be reached', async () => {
    git(['remote', 'set-url', 'origin', `${base}/missing.git`]);
    expect(await inspect(main)).toMatchObject({ code: 0, message: expect.stringContaining('tidy (could not fetch for the main folder') });
    git(['checkout', '-q', '-b', 'old']);
    expect(await report()).toMatch(/main folder is on old[\s\S]*could not fetch/);
    // A failed fetch must not count as a recent one.
    expect(await report()).toContain('could not fetch');
    git(['remote', 'remove', 'origin']);
    expect(await inspect(main)).toMatchObject({ code: 0, message: expect.stringContaining('skipped') });
    mkdirSync(`${base}/plain`);
    expect(await inspect(`${base}/plain`)).toMatchObject({ code: 0, message: expect.stringContaining('skipped') });
  });
});
