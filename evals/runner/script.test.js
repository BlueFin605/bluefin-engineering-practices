import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseCase } from './case.js';
import { decisionOf, parseScript, runScript } from './script.js';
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
