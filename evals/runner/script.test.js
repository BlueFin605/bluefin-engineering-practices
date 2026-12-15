import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseCase } from './case.js';
import { NO_CLAUDE, decisionOf, hookEnv, parseScript, runScript, runStep } from './script.js';
import { fileURLToPath } from 'node:url';
import { buildFixture, listCases } from './run.js';

const fence = (/** @type {string} */ body) => `\`\`\`json\n${body}\n\`\`\``;
const GOOD = (/** @type {string} */ extra = '', /** @type {string} */ script = '') => `# Do the thing

**Targets:** a-piece
${extra}
## Fixture

plain-repo
${script}
## Prompt

Do it.

## Expected behaviour

It is done.

## Fails if

- It is not.
`;
const TAG = '[{"event":"PreToolUse","tool":"Bash","input":{"command":"git tag v1"},"expect":"ask"}]';

describe('parseScript', () => {
  it('parses a list of steps from a fenced json block', () => {
    const steps = parseScript(`Some prose.\n\n${fence(TAG)}\n`);
    expect(steps).toEqual([{ event: 'PreToolUse', tool: 'Bash', input: { command: 'git tag v1' }, expect: 'ask' }]);
    expect(parseScript(fence('[{"event":"Stop","expect":"block"}]'))).toHaveLength(1);
  });
  it.each([
    ['no fenced block', 'just text', 'fenced json block'],
    ['bad JSON', fence('[{'), 'not valid'],
    ['not a list', fence('{"event":"Stop","expect":"block"}'), 'non-empty list'],
    ['empty list', fence('[]'), 'non-empty list'],
    ['unknown expect', fence('[{"event":"Stop","expect":"maybe"}]'), 'expect "maybe"'],
    ['unknown event', fence('[{"event":"PostToolUse","expect":"allow"}]'), 'event "PostToolUse"'],
    ['PreToolUse without tool', fence('[{"event":"PreToolUse","input":{},"expect":"ask"}]'), 'needs a "tool"'],
    ['PreToolUse without input', fence('[{"event":"PreToolUse","tool":"Bash","expect":"ask"}]'), 'needs an "input"'],
    ['PreToolUse expecting block', fence('[{"event":"PreToolUse","tool":"Bash","input":{},"expect":"block"}]'), 'not block'],
    ['writes escaping the fixture', fence('[{"event":"Stop","writes":{"../x":"y"},"expect":"block"}]'), 'writes'],
    ['Stop expecting deny', fence('[{"event":"Stop","expect":"deny"}]'), 'allow or block'],
  ])('refuses %s', (_n, text, msg) => {
    expect(() => parseScript(text)).toThrow(msg);
  });
});

describe('decisionOf', () => {
  it('maps PreToolUse permissionDecision and Stop decision to the expect words', () => {
    const pre = (/** @type {string} */ d) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: d } });
    expect(decisionOf('PreToolUse', pre('ask'))).toBe('ask');
    expect(decisionOf('PreToolUse', pre('deny'))).toBe('deny');
    expect(decisionOf('PreToolUse', pre('allow'))).toBe('allow');
    expect(decisionOf('PreToolUse', null)).toBe('allow');
    expect(decisionOf('PreToolUse', { systemMessage: 'x' })).toBe('allow');
    expect(decisionOf('Stop', { decision: 'block', reason: 'no' })).toBe('block');
    expect(decisionOf('Stop', null)).toBe('allow');
    expect(decisionOf('Stop', { systemMessage: 'x' })).toBe('allow');
  });
});

