import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultHandlers } from './handlers.js';
import { loadPieces } from '../loader/index.js';
import { runHook } from './run.js';

const URL = 'https://github.com/acme/widgets/pull/42';
const FILES = ['src/a.js', 'src/b.js'];
const DIFF = 'diff --git a/src/a.js b/src/a.js\n+const x = 1;\n';
const PASS = { ok: true, pass: true, findings: [{ severity: 'note', item: 'naming', message: 'ok' }], tokens: 900, costUsd: 0.02 };
const FAIL = { ok: true, pass: false, findings: [
  { severity: 'note', item: 'scope', message: 'a note' },
  { severity: 'must-fix', item: 'secrets', message: 'key in a.js' },
  { severity: 'should-fix', item: 'naming', message: 'rename x' },
] };
const FAIL_TWO = { ok: true, pass: false, findings: [
  { severity: 'must-fix', item: 'secrets', itemId: 2, message: 'key in a.js' },
  { severity: 'must-fix', item: 'tests', itemId: 1, message: 'no test' },
] };
const FAILING_CHECK = `node -e "process.exit(1)"`;

let root;
let state;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'bep-pr-')).replace(/\\/g, '/');
  state = join(root, '.bep');
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'package.json'), '{}\n'); // path-scoped checks need a project dir
  for (const f of FILES) writeFileSync(join(root, f), 'x\n');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** gh mock. Records calls and the comment bodies; options make parts fail. */
