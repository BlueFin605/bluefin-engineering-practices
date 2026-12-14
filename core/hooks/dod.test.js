import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultHandlers } from './handlers.js';
import { collectChanges, defaultGit, parseStatusV2 } from './dod.js';

// Real git repos are slow on Windows, especially with submodules.
vi.setConfig({ testTimeout: 60000, hookTimeout: 60000 });

let base;
let work;
let state;
const git = (args, cwd = work) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8', windowsHide: true, stdio: 'pipe' });
const write = (file, text, cwd = work) => {
  mkdirSync(join(cwd, file, '..'), { recursive: true });
  writeFileSync(join(cwd, file), text);
};
const identify = (cwd) => {
  git(['config', 'user.email', 't@example.com'], cwd);
  git(['config', 'user.name', 'T'], cwd);
};

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'bep-dod-')).replace(/\\/g, '/');
  work = `${base}/work`;
  state = `${base}/state`;
  git(['init', '-q', '--bare', `${base}/origin.git`], base);
  mkdirSync(work);
  git(['init', '-q', '-b', 'master'], work);
  identify(work);
  git(['remote', 'add', 'origin', `${base}/origin.git`]);
  write('README.md', 'seed\n');
  write('package.json', '{}\n'); // checks are project checks: they need a package.json above the files
  git(['add', 'README.md', 'package.json']);
  git(['commit', '-q', '-m', 'seed']);
  git(['push', '-q', '-u', 'origin', 'master']);
  git(['switch', '-q', '-c', 'feature/x']);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const piece = (check, extra = {}) => ({ id: 'tests', events: ['task.closing'], paths: ['**/*.js'], check, body: '', file: 'tests.md', ...extra });
const FAIL = 'node -e "process.exit(1)"';
const PASS = 'node -e "process.exit(0)"';
const stop = (pieces, { stopHookActive = false, ...extra } = {}) =>
  defaultHandlers['task.closing']({ event: 'task.closing', data: { stopHookActive }, payload: {}, cwd: work, stateDir: state, getPieces: () => pieces, ...extra });
const dod = () => JSON.parse(readFileSync(`${state}/dod.json`, 'utf8'));

