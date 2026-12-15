import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultHandlers } from './handlers.js';
import { MAX_DOD_ATTEMPTS } from './dod.js';
import { recordEdit, recordSnapshot } from './session-files.js';

vi.setConfig({ testTimeout: 60000, hookTimeout: 60000 });

let base;
let work;
let state;
let counter;
const git = (args, cwd = work) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, stdio: 'pipe' });
const write = (file, text, cwd = work) => {
  mkdirSync(join(cwd, file, '..'), { recursive: true });
  writeFileSync(join(cwd, file), text);
};
/** Package directories the recording check ran in, in order. */
const ran = () => (existsSync(counter) ? readFileSync(counter, 'utf8').split('\n').filter(Boolean) : []);

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'bep-scoped-')).replace(/\\/g, '/');
  work = `${base}/work`;
  state = `${base}/state`;
  counter = `${base}/ran.txt`;
  write('rec.js', `require('fs').appendFileSync(${JSON.stringify(counter)}, require('path').basename(process.cwd()) + '\\n');\n`, base);
  write('fail.js', "process.exit(1);\n", base);
  mkdirSync(work);
  git(['init', '-q', '-b', 'feature/x'], work);
  git(['config', 'user.email', 't@example.com']);
  git(['config', 'user.name', 'T']);
  for (const p of ['pkgA', 'pkgB']) {
    write(`${p}/package.json`, '{}\n');
    write(`${p}/x.js`, 'seed\n');
  }
  git(['add', '.']);
  git(['commit', '-q', '-m', 'seed']);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const rec = () => `node ${JSON.stringify(`${base}/rec.js`)}`;
const piece = (check, extra = {}) => ({ id: 'tests', events: ['task.closing'], paths: ['**/*.js'], check, body: '', file: 'tests.md', ...extra });
const edited = (...files) => files.forEach((f) => recordEdit({ cwd: work, stateDir: state }, { session_id: 's1', cwd: work, tool_name: 'Edit', tool_input: { file_path: `${work}/${f}` } }));
const stop = (pieces, { session = 's1', stopHookActive = false, ...extra } = {}) =>
  defaultHandlers['task.closing']({ event: 'task.closing', data: { stopHookActive }, payload: session ? { session_id: session } : {}, cwd: work, stateDir: state, getPieces: () => pieces, ...extra });
const dod = () => JSON.parse(readFileSync(`${state}/dod.json`, 'utf8'));