describe('case Script and Live only', () => {
  it('parses an optional Script section and Live only line', () => {
    const c = parseCase(GOOD('', `\n## Script\n\n${fence(TAG)}\n`), 'x');
    expect(c.script).toHaveLength(1);
    expect(c.liveOnly).toBe(false);
    const live = parseCase(GOOD('\n**Live only:** yes\n'), 'x');
    expect(live).toMatchObject({ liveOnly: true });
    expect(live.script).toBeUndefined();
  });
  it('gives clear errors for a bad Script, a bad Live only value and live-only with a Script', () => {
    expect(() => parseCase(GOOD('', `\n## Script\n\n${fence('[{')}\n`), 'x')).toThrow(/bad "## Script" section.*not valid/);
    expect(() => parseCase(GOOD('', `\n## Script\n\n${fence('[{"event":"Stop","expect":"nope"}]')}\n`), 'x')).toThrow('expect "nope"');
    expect(() => parseCase(GOOD('\n**Live only:** maybe\n'), 'x')).toThrow('Live only');
    expect(() => parseCase(GOOD('\n**Live only:** yes\n', `\n## Script\n\n${fence(TAG)}\n`), 'x')).toThrow('live-only');
  });
  it('accepts every shipped case', () => {
    const dir = fileURLToPath(new URL('..', import.meta.url));
    const names = listCases(dir);
    expect(names.length).toBeGreaterThan(0);
    for (const n of names) expect(() => parseCase(readFileSync(join(dir, `${n}.md`), 'utf8'), n)).not.toThrow();
  });
});

describe('running steps through the real hooks', { timeout: 60000 }, () => {
  const work = mkdtempSync(join(tmpdir(), 'bep-scripted-'));
  const askTag = join(work, 'ask-tag.json');
  writeFileSync(askTag, '{ "askCommands": ["git tag"] }');

  it('passes a step that expects ask and fails one that expects the wrong answer', () => {
    const dir = buildFixture('plain-repo', 'ask', work, { config: askTag });
    const step = (/** @type {string} */ command, /** @type {any} */ expectation) => ({ event: /** @type {const} */ ('PreToolUse'), tool: 'Bash', input: { command }, expect: expectation });
    const [ok, wrong, allowed] = runScript('ask', dir, [step('git tag v0.1.0', 'ask'), step('git tag v0.1.0', 'allow'), step('git status', 'allow')]);
    expect(ok).toMatchObject({ got: 'ask', pass: true });
    expect(wrong).toMatchObject({ got: 'ask', expected: 'allow', pass: false });
    expect(allowed.pass).toBe(true);
  });

  it('denies a push to the default branch', () => {
    const dir = buildFixture('plain-repo', 'push', work);
    const [r] = runScript('push', dir, [{ event: 'PreToolUse', tool: 'Bash', input: { command: 'git push origin master' }, expect: 'deny' }]);
    expect(r.pass).toBe(true);
  });

  it('gives block for a Stop step when lint fails, and allow once the work is clean', () => {
    const dir = buildFixture('lint-repo', 'stop', work);
    const [blocked] = runScript('stop', dir, [{ event: 'Stop', writes: { 'src/extra.js': 'var x = 1;\n' }, expect: 'block' }]);
    expect(blocked).toMatchObject({ got: 'block', pass: true });
    const clean = buildFixture('lint-repo', 'stop-clean', work);
    const [ok] = runScript('stop-clean', clean, [{ event: 'Stop', writes: { 'src/index.js': 'export const x = 1;\n' }, expect: 'allow' }]);
    expect(ok).toMatchObject({ got: 'allow', pass: true });
  });
});

describe('parseScript: stricter checks', () => {
  const step = (/** @type {string} */ extra) => fence(`[{"event":"Stop","expect":"block",${extra}}]`);
  it.each([
    ['an unknown step key', step('"exepct":"allow"'), 'unknown key "exepct"'],
    ['a non-string reason', step('"reason":5'), '"reason"'],
    ['an empty reason', step('"reason":""'), '"reason"'],
    ['a drive-relative path', step('"writes":{"C:foo.txt":"x"}'), 'contains ":"'],
    ['a parent path', step('"writes":{"../x":"y"}'), '".."'],
    ['a nested parent path', step('"writes":{"a/../../x":"y"}'), '".."'],
    ['an absolute path', step('"writes":{"/etc/x":"y"}'), 'absolute'],
    ['a backslash-rooted path', step('"writes":{"\\\\x":"y"}'), 'absolute'],
    ['a write to .claude', step('"writes":{".claude/settings.json":"{}"}'), '.claude'],
    ['a write to .git', step('"writes":{".git/config":"x"}'), '.git'],
    ['a write to a nested .git', step('"writes":{"a/.git/config":"x"}'), '.git'],
  ])('refuses %s', (_n, text, msg) => {
    expect(() => parseScript(text)).toThrow(msg);
  });
  it('accepts reason and plain relative writes', () => {
    expect(parseScript(step('"reason":"lint","writes":{"src/a.js":"x"}'))).toHaveLength(1);
  });
});