describe('Definition-of-Done gate', () => {
  it('allows immediately when nothing changed, without loading pieces', async () => {
    const getPieces = vi.fn(() => [piece(FAIL)]);
    const r = await defaultHandlers['task.closing']({ event: 'task.closing', data: {}, payload: {}, cwd: work, stateDir: state, getPieces });
    expect(r).toEqual({ decision: 'allow' });
    expect(getPieces).not.toHaveBeenCalled();
  });

  it('skips directories that are not git repositories', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'bep-plain-')).replace(/\\/g, '/');
    try {
      const r = await defaultHandlers['task.closing']({ event: 'task.closing', data: {}, payload: {}, cwd: plain, stateDir: state, getPieces: () => [] });
      expect(r).toEqual({ decision: 'allow' });
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it('blocks on a failing check and reports its output', async () => {
    write('a.js', 'x\n');
    const r = await stop([piece('node -e "console.log(\'boom-output\');process.exit(1)"')]);
    expect(r.decision).toBe('block');
    expect(r.reason).toContain('Check failed (tests)');
    expect(r.reason).toContain('boom-output');
    expect(r.checks).toMatchObject([{ name: 'tests', exitCode: 1 }]);
    expect(dod().blocks).toBe(1);
  });

  it('does not re-run checks when the diff hash equals the last passing hash', async () => {
    const counter = `${base}/count.txt`;
    const check = `node -e "require('fs').appendFileSync('${counter}','x')"`;
    write('a.js', 'x\n');
    expect((await stop([piece(check)])).decision).toBe('allow');
    const second = await stop([piece(check)]);
    expect(second.decision).toBe('allow');
    expect(second.checks).toEqual([{ name: 'definition-of-done', skipped: 'unchanged since last passing run' }]);
    expect(readFileSync(counter, 'utf8')).toBe('x');
    write('a.js', 'changed\n');
    await stop([piece(check)]);
    expect(readFileSync(counter, 'utf8')).toBe('xx');
  });

  it('an unchanged turn costs only the cheap fingerprint: no branch diff, base-ref lookups or file hashing', async () => {
    write('a.js', 'x\n');
    git(['add', 'a.js']);
    git(['commit', '-q', '-m', 'on feature']);
    write('b.js', 'y\n');
    const seen = [];
    const spy = (args, cwd) => (seen.push(args.join(' ')), defaultGit(args, cwd));
    expect((await stop([piece(PASS)], { git: spy })).decision).toBe('allow');
    expect(seen.some((a) => a.startsWith('diff '))).toBe(true);
    seen.length = 0;
    const second = await stop([piece(FAIL)], { git: spy });
    expect(second.decision).toBe('allow');
    expect(second.checks).toEqual([{ name: 'definition-of-done', skipped: 'unchanged since last passing run' }]);
    expect(seen).toEqual(['rev-parse --show-toplevel', 'status --porcelain=v2 --branch -z --untracked-files=all --ignore-submodules=all']);
  });

  it('a content change with the same status line still re-runs the checks', async () => {
    write('a.js', 'x\n');
    expect((await stop([piece(PASS)])).decision).toBe('allow');
    write('a.js', 'a longer change\n');
    expect((await stop([piece(FAIL)])).decision).toBe('block');
  });

  it('clears the block counter on a pass', async () => {
    write('a.js', 'x\n');
    await stop([piece(FAIL)]);
    expect(dod().blocks).toBe(1);
    expect((await stop([piece(PASS)])).decision).toBe('allow');
    expect(dod()).toMatchObject({ blocks: 0, signature: null });
  });

  it('a different failure resets the counter', async () => {
    write('a.js', 'x\n');
    await stop([piece(FAIL)]);
    await stop([piece(FAIL)]);
    expect(dod().blocks).toBe(2);
    await stop([piece(FAIL, { id: 'other' })]);
    expect(dod().blocks).toBe(1);
  });

  it('blocks 3 identical times, then allows the 4th with the escalation as a systemMessage when stop_hook_active', async () => {
    write('a.js', 'x\n');
    expect((await stop([piece(FAIL)])).decision).toBe('block');
    expect((await stop([piece(FAIL)], { stopHookActive: true })).decision).toBe('block');
    expect((await stop([piece(FAIL)], { stopHookActive: true })).decision).toBe('block');
    expect(dod().blocks).toBe(3);
    const fourth = await stop([piece(FAIL)], { stopHookActive: true });
    expect(fourth.decision).toBe('allow');
    expect(fourth.escalation).toBe('Definition of Done still failing after 3 blocked attempts — stop and ask the human owner');
    expect(fourth.systemMessage).toBe(fourth.escalation);
    expect(fourth.reason).toBeUndefined();
    expect(dod().blocks).toBe(0);
  });

  it('does not escalate without stop_hook_active, and the owner is configurable', async () => {
    write('a.js', 'x\n');
    for (let i = 0; i < 4; i += 1) expect((await stop([piece(FAIL)])).decision).toBe('block');
    const r = await stop([piece(FAIL)], { stopHookActive: true, escalateTo: 'ping the team lead' });
    expect(r.escalation).toBe('Definition of Done still failing after 3 blocked attempts — stop and ping the team lead');
  });

  it('stops at the deadline: skipped checks escalate, allow, and are not cached as a pass', async () => {
    const counter = `${base}/count.txt`;
    const check = `node -e "require('fs').appendFileSync('${counter}','x')"`;
    write('a.js', 'x\n');
    const late = await stop([piece(check)], { deadline: Date.now() + 1000 });
    expect(late.decision).toBe('allow');
    expect(late.systemMessage).toContain('hook deadline was reached');
    expect(late.escalation).toContain('tests');
    expect(existsSync(counter)).toBe(false);
    const next = await stop([piece(check)]);
    expect(next.decision).toBe('allow');
    expect(readFileSync(counter, 'utf8')).toBe('x');
  });

  it('cuts a check short at the deadline instead of running it to its own timeout', async () => {
    write('a.js', 'x\n');
    const slow = 'node -e "setTimeout(() => {}, 60000)"';
    const started = Date.now();
    const r = await stop([piece(slow)], { deadline: Date.now() + 7000, checkTimeoutMs: 60000 });
    expect(Date.now() - started).toBeLessThan(30000);
    expect(r.decision).toBe('allow');
    expect(r.systemMessage).toContain('hook deadline was reached');
  });

  it('keeps the plan loop guard separate from the DoD counter', async () => {
    write('a.js', 'x\n');
    write('pending-plans.json', JSON.stringify({ pending: { 'missing/plan.yaml': 0 } }), state);
    const r = await stop([piece(FAIL)]);
    expect(r.decision).toBe('block');
    expect(r.reason).toContain('missing/plan.yaml is missing');
    expect(r.reason).toContain('Check failed (tests)');
    expect(JSON.parse(readFileSync(`${state}/pending-plans.json`, 'utf8')).pending[`${work}/missing/plan.yaml`]).toBe(1);
    expect(dod().blocks).toBe(1);
  });

  describe('branch rule', () => {
    it('blocks commits on master that are not on origin', async () => {
      git(['switch', '-q', 'master']);
      write('a.txt', 'x\n');
      git(['add', 'a.txt']);
      git(['commit', '-q', '-m', 'on master']);
      const r = await stop([]);
      expect(r.decision).toBe('block');
      expect(r.reason).toContain('commits on master in (top repo) not on origin — move them to a feature branch');
    });

    it('does not guard master when config protects other branches', async () => {
      git(['switch', '-q', 'master']);
      write('a.txt', 'x\n');
      git(['add', 'a.txt']);
      git(['commit', '-q', '-m', 'on master']);
      const r = await stop([], { protectedBranches: ['trunk'] });
      expect(r.decision).toBe('allow');
    });

    it('guards a configured protected branch', async () => {
      git(['switch', '-q', 'master']);
      write('a.txt', 'x\n');
      git(['add', 'a.txt']);
      git(['commit', '-q', '-m', 'on master']);
      const r = await stop([], { protectedBranches: ['master'] });
      expect(r.decision).toBe('block');
      expect(r.reason).toContain('commits on master');
    });

    it('allows the same commit on a feature branch', async () => {
      write('a.txt', 'x\n');
      git(['add', 'a.txt']);
      git(['commit', '-q', '-m', 'on feature']);
      expect((await stop([])).decision).toBe('allow');
    });

    it('does not block uncommitted changes on master', async () => {
      git(['switch', '-q', 'master']);
      write('a.txt', 'x\n');
      expect((await stop([])).decision).toBe('allow');
    });

    it('allows master once the commits are pushed', async () => {
      git(['switch', '-q', 'master']);
      write('a.txt', 'x\n');
      git(['add', 'a.txt']);
      git(['commit', '-q', '-m', 'on master']);
      git(['push', '-q']);
      expect((await stop([])).decision).toBe('allow');
    });
  });

  it('fails open with an escalation when git breaks mid-run', async () => {
    write('a.js', 'x\n');
    let calls = 0;
    const flaky = (args, cwd) => {
      calls += 1;
      if (calls > 1) throw new Error('git exploded');
      return defaultGit(args, cwd);
    };
    const r = await stop([piece(FAIL)], { git: flaky });
    expect(r.decision).toBe('allow');
    expect(r.escalation).toContain('Definition of Done skipped');
  });
});

