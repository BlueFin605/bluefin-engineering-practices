import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkPrSize, DEFAULT_PR_SIZE_EXCLUDE, parseNumstat } from './pr-size.js';

let repo;
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const write = (rel, text) => {
  const full = join(repo, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
};
const lines = (n) => Array.from({ length: n }, (_, i) => `line ${i}\n`).join('');
const commit = (msg) => {
  git('add', '-A');
  git('commit', '-q', '-m', msg);
};

// `gh` stand-in: reports base `main` and the given labels; everything else runs for real.
const fakeRun = ({ labels = [], ghFails = false } = {}) => (cmd, args, cwd) => {
  if (cmd === 'gh') {
    if (ghFails) throw new Error('gh: not logged in');
    return args.includes('labels') ? JSON.stringify({ labels: labels.map((name) => ({ name })) }) : JSON.stringify({ baseRefName: 'main' });
  }
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
};

beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'pr-size-')));
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  write('README.md', 'base\n');
  commit('base');
  git('checkout', '-q', '-b', 'feature');
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe('parseNumstat', () => {
  it('sums added and deleted lines, drops binary files and resolves renames (-z format)', () => {
    const text = '3\t2\tsrc/a.js\0-\t-\timg.png\0' + '1\t1\t\0old.js\0new.js\0' + '0\t4\tsrc/\u00e9.js\0';
    expect(parseNumstat(text)).toEqual([
      { file: 'src/a.js', lines: 5 },
      { file: 'new.js', lines: 2 },
      { file: 'src/\u00e9.js', lines: 4 },
    ]);
  });
});

describe('checkPrSize', () => {
  it('passes under the limit', () => {
    write('a.js', lines(50));
    commit('a');
    const r = checkPrSize({ cwd: repo, pr: '1', limit: 100, run: fakeRun() });
    expect(r).toMatchObject({ ok: true, total: 50 });
  });

  it('fails over the limit, lists the 5 largest files and says how to proceed', () => {
    [10, 20, 30, 40, 50, 60, 70].forEach((n) => write(`f${n}.js`, lines(n)));
    commit('many');
    const r = checkPrSize({ cwd: repo, pr: '1', limit: 100, run: fakeRun() });
    expect(r.ok).toBe(false);
    expect(r.total).toBe(280);
    expect(r.message).toContain('280');
    for (const n of [70, 60, 50, 40, 30]) expect(r.message).toContain(`f${n}.js`);
    expect(r.message).not.toContain('f20.js');
    expect(r.message).toContain('Split the pull request');
    expect(r.message).toContain('size-exception');
  });

  it('counts deleted lines too', () => {
    write('big.txt', lines(80));
    commit('add on main side');
    git('checkout', '-q', 'main');
    git('merge', '-q', 'feature');
    git('checkout', '-q', '-b', 'feature2');
    write('big.txt', 'x\n');
    write('new.js', lines(30));
    commit('shrink');
    const r = checkPrSize({ cwd: repo, pr: '1', limit: 100, run: fakeRun() });
    expect(r.ok).toBe(false);
  });

  it('does not count excluded files by default or binary files', () => {
    write('package-lock.json', lines(900));
    write('sub/yarn.lock', lines(900));
    write('a.snap', lines(900));
    write('logo.svg', lines(900));
    write('Foo.Designer.cs', lines(900));
    write('dist/out.js', lines(900));
    write('packages/app/dist/out.js', lines(900));
    writeFileSync(join(repo, 'blob.bin'), Buffer.from([0, 1, 2, 0, 255, 0, 3]));
    write('src/real.js', lines(10));
    commit('mixed');
    const r = checkPrSize({ cwd: repo, pr: '1', limit: 100, run: fakeRun() });
    expect(r).toMatchObject({ ok: true, total: 10 });
    expect(DEFAULT_PR_SIZE_EXCLUDE).toContain('**/dist/**');
  });

  it('honours configured exclude globs in place of the defaults (the lock file now counts)', () => {
    write('gen/out.js', lines(500));
    write('package-lock.json', lines(300));
    commit('gen');
    const r = checkPrSize({ cwd: repo, pr: '1', limit: 100, exclude: ['gen/**'], run: fakeRun() });
    expect(r).toMatchObject({ ok: false, total: 300 });
  });

  it('passes an oversize PR that carries the exception label', () => {
    write('a.js', lines(500));
    commit('big');
    const r = checkPrSize({ cwd: repo, pr: '1', limit: 100, run: fakeRun({ labels: ['size-exception'] }) });
    expect(r.ok).toBe(true);
    expect(r.message).toContain('size-exception');
    const other = checkPrSize({ cwd: repo, pr: '1', limit: 100, label: 'big-ok', run: fakeRun({ labels: ['size-exception'] }) });
    expect(other.ok).toBe(false);
  });

  it('treats a gh failure as no exception, not a crash', () => {
    write('a.js', lines(500));
    commit('big');
    // gh is down, so the PR base is unknown; the remote default branch is used and there is none either.
    const run = fakeRun({ ghFails: true });
    expect(checkPrSize({ cwd: repo, pr: '1', limit: 100, run }).ok).toBe(true);
    // With a remote default branch, the base is found without gh and the failed label read means no exception.
    git('update-ref', 'refs/remotes/origin/main', 'main');
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    const r = checkPrSize({ cwd: repo, pr: '1', limit: 100, run });
    expect(r).toMatchObject({ ok: false, total: 500 });
  });

  it('passes when no base branch is found', () => {
    git('checkout', '-q', '-b', 'orphan-work');
    git('branch', '-q', '-D', 'main');
    write('a.js', lines(500));
    commit('big');
    const r = checkPrSize({ cwd: repo, pr: '1', limit: 100, run: fakeRun({ ghFails: true }) });
    expect(r).toMatchObject({ ok: true, total: 0 });
    expect(r.message).toContain('no base branch');
  });
  it('names a non-ASCII path unquoted', () => {
    write('src/\u00e9t\u00e9.js', lines(30));
    commit('accents');
    const r = checkPrSize({ cwd: repo, pr: '1', limit: 5, run: fakeRun() });
    expect(r.ok).toBe(false);
    expect(r.message).toContain('src/\u00e9t\u00e9.js');
  });
});

describe('pr-size.js as a command', () => {
  const script = fileURLToPath(new URL('./pr-size.js', import.meta.url));
  const run = (env = {}) => spawnSync(process.execPath, [script], { cwd: repo, encoding: 'utf8', env: { ...process.env, BEP_PR: '', ...env } });
  // The remote's default branch is the base when there is no PR number.
  const pointOriginAtMain = () => {
    git('update-ref', 'refs/remotes/origin/main', 'main');
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  };

  it('exits 1 and prints the failure for an over-limit change', () => {
    pointOriginAtMain();
    write('big.js', lines(60));
    commit('big');
    const r = run({ BEP_PR_SIZE_LIMIT: '50' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('over the limit of 50');
  });

  it('exits 0 within the limit', () => {
    pointOriginAtMain();
    write('small.js', lines(5));
    commit('small');
    const r = run({ BEP_PR_SIZE_LIMIT: '50' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('within the limit');
  });

  it('exits 0 with "not checked" when no base is found', () => {
    write('big.js', lines(60));
    commit('big');
    const r = run({ BEP_PR_SIZE_LIMIT: '50' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('not checked');
  });
});