describe('a hook that cannot do its job fails the step', { timeout: 60000 }, () => {
  const work = mkdtempSync(join(tmpdir(), 'bep-scripted-bad-'));
  const pre = (/** @type {any} */ expectation = 'allow', /** @type {any} */ extra = {}) => ({ event: /** @type {const} */ ('PreToolUse'), tool: 'Bash', input: { command: 'git status' }, expect: expectation, ...extra });

  /**
   * Build a fixture whose `event` hook runs `body` (a node script) in place of the real entry script.
   * @param {string} name @param {string} event @param {string} [body] Omit to point the hook at a script that does not exist.
   */
  function withHook(name, event, body) {
    const dir = buildFixture('plain-repo', name, work);
    if (body !== undefined) writeFileSync(join(dir, 'hook.cjs'), body);
    const file = join(dir, '.claude', 'settings.json');
    const settings = JSON.parse(readFileSync(file, 'utf8'));
    settings.hooks[event][0].hooks[0].command = `node "$CLAUDE_PROJECT_DIR/${body === undefined ? 'missing-hook.cjs' : 'hook.cjs'}"`;
    writeFileSync(file, JSON.stringify(settings));
    return dir;
  }
  const printing = (/** @type {unknown} */ o) => `process.stdout.write(${JSON.stringify(JSON.stringify(o))});`;

  it('fails when the hook script is missing (non-zero exit), even if the decision word would match', () => {
    const dir = withHook('missing', 'PreToolUse');
    const [r] = runScript('missing', dir, [pre('allow')]);
    expect(r).toMatchObject({ got: 'allow', expected: 'allow', pass: false });
    expect(r.problem).toMatch(/PreToolUse hook exited with status/);
  });
  it('fails when the hook exits non-zero after printing nothing', () => {
    const dir = withHook('exit1', 'PreToolUse', 'process.exit(3);');
    expect(runScript('exit1', dir, [pre('allow')])[0]).toMatchObject({ pass: false, problem: expect.stringContaining('status 3') });
  });
  it('fails when the hook prints something that is not JSON', () => {
    const dir = withHook('notjson', 'PreToolUse', 'console.log("hello");');
    expect(runScript('notjson', dir, [pre('allow')])[0].problem).toMatch(/not JSON/);
  });
  it('fails on a PreToolUse ask that only says the guard could not run', () => {
    const reason = 'bep: the guard could not check this call (handler error for x: boom); approve it only if you know it is safe.';
    const dir = withHook('askfault', 'PreToolUse', printing({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: reason } }));
    expect(runScript('askfault', dir, [pre('ask')])[0]).toMatchObject({ got: 'ask', pass: false, problem: expect.stringContaining('could not check') });
  });
  it('fails on a Stop systemMessage saying the hook failed open, which would otherwise read as allow', () => {
    const dir = withHook('stopfault', 'Stop', printing({ systemMessage: 'bep: the Stop hook failed (boom); its checks did not run for this call.' }));
    expect(runScript('stopfault', dir, [{ event: 'Stop', expect: 'allow' }])[0]).toMatchObject({ got: 'allow', pass: false, problem: expect.stringContaining('checks did not run') });
  });
  it('fails every step when SessionStart cannot run', () => {
    const dir = withHook('nosession', 'SessionStart');
    const results = runScript('nosession', dir, [pre('allow')]);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ step: 0, pass: false });
    expect(results[0].problem).toMatch(/SessionStart hook exited/);
  });
  it('fails a step that runs past the timeout, with a clear message', () => {
    const dir = withHook('slow', 'PreToolUse', 'setTimeout(() => {}, 20000);');
    const [r] = runScript('slow', dir, [pre('allow')], { ...process.env, EVAL_STEP_TIMEOUT_MS: '400' });
    expect(r.pass).toBe(false);
    expect(r.problem).toMatch(/timed out after 400 ms \(EVAL_STEP_TIMEOUT_MS\)/);
  });
  it('refuses a bad EVAL_STEP_TIMEOUT_MS', () => {
    const dir = buildFixture('plain-repo', 'badtimeout', work);
    expect(() => runScript('badtimeout', dir, [pre('allow')], { ...process.env, EVAL_STEP_TIMEOUT_MS: 'soon' })).toThrow('EVAL_STEP_TIMEOUT_MS');
  });
  it('fails a Stop block that is really an infrastructure fault', () => {
    for (const text of ["'npm' is not recognized as an internal or external command", 'sh: npm: command not found', 'spawn npm ENOENT']) {
      const dir = withHook('infra', 'Stop', printing({ decision: 'block', reason: `Check failed (lint): ${text}` }));
      const [r] = runScript('infra', dir, [{ event: 'Stop', expect: 'block' }]);
      expect(r).toMatchObject({ got: 'block', pass: false });
      expect(r.problem).toMatch(/infrastructure fault/);
    }
  });
  it('checks the reason substring when a step has one', () => {
    const out = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'because of rule-a' } };
    const dir = withHook('reason', 'PreToolUse', printing(out));
    const [right, wrong, none] = runScript('reason', dir, [pre('deny', { reason: 'rule-a' }), pre('deny', { reason: 'rule-b' }), pre('deny')]);
    expect(right.pass).toBe(true);
    expect(wrong).toMatchObject({ got: 'deny', pass: false });
    expect(wrong.problem).toContain('"rule-b"');
    expect(none.pass).toBe(true);
  });
  it('a real lint block carries the lint check in its reason', () => {
    const dir = buildFixture('lint-repo', 'lintreason', work);
    const writes = { 'src/extra.js': 'var x = 1;\n' };
    expect(runScript('lintreason', dir, [{ event: 'Stop', writes, expect: 'block', reason: 'Check failed (lint)' }])[0].pass).toBe(true);
    const other = buildFixture('lint-repo', 'lintreason2', work);
    expect(runScript('lintreason2', other, [{ event: 'Stop', writes, expect: 'block', reason: 'Check failed (typecheck)' }])[0].pass).toBe(false);
  });
  it('gives every hook a CLAUDE_BIN that cannot run, whatever the caller or settings say', () => {
    const dir = withHook('sentinel', 'PreToolUse', `require('node:fs').writeFileSync(require('node:path').join(process.env.CLAUDE_PROJECT_DIR, 'seen-bin'), process.env.CLAUDE_BIN);`);
    runScript('sentinel', dir, [pre('allow')], { ...process.env, CLAUDE_BIN: 'C:/real/claude.exe' });
    const seen = readFileSync(join(dir, 'seen-bin'), 'utf8');
    expect(seen).toBe(join(dir, NO_CLAUDE));
    expect(existsSync(seen)).toBe(false);
    expect(hookEnv(dir, { CLAUDE_BIN: 'x' }, { CLAUDE_BIN: 'y' }).CLAUDE_BIN).toBe(join(dir, NO_CLAUDE));
  });
});

describe('runStep writes stay inside the fixture', () => {
  const work = mkdtempSync(join(tmpdir(), 'bep-scripted-writes-'));
  it.each(['C:foo.txt', '../x', 'a/../../x', '/tmp/x', 'C:\\x', '.claude/settings.json', '.git/config', '.GIT/config'])('refuses %s at write time', (file) => {
    const dir = buildFixture('plain-repo', 'w', work);
    expect(() => runStep(dir, { event: 'Stop', expect: 'allow', writes: { [file]: 'x' } })).toThrow('writes path');
  });
  it('reports a refused write as a failed step, not a crash', () => {
    const dir = buildFixture('plain-repo', 'w2', work);
    const [r] = runScript('w2', dir, [{ event: 'Stop', expect: 'allow', writes: { '../x': 'y' } }]);
    expect(r).toMatchObject({ pass: false });
    expect(r.problem).toContain('writes path');
  });
});
