import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runChecks } from './index.js';

let root;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'gates-')));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const piece = (over = {}) => ({ id: 'p', events: ['task.closing'], paths: [], body: '', file: 'p.md', ...over });
const write = (rel, text = '{}') => {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, text);
};

describe('Why line in a failure reason', () => {
  it('appends "Why: <why>" to a failed check when the piece has one, and nothing when it has none', async () => {
    write('package.json');
    const failing = 'node -e "process.exit(1)"';
    const withWhy = await runChecks([piece({ id: 'a', check: failing, why: 'Broken code ships.' })], ['a.js'], { root });
    expect(withWhy.decision).toBe('block');
    expect(withWhy.reason).toContain('Check failed (a)');
    expect(withWhy.reason.endsWith('\nWhy: Broken code ships.')).toBe(true);
    const without = await runChecks([piece({ id: 'b', check: failing })], ['a.js'], { root });
    expect(without.reason).not.toContain('Why:');
  });
});

describe('runChecks', () => {
  it('allows with empty results when no checks apply', async () => {
    write('package.json');
    const r = await runChecks([piece()], ['a.js'], { root });
    expect(r).toMatchObject({ decision: 'allow', results: [] });
    const r2 = await runChecks([piece({ check: 'node -e "process.exit(1)"', paths: ['**/*.cs'] })], ['a.js'], { root });
    expect(r2.results).toEqual([]);
  });

  describe('plain npm script checks (skipped only when the package lacks the script)', () => {
    it('skips `npm run lint` and `npm test` there and reports them as noScript, not as failures', async () => {
      write('e2e/package.json', JSON.stringify({ scripts: { e2e: 'playwright test' } }));
      write('e2e/tests/a.spec.ts', '');
      const lint = piece({ id: 'lint', check: 'npm run lint', paths: ['**/*.ts'] });
      const unitTests = piece({ id: 'unit-tests', check: 'npm test', paths: ['**/*.ts'] });
      const r = await runChecks([lint, unitTests], ['e2e/tests/a.spec.ts'], { root });
      expect(r.decision).toBe('allow');
      expect(r.results).toEqual([]);
      expect(r.noScript.map((n) => n.pieceId)).toEqual(['lint', 'unit-tests']);
      expect(r.reason).toContain('Not run');
      expect(r.reason).toContain('npm run lint');
      expect(r.reason).toContain('npm test');
    });

    it('still runs the check, and still fails it, when the package does define the script', async () => {
      write('pkg/package.json', JSON.stringify({ scripts: { lint: 'node -e "process.exit(4)"' } }));
      write('pkg/a.ts', '');
      const r = await runChecks([piece({ id: 'lint', check: 'npm run lint', paths: ['**/*.ts'] })], ['pkg/a.ts'], { root });
      expect(r.decision).toBe('block');
      expect(r.noScript).toEqual([]);
      expect(r.results[0].exitCode).not.toBe(0);
    });

    it('does not treat an unreadable package.json as a missing script', async () => {
      write('pkg/package.json', '{ not json');
      write('pkg/a.ts', '');
      const r = await runChecks([piece({ id: 'lint', check: 'npm run lint', paths: ['**/*.ts'] })], ['pkg/a.ts'], { root });
      expect(r.noScript).toEqual([]);
      expect(r.results).toHaveLength(1);
    });

    it('only skips the plain npm forms: other commands always run', async () => {
      write('pkg/package.json', JSON.stringify({ scripts: {} }));
      write('pkg/a.ts', '');
      const r = await runChecks([piece({ check: 'node -e "process.exit(2)"', paths: ['**/*.ts'] })], ['pkg/a.ts'], { root });
      expect(r.decision).toBe('block');
      expect(r.noScript).toEqual([]);
    });

    it('only skips the plain npm forms: extra arguments always run', async () => {
      write('pkg/package.json', JSON.stringify({ scripts: {} }));
      write('pkg/a.ts', '');
      const r = await runChecks([piece({ id: 'lint', check: 'npm run lint --silent', paths: ['**/*.ts'] })], ['pkg/a.ts'], { root });
      expect(r.noScript).toEqual([]);
      expect(r.results).toHaveLength(1);
      expect(r.decision).toBe('block');
    }, 20_000); // starts npm, which can take over 5 s on a busy machine
  });

  describe('shipped typecheck piece (npm run typecheck)', () => {
    const tc = piece({ id: 'typecheck', check: 'npm run typecheck', paths: ['**/*.ts'] });
    const lint = piece({ id: 'lint', check: 'npm run lint', paths: ['**/*.ts'] });

    it('passes when the package typecheck script succeeds', async () => {
      write('pkg/package.json', JSON.stringify({ scripts: { typecheck: 'node -e "0"' } }));
      write('pkg/a.ts', '');
      const r = await runChecks([tc], ['pkg/a.ts'], { root });
      expect(r.decision).toBe('allow');
      expect(r.results).toMatchObject([{ pieceId: 'typecheck', exitCode: 0 }]);
    });

    it('blocks with the output when the typecheck script fails', async () => {
      write('pkg/package.json', JSON.stringify({ scripts: { typecheck: 'node -e "console.error(\'TS2322 bad\');process.exit(2)"' } }));
      write('pkg/a.ts', '');
      const r = await runChecks([tc], ['pkg/a.ts'], { root });
      expect(r.decision).toBe('block');
      expect(r.reason).toContain('npm run typecheck');
      expect(r.reason).toContain('TS2322 bad');
    });

    it('skips and logs a package with no typecheck script, while lint still runs there', async () => {
      write('pkg/package.json', JSON.stringify({ scripts: { lint: 'node -e "0"' } }));
      write('pkg/a.ts', '');
      const r = await runChecks([lint, tc], ['pkg/a.ts'], { root });
      expect(r.decision).toBe('allow');
      expect(r.results.map((x) => x.pieceId)).toEqual(['lint']);
      expect(r.noScript.map((n) => n.pieceId)).toEqual(['typecheck']);
      expect(r.reason).toContain('npm run typecheck');
    });
  });

  it('allows when the check passes', async () => {
    write('package.json');
    const r = await runChecks([piece({ check: 'node -e "console.log(\'ok\')"' })], ['a.js'], { root });
    expect(r.decision).toBe('allow');
    expect(r.results).toHaveLength(1);
    expect(r.results[0]).toMatchObject({ pieceId: 'p', exitCode: 0, timedOut: false, dir: root });
    expect(r.results[0].output).toContain('ok');
  });

  it('blocks when the check fails and names command, dir and output', async () => {
    write('package.json');
    const cmd = 'node -e "console.error(\'boom\');process.exit(3)"';
    const r = await runChecks([piece({ check: cmd })], ['a.js'], { root });
    expect(r.decision).toBe('block');
    expect(r.results[0].exitCode).toBe(3);
    expect(r.reason).toContain(cmd);
    expect(r.reason).toContain(root);
    expect(r.reason).toContain('boom');
  });

  it('reports checks it had no time to start as skipped, not failed', async () => {
    write('package.json');
    const r = await runChecks([piece({ check: 'node -e "process.exit(1)"' })], ['a.js'], { root, deadline: Date.now() + 1000 });
    expect(r.decision).toBe('allow');
    expect(r.results).toEqual([]);
    expect(r.skipped).toMatchObject([{ pieceId: 'p', command: 'node -e "process.exit(1)"' }]);
  });

  it('cuts a check short at the deadline and reports it as skipped', async () => {
    write('package.json');
    const started = Date.now();
    const r = await runChecks([piece({ check: 'node -e "setTimeout(()=>{},60000)"' })], ['a.js'], { root, timeoutMs: 60000, deadline: Date.now() + 6000 });
    expect(Date.now() - started).toBeLessThan(20000);
    expect(r.decision).toBe('allow');
    expect(r.skipped).toHaveLength(1);
  }, 30000);

  it('kills and blocks on timeout', async () => {
    write('package.json');
    const r = await runChecks([piece({ check: 'node -e "setTimeout(()=>{},60000)"' })], ['a.js'], { root, timeoutMs: 400 });
    expect(r.decision).toBe('block');
    expect(r.results[0].timedOut).toBe(true);
    expect(r.reason).toContain('timed out');
  });

  it('resolves the nearest package.json dir, accepting absolute files', async () => {
    write('package.json');
    write('apps/web/package.json');
    write('apps/web/src/deep/a.js', '');
    write('other/b.js', '');
    const r = await runChecks([piece({ check: 'node -e "0"', paths: ['**/*'] })], [join(root, 'apps/web/src/deep/a.js'), 'other/b.js'], { root });
    expect(r.results.map((x) => x.dir).sort()).toEqual([root, join(root, 'apps/web')].sort());
  });

  it('resolves a directory containing a csproj', async () => {
    write('svc/Svc.csproj', '<Project/>');
    write('svc/Code/x.cs', '');
    const r = await runChecks([piece({ check: 'node -e "0"', paths: ['**/*.cs'] })], ['svc/Code/x.cs'], { root });
    expect(r.results[0].dir).toBe(join(root, 'svc'));
  });

  it('runs a repo-wide piece (no paths) once at root, whatever packages the files are in', async () => {
    write('package.json');
    write('apps/web/package.json');
    write('apps/api/package.json');
    const r = await runChecks([piece({ check: 'node -e "0"' })], ['apps/web/a.js', 'apps/api/b.js', 'c.md'], { root });
    expect(r.results.map((x) => x.dir)).toEqual([root]);
  });

  it('stays within root when no project file exists', async () => {
    write('x/a.js', '');
    const r = await runChecks([piece({ check: 'node -e "0"' })], ['x/a.js'], { root });
    expect(r.results[0].dir).toBe(root);
  });

  it('skips a path-scoped check for a file outside any project', async () => {
    write('scripts/tool.js', '');
    const r = await runChecks([piece({ check: 'node -e "process.exit(1)"', paths: ['**/*.js'] })], ['scripts/tool.js'], { root });
    expect(r.results).toEqual([]);
    expect(r.decision).toBe('allow');
  });

  it('filters changed files by piece paths', async () => {
    write('a/package.json');
    write('b/package.json');
    const r = await runChecks([piece({ check: 'node -e "0"', paths: ['a/**'] })], ['a/x.js', 'b/y.js'], { root });
    expect(r.results.map((x) => x.dir)).toEqual([join(root, 'a')]);
  });

  it('de-dupes per (command, dir)', async () => {
    write('package.json');
    write('a.js', '');
    const p1 = piece({ id: 'one', check: 'node -e "0"' });
    const p2 = piece({ id: 'two', check: 'node -e "0"' });
    const p3 = piece({ id: 'three', check: 'node -e "1-1"' });
    const r = await runChecks([p1, p2, p3], ['a.js', 'b.js', 'c.js'], { root });
    expect(r.results.map((x) => x.pieceId)).toEqual(['one', 'three']);
  });

  it('trims the reason to the last 60 lines', async () => {
    write('package.json');
    const cmd = 'node -e "for(let i=1;i<=200;i++)console.log(\'line\'+i);process.exit(1)"';
    const r = await runChecks([piece({ check: cmd })], ['a.js'], { root });
    expect(r.reason).toContain('line200');
    expect(r.reason).toContain('line141');
    expect(r.reason).not.toContain('line140\n');
    expect(r.results[0].output).toContain('line1\n');
  });
});

describe('check environment and {core}', () => {
  it('passes opts.env to the check and expands {core} to the framework core directory', async () => {
    const p = piece({ check: 'node -e "process.exit(process.env.BEP_X === \'1\' ? 0 : 1)"' });
    expect((await runChecks([p], ['a.js'], { root, env: { BEP_X: '1' } })).decision).toBe('allow');
    expect((await runChecks([p], ['a.js'], { root })).decision).toBe('block');
    const q = piece({ check: 'node {core}/gates/pr-size.js' });
    // Outside a git repo with no PR there is no base branch, so the check passes.
    expect((await runChecks([q], ['a.js'], { root })).decision).toBe('allow');
  });
});