describe('submodules', () => {
  beforeEach(() => {
    const subOrigin = `${base}/sub-origin`;
    mkdirSync(subOrigin);
    git(['init', '-q', '-b', 'master'], subOrigin);
    identify(subOrigin);
    write('package.json', '{}\n', subOrigin);
    git(['add', '.'], subOrigin);
    git(['commit', '-q', '-m', 'sub seed'], subOrigin);
    git(['submodule', 'add', '-q', subOrigin, 'libs/sub']);
    identify(`${work}/libs/sub`);
    git(['commit', '-q', '-m', 'add sub']);
    git(['push', '-q', '-u', 'origin', 'feature/x']);
  });

  it('checks the whole project from projectDir when the session cd-ed into a submodule', async () => {
    write('top.js', 'y\n');
    const r = await stop([piece(FAIL)], { cwd: `${work}/libs/sub`, projectDir: work });
    expect(r.decision).toBe('block');
    expect(r.checks).toMatchObject([{ name: 'tests', dir: '.' }]);
  });

  it('prefixes submodule files with the submodule path and ignores the pointer', () => {
    write('libs/sub/src/a.js', 'x\n');
    write('top.js', 'y\n');
    const repos = collectChanges(defaultGit, work);
    expect(repos.map((r) => [r.prefix, r.files])).toEqual([
      ['', ['top.js']],
      ['libs/sub', ['src/a.js']],
    ]);
  });

  it('reports both repos when one Stop touches the top repo and a submodule', async () => {
    write('libs/sub/src/a.js', 'x\n');
    write('top.js', 'y\n');
    const r = await stop([piece(PASS)]);
    expect(r.decision).toBe('allow');
    expect(r.repos).toEqual(['work', 'sub']);
  });

  it('runs checks in the submodule package for its changed files', async () => {
    write('libs/sub/src/a.js', 'x\n');
    const r = await stop([piece(FAIL, { paths: ['libs/sub/**/*.js'] })]);
    expect(r.decision).toBe('block');
    expect(r.checks).toMatchObject([{ name: 'tests', dir: 'libs/sub' }]);
    expect(existsSync(`${state}/dod.json`)).toBe(true);
  });

  it('blocks commits made on master inside a submodule', async () => {
    const sub = `${work}/libs/sub`;
    git(['switch', '-q', 'master'], sub);
    git(['branch', '-q', '-u', 'origin/master'], sub);
    write('x.txt', 'x\n', sub);
    git(['add', 'x.txt'], sub);
    git(['commit', '-q', '-m', 'on master'], sub);
    const r = await stop([]);
    expect(r.decision).toBe('block');
    expect(r.reason).toContain('commits on master in libs/sub not on origin');
  });
});

describe('parseStatusV2', () => {
  it('reads head, branch and paths, including spaces, renames and untracked files', () => {
    const out = [
      '# branch.oid 0123abcd',
      '# branch.head feature/x',
      '1 .M N... 100644 100644 100644 aaa bbb src/a file.js',
      '2 R. N... 100644 100644 100644 aaa bbb R100 new name.js',
      'old name.js',
      'u UU N... 100644 100644 100644 100644 aaa bbb ccc conflict.js',
      '? untracked dir/x.js',
      '',
    ].join('\0');
    expect(parseStatusV2(out)).toEqual({ head: '0123abcd', branch: 'feature/x', files: ['src/a file.js', 'new name.js', 'conflict.js', 'untracked dir/x.js'] });
  });

  it('handles a detached head and a repo with no commits', () => {
    expect(parseStatusV2('# branch.oid (initial)\0# branch.head (detached)\0')).toEqual({ head: '', branch: undefined, files: [] });
  });
});