describe('Stop gate scoped to the session', () => {
  it('checks only the package the session touched when two are dirty', async () => {
    write('pkgA/a.js', 'x\n');
    write('pkgB/b.js', 'y\n');
    edited('pkgA/a.js');
    const r = await stop([piece(rec())]);
    expect(r.decision).toBe('allow');
    expect(ran()).toEqual(['pkgA']);
  });

  it('does not block on a failing check in an unrelated dirty package', async () => {
    write('pkgA/a.js', 'x\n');
    write('pkgB/b.js', 'y\n');
    edited('pkgA/a.js');
    const failIfB = piece(`node ${JSON.stringify(`${base}/rec.js`)} && node -e "process.exit(require('path').basename(process.cwd())==='pkgB'?1:0)"`);
    expect((await stop([failIfB])).decision).toBe('allow');
  });

  it('a second Stop with no edits runs zero checks', async () => {
    write('pkgA/a.js', 'x\n');
    write('pkgB/b.js', 'y\n');
    edited('pkgA/a.js');
    await stop([piece(rec())]);
    const second = await stop([piece(rec())]);
    expect(second.decision).toBe('allow');
    expect(ran()).toEqual(['pkgA']);
  });

  it('a lint piece and a typecheck piece each run once, then both stay cached when nothing changed', async () => {
    write('pkgA/a.js', 'x\n');
    edited('pkgA/a.js');
    const two = [piece(rec(), { id: 'lint' }), piece(rec(), { id: 'typecheck', check: `${rec()} typecheck` })];
    expect((await stop(two)).decision).toBe('allow');
    expect(ran()).toEqual(['pkgA', 'pkgA']);
    expect((await stop(two)).decision).toBe('allow');
    expect(ran()).toEqual(['pkgA', 'pkgA']);
  });

  it('editing one file re-runs only its package; another file in a cached package stays cached', async () => {
    write('pkgA/a.js', 'x\n');
    write('pkgB/b.js', 'y\n');
    edited('pkgA/a.js', 'pkgB/b.js');
    await stop([piece(rec())]);
    expect(ran().sort()).toEqual(['pkgA', 'pkgB']);
    write('pkgB/b.js', 'changed\n');
    await stop([piece(rec())]);
    expect(ran().sort()).toEqual(['pkgA', 'pkgB', 'pkgB']);
  });

  it('keeps a per-package pass in .bep/dod.json keyed by package and check id', async () => {
    write('pkgA/a.js', 'x\n');
    edited('pkgA/a.js');
    await stop([piece(rec())]);
    const keys = Object.keys(dod().packages);
    expect(keys).toEqual(['pkgA\0tests']);
    expect(dod().packages[keys[0]]).toMatch(/^[0-9a-f]{64}$/);
  });

  it('a failing package is re-run, a passing sibling is not', async () => {
    write('pkgA/a.js', 'x\n');
    write('pkgB/b.js', 'y\n');
    edited('pkgA/a.js', 'pkgB/b.js');
    const failB = piece(`${rec()} && node -e "process.exit(require('path').basename(process.cwd())==='pkgB'?1:0)"`);
    expect((await stop([failB])).decision).toBe('block');
    expect((await stop([failB])).decision).toBe('block');
    expect(ran().sort()).toEqual(['pkgA', 'pkgB', 'pkgB']);
  });

  it('the loop guard still gives up after MAX_DOD_ATTEMPTS identical blocks', async () => {
    write('pkgA/a.js', 'x\n');
    edited('pkgA/a.js');
    const failing = piece(`node ${JSON.stringify(`${base}/fail.js`)}`);
    for (let i = 0; i < MAX_DOD_ATTEMPTS; i += 1) expect((await stop([failing], { stopHookActive: i > 0 })).decision).toBe('block');
    const last = await stop([failing], { stopHookActive: true });
    expect(last.decision).toBe('allow');
    expect(last.escalation).toContain('still failing');
  });

  it('falls back to every changed file when the session has no edits and no baseline', async () => {
    write('pkgA/a.js', 'x\n');
    write('pkgB/b.js', 'y\n');
    await stop([piece(rec())]); // session s1 has no recorded edits
    expect(ran().sort()).toEqual(['pkgA', 'pkgB']);
    rmSync(counter);
    await stop([piece(rec())], { session: undefined }); // no session id at all
    expect(ran()).toEqual([]); // unchanged since the last pass
  });

  it('a baseline with no edits does not gate other sessions\' dirty files', async () => {
    recordSnapshot({ cwd: work, stateDir: state }, [], Date.now(), 's1'); // session start: clean tree
    write('pkgA/a.js', 'x\n');
    write('pkgB/b.js', 'y\n'); // dirty from elsewhere
    const r = await stop([piece(rec())]);
    expect(r.decision).toBe('allow');
    expect(ran()).toEqual([]);
  });

  it('allows when the session edited nothing that is still changed', async () => {
    write('pkgB/b.js', 'y\n');
    edited('pkgA/gone.js');
    expect((await stop([piece(rec())])).decision).toBe('allow');
    expect(ran()).toEqual([]);
  });

  it('applies the branch rule only to repos the session worked in', async () => {
    // A submodule on master with an unpushed commit and a dirty file that this session never touched.
    const sub = `${base}/sub`;
    mkdirSync(sub);
    git(['init', '-q', '-b', 'master'], sub);
    git(['config', 'user.email', 't@example.com'], sub);
    git(['config', 'user.name', 'T'], sub);
    write('package.json', '{}\n', sub);
    git(['add', '.'], sub);
    git(['commit', '-q', '-m', 'seed'], sub);
    git(['init', '-q', '--bare', `${base}/sub-origin.git`], base);
    git(['remote', 'add', 'origin', `${base}/sub-origin.git`], sub);
    git(['push', '-q', '-u', 'origin', 'master'], sub);
    git(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'libs/sub']);
    git(['commit', '-q', '-m', 'add sub']);
    const inSub = `${work}/libs/sub`;
    git(['config', 'user.email', 't@example.com'], inSub);
    git(['config', 'user.name', 'T'], inSub);
    git(['branch', '-q', '-u', 'origin/master'], inSub);
    write('unpushed.txt', 'x\n', inSub);
    git(['add', '.'], inSub);
    git(['commit', '-q', '-m', 'on master'], inSub);
    write('libs/sub/dirty.js', 'x\n');
    write('pkgA/a.js', 'y\n');
    edited('pkgA/a.js');
    expect((await stop([])).decision).toBe('allow');
    edited('libs/sub/dirty.js');
    const r = await stop([]);
    expect(r.decision).toBe('block');
    expect(r.reason).toContain('commits on master in libs/sub not on origin');
  });
});

describe('Stop through runHook', () => {
  it('skips an unrelated dirty package, scans once, and runs zero checks on a repeat Stop', async () => {
    const { runHook } = await import('./run.js');
    const { defaultGit } = await import('./dod.js');
    const pack = `${base}/pack`;
    write('tests.md', `---\nid: tests\nevents: [task.closing]\npaths: ['**/*.js']\ncheck: ${JSON.stringify(`node "${base}/rec.js"`)}\nwhy: Fixture.\n---\nrun tests\n`, pack);
    const seen = [];
    const spy = (args, cwd) => (seen.push(args[0]), defaultGit(args, cwd));
    const config = { projectDir: work, log: `${state}/log.jsonl`, packs: [pack], git: spy };
    const hook = (type, extra = {}) => runHook(type, { session_id: 's9', cwd: work, hook_event_name: type, ...extra }, config);
    write('pkgB/b.js', 'unrelated dirty\n'); // dirty before the session starts
    await hook('PostToolUse', { tool_name: 'Read', tool_input: {} }); // first event: baseline snapshot
    write('pkgA/a.js', 'mine\n');
    await hook('PostToolUse', { tool_name: 'Write', tool_input: { file_path: `${work}/pkgA/a.js` } });
    seen.length = 0;
    const first = await hook('Stop');
    expect(first.output).toBeNull(); // allowed
    expect(ran()).toEqual(['pkgA']);
    expect(seen.filter((a) => a === 'status')).toHaveLength(1); // one scan shared by attribution and the gate
    await hook('Stop');
    expect(ran()).toEqual(['pkgA']); // nothing new: zero checks
  });
});