function mockGh({ files = FILES, diff = DIFF, failComment = false, failDiff = false, repoView = undefined, body = undefined } = {}) {
  const calls = [];
  const comments = [];
  const exec = (file, args, opts) => {
    calls.push({ file, args, cwd: opts.cwd, timeout: opts.timeout });
    if (args[0] === 'repo' && args[1] === 'view') {
      if (repoView === undefined) throw new Error('gh repo view unavailable');
      return typeof repoView === 'string' ? repoView : JSON.stringify(repoView);
    }
    if (args[0] === 'pr' && args[1] === 'view') {
      if (body === undefined) throw new Error('gh pr view unavailable');
      return JSON.stringify({ body });
    }
    if (args[1] === 'diff' && args.includes('--name-only')) return files.join('\n') + '\n';
    if (args[1] === 'diff') {
      if (failDiff) throw new Error('diff failed');
      return diff;
    }
    if (args[1] === 'comment') {
      if (failComment) throw new Error('HTTP 502');
      comments.push({ pr: args[2], body: readFileSync(args[args.indexOf('--body-file') + 1], 'utf8') });
      return '';
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  return { exec, calls, comments };
}

const reviewer = (result) => {
  const seen = { calls: 0, input: undefined, opts: undefined };
  const fn = async (input, opts) => {
    seen.calls += 1;
    seen.input = input;
    seen.opts = opts;
    return typeof result === 'function' ? result() : result;
  };
  return { fn, seen };
};

const piece = (id, extra = {}) => ({ id, events: ['pr.changed'], paths: [], check: undefined, why: `Why ${id}.`, body: `Rule ${id}.`, file: `${id}.md`, ...extra });
const git = () => root;

const prChanged = (gh, rv, { pieces = [], data = {}, ...extra } = {}) =>
  defaultHandlers['pr.changed']({
    event: 'pr.changed', data: { repoDir: root, pr: 42, url: URL, ...data }, payload: {}, cwd: root, stateDir: state,
    getPieces: () => pieces, exec: gh.exec, review: rv.fn, git, ...extra,
  });

describe('pr.changed handler', () => {
  it('failing task.closing checks and a passing reviewer: one comment with both sections, block', async () => {
    const gh = mockGh();
    const rv = reviewer(PASS);
    const dodPiece = piece('unit-tests', { events: ['task.closing'], paths: ['**/*.js'], check: FAILING_CHECK });
    const r = await prChanged(gh, rv, { pieces: [dodPiece] });
    expect(r.decision).toBe('block');
    expect(r.reason).toContain('Check failed (unit-tests)');
    expect(rv.seen.calls).toBe(1);
    expect(gh.comments).toHaveLength(1);
    const body = gh.comments[0].body;
    expect(body).toContain('Check failed (unit-tests)');
    expect(body).toContain('Code review of PR #42: PASS');
    expect(body.indexOf('Check failed')).toBeLessThan(body.indexOf('Code review of PR'));
  });

  it('failing pr.changed piece check and a passing reviewer: both in comment and block reason', async () => {
    const gh = mockGh();
    const rv = reviewer(PASS);
    const r = await prChanged(gh, rv, { pieces: [piece('repo-protection', { check: FAILING_CHECK })] });
    expect(r.decision).toBe('block');
    expect(r.reason).toContain('Check failed (repo-protection)');
    expect(r.reason).toContain('Code review of PR #42: PASS');
    expect(rv.seen.calls).toBe(1);
    expect(gh.comments).toHaveLength(1);
    expect(gh.comments[0].body).toContain('Check failed (repo-protection)');
    expect(gh.comments[0].body).toContain('Code review of PR #42: PASS');
  });

  it('failing check and reviewer must-fix: block reason lists both', async () => {
    const gh = mockGh();
    const r = await prChanged(gh, reviewer(FAIL), { pieces: [piece('repo-protection', { check: FAILING_CHECK })] });
    expect(r.decision).toBe('block');
    expect(r.reason).toContain('Check failed (repo-protection)');
    expect(r.reason).toContain('key in a.js');
    expect(gh.comments).toHaveLength(1);
  });

  it('passing checks and reviewer must-fix: block', async () => {
    const r = await prChanged(mockGh(), reviewer(FAIL), { pieces: [piece('repo-protection', { check: `node -e "process.exit(0)"` })] });
    expect(r.decision).toBe('block');
    expect(r.reason).toContain('key in a.js');
    expect(r.checks).toContainEqual(expect.objectContaining({ name: 'pr-review', mustFixFindings: [{ item: 'secrets', message: 'key in a.js' }] }));
    expect(r.reason).not.toContain('Check failed');
  });

  it('a cached passing review is reused when only the check results change', async () => {
    const rv = reviewer(PASS);
    const gh = mockGh();
    expect((await prChanged(gh, rv)).decision).toBe('allow');
    const r = await prChanged(gh, rv, { pieces: [piece('repo-protection', { check: FAILING_CHECK })] });
    expect(r.decision).toBe('block');
    expect(r.reason).toContain('Check failed (repo-protection)');
    expect(rv.seen.calls).toBe(1);
    expect(gh.comments).toHaveLength(2);
    expect(gh.comments[1].body).toContain('Check failed (repo-protection)');
  });

  it('still blocks on a failing check when the reviewer is unavailable', async () => {
    const r = await prChanged(mockGh(), reviewer({ ok: false, reason: 'down' }), { pieces: [piece('repo-protection', { check: FAILING_CHECK })] });
    expect(r.decision).toBe('block');
    expect(r.reason).toContain('Check failed (repo-protection)');
    expect(r.reason).toContain('reviewer unavailable: down');
  });

  it('posts the comment with a timeout longer than the 10 s default', async () => {
    const gh = mockGh();
    await prChanged(gh, reviewer(PASS));
    const post = gh.calls.find((c) => c.args[1] === 'comment');
    expect(post.timeout).toBeGreaterThan(10_000);
  });

  it('reviews the diff with the checklist and text-only pieces, posts one comment and allows on pass', async () => {
    const gh = mockGh();
    const rv = reviewer(PASS);
    const r = await prChanged(gh, rv, { pieces: [piece('public-private-boundary'), piece('unrelated-docs', { paths: ['docs/**'] })] });
    expect(r.decision).toBe('allow');
    expect(rv.seen.calls).toBe(1);
    expect(rv.seen.input.kind).toBe('pull-request');
    expect(rv.seen.input.artifacts[0].text).toBe(DIFF);
    expect(rv.seen.input.checklist).toContain('# Code review checklist');
    expect(rv.seen.input.checklist).toContain('## Practice: public-private-boundary');
    expect(rv.seen.input.checklist).not.toContain('unrelated-docs');
    expect(gh.comments).toHaveLength(1);
    expect(gh.comments[0].pr).toBe(URL);
    expect(gh.comments[0].body).toContain('Code review of PR #42: PASS');
    expect(r.tokens).toBe(900);
  });

  it('puts text loaded from a piece source into the reviewer checklist', async () => {
    mkdirSync(join(root, 'docs'), { recursive: true });
    mkdirSync(join(root, 'pack'), { recursive: true });
    writeFileSync(join(root, 'docs', 'rules.md'), '# Rules\n\n## Naming\n\nUse kebab-case file names.\n\n## Other\n\nUnrelated.\n');
    writeFileSync(join(root, 'pack', 'naming.md'), '---\nid: naming\nevents: [pr.changed]\nsource: docs/rules.md#Naming\n---\n');
    const pieces = loadPieces([join(root, 'pack')], { projectDir: root });
    const rv = reviewer(PASS);
    await prChanged(mockGh(), rv, { pieces });
    expect(rv.seen.input.checklist).toContain('## Practice: naming');
    expect(rv.seen.input.checklist).toContain('Use kebab-case file names.');
    expect(rv.seen.input.checklist).not.toContain('Unrelated.');
  });

  it('passes the PR description to the reviewer as its own artifact, before the diff', async () => {
    const rv = reviewer(PASS);
    await prChanged(mockGh({ body: '## How to review\nStart at a.js' }), rv);
    const names = rv.seen.input.artifacts.map((a) => a.name);
    expect(names).toEqual(['PR #42 description', 'PR #42 diff']);
    expect(rv.seen.input.artifacts[0].text).toContain('How to review');
    expect(rv.seen.input.checklist).toContain('pr-description');
  });

  it('marks an empty description, and reviews the diff alone when the description cannot be read', async () => {
    const empty = reviewer(PASS);
    await prChanged(mockGh({ body: '  ' }), empty);
    expect(empty.seen.input.artifacts[0].text).toBe('(empty)');
    const none = reviewer(PASS);
    const r = await prChanged(mockGh({ diff: `${DIFF}+// nobody\n` }), none);
    expect(r.decision).toBe('allow');
    expect(none.seen.input.artifacts.map((a) => a.name)).toEqual(['PR #42 diff']);
  });

  it('re-reviews when the PR description is edited', async () => {
    const rv = reviewer(PASS);
    await prChanged(mockGh({ body: 'first' }), rv);
    await prChanged(mockGh({ body: 'first' }), rv);
    expect(rv.seen.calls).toBe(1);
    await prChanged(mockGh({ body: 'second' }), rv);
    expect(rv.seen.calls).toBe(2);
  });

  it('reuses the cached review when the description cannot be read for an unchanged diff', async () => {
    const rv = reviewer(PASS);
    await prChanged(mockGh({ body: 'first' }), rv);
    const r = await prChanged(mockGh(), rv); // gh pr view fails
    expect(r.decision).toBe('allow');
    expect(rv.seen.calls).toBe(1);
    // the stored hash is untouched, so the next successful read of the same description still hits the cache
    await prChanged(mockGh({ body: 'first' }), rv);
    expect(rv.seen.calls).toBe(1);
    // and a changed diff is still reviewed when the description cannot be read
    await prChanged(mockGh({ diff: `${DIFF}+// more\n` }), rv);
    expect(rv.seen.calls).toBe(2);
  });

  it('passes the repo name and visibility from gh repo view to the reviewer', async () => {
    const gh = mockGh({ repoView: { nameWithOwner: 'acme/widgets', visibility: 'PRIVATE' } });
    const rv = reviewer(PASS);
    await prChanged(gh, rv);
    expect(rv.seen.input.repo).toEqual({ name: 'acme/widgets', visibility: 'PRIVATE' });
    const call = gh.calls.find((c) => c.args[0] === 'repo');
    expect(call.args).toEqual(['repo', 'view', 'acme/widgets', '--json', 'nameWithOwner,visibility']);
    expect(call.timeout).toBeGreaterThan(0);
  });

  it('uses visibility unknown when gh repo view fails or returns junk, and still reviews', async () => {
    let n = 0;
    for (const repoView of [undefined, 'not json', { nameWithOwner: 'acme/widgets' }, { nameWithOwner: 'a/b', visibility: 'weird' }]) {
      const rv = reviewer(PASS);
      n += 1;
      const r = await prChanged(mockGh({ repoView, diff: `${DIFF}+// ${n}\n` }), rv); // a new diff each time defeats the review cache
      expect(r.decision).toBe('allow');
      expect(rv.seen.input.repo.visibility).toBe('unknown');
    }
  });

  it('blocks on must-fix, posts one comment grouped by severity', async () => {
    const gh = mockGh();
    const r = await prChanged(gh, reviewer(FAIL));
    expect(r.decision).toBe('block');
    expect(r.reason).toContain('key in a.js');
    expect(gh.comments).toHaveLength(1);
    const body = gh.comments[0].body;
    expect(body).toContain('FAIL');
    expect(body.indexOf('must-fix:')).toBeLessThan(body.indexOf('should-fix:'));
    expect(body.indexOf('should-fix:')).toBeLessThan(body.indexOf('note:'));
  });

  it('skips the reviewer when the diff is unchanged since a passing review', async () => {
    const gh = mockGh();
    const rv = reviewer(PASS);
    await prChanged(gh, rv);
    const again = await prChanged(gh, rv);
    expect(again.decision).toBe('allow');
    expect(rv.seen.calls).toBe(1);
    expect(gh.comments).toHaveLength(1);
  });

  it('re-blocks with the stored findings, no reviewer call and no new comment, when unchanged since a failing review', async () => {
    const gh = mockGh();
    const rv = reviewer(FAIL_TWO);
    await prChanged(gh, rv);
    const again = await prChanged(gh, rv);
    expect(again.decision).toBe('block');
    expect(again.reason).toContain('key in a.js');
    expect(again.reason).toContain('unchanged since the last review');
    expect(rv.seen.calls).toBe(1);
    expect(gh.comments).toHaveLength(1);
  });

  it('confirms a single-item failure with one more run: a passing re-run allows and says so in the comment', async () => {
    const gh = mockGh();
    const rv = reviewer(() => (rv.seen.calls === 1 ? FAIL : PASS));
    const r = await prChanged(gh, rv);
    expect(r.decision).toBe('allow');
    expect(rv.seen.calls).toBe(2);
    expect(r.checks).toContainEqual(expect.objectContaining({ name: 'pr-review', ok: true, confirmation: expect.objectContaining({ ran: true, verdict: 'pass' }) }));
    expect(gh.comments[0].body).toContain('confirmation run did not');
  });

  it('blocks when the confirmation run also fails', async () => {
    const rv = reviewer(FAIL);
    expect((await prChanged(mockGh(), rv)).decision).toBe('block');
    expect(rv.seen.calls).toBe(2);
  });

  it('does not re-run a failure on two distinct items', async () => {
    const two = reviewer(FAIL_TWO);
    expect((await prChanged(mockGh(), two)).decision).toBe('block');
    expect(two.seen.calls).toBe(1);
  });

  it('reviews again when the diff changes', async () => {
    const rv = reviewer(PASS);
    await prChanged(mockGh(), rv);
    await prChanged(mockGh({ diff: DIFF + '+more\n' }), rv);
    expect(rv.seen.calls).toBe(2);
  });

  it('treats a comment failure as an escalation, not a block', async () => {
    const gh = mockGh({ failComment: true });
    const r = await prChanged(gh, reviewer(PASS));
    expect(r.decision).toBe('allow');
    expect(r.escalation).toContain('could not post the PR #42 review comment');
  });

  it('blocks when the reviewer is unavailable, then retries it next time', async () => {
    const gh = mockGh();
    const down = reviewer({ ok: false, reason: 'timed out after 100s' });
    const r = await prChanged(gh, down);
    expect(r.decision).toBe('block');
    expect(r.reason).toContain('reviewer unavailable: timed out after 100s');
    expect(gh.comments).toHaveLength(0);
    const up = reviewer(PASS);
    expect((await prChanged(gh, up)).decision).toBe('allow');
    expect(up.seen.calls).toBe(1);
  });

  it('loop guard: blocks 3 identical times per PR and diff, allows the 4th with a systemMessage', async () => {
    const rv = reviewer({ ok: false, reason: 'down' });
    for (let i = 0; i < 3; i += 1) expect((await prChanged(mockGh(), rv)).decision).toBe('block');
    const r = await prChanged(mockGh(), rv);
    expect(r.decision).toBe('allow');
    expect(r.escalation).toContain('still blocked after 3 identical attempts');
    expect(r.systemMessage).toContain('stop and ask the human owner');
  });

  it('loop guard: a new diff starts the count again', async () => {
    const rv = reviewer({ ok: false, reason: 'down' });
    for (let i = 0; i < 3; i += 1) await prChanged(mockGh(), rv);
    expect((await prChanged(mockGh({ diff: DIFF + '+more\n' }), rv)).decision).toBe('block');
  });

  it('loop guard also covers failing pull request checks', async () => {
    const pieces = [piece('repo-protection', { check: FAILING_CHECK })];
    for (let i = 0; i < 3; i += 1) expect((await prChanged(mockGh(), reviewer(PASS), { pieces })).decision).toBe('block');
    const r = await prChanged(mockGh(), reviewer(PASS), { pieces });
    expect(r.decision).toBe('allow');
    expect(r.systemMessage).toContain('PR #42 still blocked');
  });

  it('defers the review, without blocking or caching, when the hook deadline is near', async () => {
    const rv = reviewer(PASS);
    const r = await prChanged(mockGh(), rv, { deadline: Date.now() + 1000 });
    expect(r.decision).toBe('allow');
    expect(r.systemMessage).toContain('review deferred');
    expect(rv.seen.calls).toBe(0);
    expect((await prChanged(mockGh(), rv)).decision).toBe('allow');
    expect(rv.seen.calls).toBe(1);
  });

  it('caps the reviewer timeout at the time left', async () => {
    const rv = reviewer(PASS);
    await prChanged(mockGh(), rv, { deadline: Date.now() + 60000 });
    expect(rv.seen.opts.timeoutMs).toBeLessThanOrEqual(55000);
  });

  it('truncates a large diff to the limit and says so', async () => {
    const gh = mockGh({ diff: 'x'.repeat(500) });
    const rv = reviewer(PASS);
    await prChanged(gh, rv, { prDiffLimit: 100 });
    expect(rv.seen.input.artifacts[0].text).toHaveLength(100);
    expect(rv.seen.input.artifacts[0].name).toContain('truncated');
    expect(gh.comments[0].body).toContain('Diff truncated');
  });

  it('allows with an escalation when gh cannot list the PR files', async () => {
    const gh = { ...mockGh(), exec: () => { throw new Error('gh: auth'); } };
    const r = await prChanged(gh, reviewer(PASS));
    expect(r.decision).toBe('allow');
    expect(r.escalation).toContain('cannot list changed files');
    expect(r.systemMessage).toContain('SKIPPED');
    expect(r.additionalContext).toContain('push again');
  });

  it('retries a transient gh failure, then reviews normally', async () => {
    const base = mockGh();
    let fails = 1;
    const sleeps = [];
    const exec = (file, args, opts) => {
      if (args.includes('--name-only') && fails-- > 0) throw new Error('dial tcp 1.2.3.4:443: did not properly respond');
      return base.exec(file, args, opts);
    };
    const rv = reviewer(PASS);
    const r = await prChanged({ ...base, exec }, rv, { sleep: (ms) => sleeps.push(ms) });
    expect(r.decision).toBe('allow');
    expect(sleeps).toEqual([1000]);
    expect(rv.seen.calls).toBe(1);
    expect(r.systemMessage).toBeUndefined();
  });

  it('retry exhausted on the diff allows but tells the human and the agent the review was skipped', async () => {
    const base = mockGh();
    let diffCalls = 0;
    const exec = (file, args, opts) => {
      if (args[1] === 'diff' && !args.includes('--name-only')) {
        diffCalls += 1;
        throw new Error('spawnSync gh ETIMEDOUT');
      }
      return base.exec(file, args, opts);
    };
    const rv = reviewer(PASS);
    const r = await prChanged({ ...base, exec }, rv, { sleep: () => {} });
    expect(diffCalls).toBe(3);
    expect(r.decision).toBe('allow');
    expect(rv.seen.calls).toBe(0);
    expect(r.systemMessage).toContain('PR #42 review SKIPPED');
    expect(r.additionalContext).toContain('did not run');
    expect(r.escalation).toContain('cannot read the diff');
  });

  it('reports a pull request lookup failure from the adapter (unavailable) without blocking', async () => {
    const gh = mockGh();
    const r = await prChanged(gh, reviewer(PASS), { data: { pr: undefined, url: undefined, unavailable: 'ETIMEDOUT' } });
    expect(r.decision).toBe('allow');
    expect(r.systemMessage).toContain('SKIPPED');
    expect(r.systemMessage).toContain('ETIMEDOUT');
    expect(r.additionalContext).toContain('push again');
    expect(gh.calls).toHaveLength(0);
  });

  it('caches the Definition-of-Done checks across runs (dod-pr.json)', async () => {
    const rv = reviewer(PASS);
    const dodPiece = piece('unit-tests', { events: ['task.closing'], paths: ['**/*.js'], check: `node -e "process.exit(0)"` });
    const first = await prChanged(mockGh(), rv, { pieces: [dodPiece] });
    expect(first.checks.some((c) => c.name === 'unit-tests')).toBe(true);
    const second = await prChanged(mockGh({ diff: DIFF + '+more\n' }), rv, { pieces: [dodPiece] });
    expect(second.checks.some((c) => c.skipped === 'unchanged since last passing run')).toBe(true);
  });
});

describe('pr.changed through runHook', () => {
  it('maps a PostToolUse gh pr create to pr.changed, reviews it, and returns a block decision the model sees', async () => {
    const gh = mockGh();
    const out = await runHook('PostToolUse', {
      cwd: root, tool_name: 'Bash', tool_input: { command: 'gh pr create --fill' }, tool_response: { stdout: URL },
    }, { exec: gh.exec, review: reviewer(FAIL).fn, log: join(state, 'events.jsonl') });
    expect(out.output).toMatchObject({ decision: 'block' });
    expect(out.output.reason).toContain('key in a.js');
    expect(out.exitCode).toBe(0);
  });

  it('gives up on the 4th identical push with the core adapter\'s real event shape, showing a systemMessage', async () => {
    const push = { cwd: root, tool_name: 'Bash', tool_input: { command: 'git push' }, tool_response: { stdout: '' } };
    const gh = mockGh();
    const exec = (file, args, opts) => (args[1] === 'view'
      ? JSON.stringify({ number: 42, url: URL, state: 'OPEN' })
      : gh.exec(file, args, opts));
    const config = { exec, review: reviewer(FAIL).fn, log: join(state, 'events.jsonl') };
    for (let i = 0; i < 3; i += 1) expect((await runHook('PostToolUse', push, config)).output).toMatchObject({ decision: 'block' });
    const out = await runHook('PostToolUse', push, config);
    expect(out.output.decision).toBeUndefined();
    expect(out.output.systemMessage).toContain('PR #42 still blocked after 3 identical attempts');
  });

  it('returns no output for an ordinary Bash command', async () => {
    const out = await runHook('PostToolUse', { cwd: root, tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: { stdout: '' } }, { exec: () => { throw new Error('no'); } });
    expect(out.output).toBeNull();
  });
});

describe('pr.changed repo', () => {
  it('reports the origin repo name from gh, not the folder the PR was checked out in', async () => {
    const gh = mockGh({ repoView: { nameWithOwner: 'acme/widgets', visibility: 'PRIVATE' } });
    const r = await prChanged(gh, reviewer(PASS));
    expect(r.repos).toEqual(['widgets']);
  });

  it('falls back to the repo in the URL, then to the one containing repoDir, when gh cannot say', async () => {
    mkdirSync(join(root, '.git'));
    expect((await prChanged(mockGh(), reviewer(PASS))).repos).toEqual(['widgets']);
    expect((await prChanged(mockGh(), reviewer(PASS), { data: { url: undefined } })).repos).toEqual([root.split('/').pop()]);
  });

  /** git in a checkout whose remote is `slug`. */
  const remote = (slug) => (args) => (args[0] === 'remote' ? `origin\thttps://github.com/${slug}.git (fetch)\norigin\thttps://github.com/${slug}.git (push)\n` : root);
  const failing = [piece('unit-tests', { events: ['task.closing'], paths: ['**/*.js'], check: FAILING_CHECK }), piece('pr-size', { check: FAILING_CHECK })];

  it('asks gh about the PR by its URL, so the folder it ran in does not matter', async () => {
    const gh = mockGh({ body: 'x' });
    await prChanged(gh, reviewer(PASS));
    const targets = gh.calls.filter((c) => c.args[0] === 'pr').map((c) => c.args[2]);
    expect(targets).toEqual([URL, URL, URL, URL]); // files, diff, description, comment
    const byNumber = mockGh();
    await prChanged(byNumber, reviewer(PASS), { data: { url: undefined } });
    expect(byNumber.comments[0].pr).toBe('42');
  });

  it("reviews a PR of another repo without running checks on this folder's files, and says so", async () => {
    const gh = mockGh();
    const rv = reviewer(PASS);
    const r = await prChanged(gh, rv, { pieces: failing, git: remote('acme/home') });
    expect(r.decision).toBe('allow');
    expect(rv.seen.calls).toBe(1);
    expect(r.checks.map((c) => c.name)).toEqual(['pr-review']);
    for (const text of [r.systemMessage, r.additionalContext, gh.comments[0].body]) expect(text).toContain('checks were not run');
    expect(r.systemMessage).toContain('acme/widgets');
  });

  it("leaves the audit of this folder's repo out of the comment on another repo's PR", async () => {
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'repo-audit.json'), JSON.stringify({ repos: { [root]: { at: Date.now(), ok: false, failures: [{ pieceId: 'repo-protection', output: 'no CODEOWNERS' }] } } }));
    const gh = mockGh();
    await prChanged(gh, reviewer(PASS), { git: remote('acme/home') });
    expect(gh.comments[0].body).not.toContain('no CODEOWNERS');
  });

  it('runs the checks when the folder has no remotes, and also says so when git cannot list them', async () => {
    const none = await prChanged(mockGh(), reviewer(PASS), { pieces: failing, git: (args) => (args[0] === 'remote' ? '' : root) });
    expect(none.reason).toContain('Check failed (pr-size)');
    expect(none.escalation).toBeUndefined();
    const broken = await prChanged(mockGh(), reviewer(PASS), { pieces: failing, git: (args) => { if (args[0] === 'remote') throw new Error('git broke'); return root; } });
    expect(broken.reason).toContain('Check failed (pr-size)');
    expect(broken.escalation).toContain('git broke');
  });

  it('runs the checks when any remote is the repo of the PR, whatever its case or form', async () => {
    for (const git of [remote('Acme/Widgets'), (args) => (args[0] === 'remote' ? 'origin\tgit@github.com:me/widgets.git (fetch)\nupstream\tgit@github.com:acme/widgets.git (fetch)\n' : root)]) {
      const r = await prChanged(mockGh(), reviewer(PASS), { pieces: failing, git });
      expect(r.decision).toBe('block');
      expect(r.reason).toContain('Check failed (pr-size)');
    }
  });
});

describe('pr.changed repo audit advisory', () => {
  it('adds the last session audit result to the PR comment without blocking', async () => {
    const { writeFileSync: wf, mkdirSync: mk } = await import('node:fs');
    mk(state, { recursive: true });
    wf(join(state, 'repo-audit.json'), JSON.stringify({ repos: { [root]: { at: Date.now(), ok: false, failures: [{ pieceId: 'repo-protection', output: 'no CODEOWNERS' }] } } }));
    const gh = mockGh();
    const r = await prChanged(gh, reviewer(PASS));
    expect(r.decision).toBe('allow');
    expect(gh.comments[0].body).toContain('Repository settings audit');
    expect(gh.comments[0].body).toContain('no CODEOWNERS');
  });

  it('leaves the comment alone when there is no audit record', async () => {
    const gh = mockGh();
    await prChanged(gh, reviewer(PASS));
    expect(gh.comments[0].body).not.toContain('Repository settings audit');
  });
});
