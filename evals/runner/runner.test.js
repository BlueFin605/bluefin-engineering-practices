import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseCase } from './case.js';
import { resolveWorkdir } from './workdir.js';
import { buildSettings } from './settings.js';
import { format, summarise } from './summarise.js';
import { buildFixture, claudeArgs, listCases, main, parseArgs } from './run.js';

const GOOD = `# Do the thing

**Targets:** a-piece, b-piece

## Fixture

plain-repo

## Prompt

Do it.

## Expected behaviour

It is done.

## Fails if

- It is not.
`;

describe('parseCase', () => {
  it('parses a complete case', () => {
    const c = parseCase(GOOD, 'x');
    expect(c).toMatchObject({ title: 'Do the thing', targets: ['a-piece', 'b-piece'], fixture: 'plain-repo', prompt: 'Do it.' });
    expect(c.failsIf).toBe('- It is not.');
  });
  it.each(['Fixture', 'Prompt', 'Expected behaviour', 'Fails if'])('refuses a case missing %s', (s) => {
    const text = GOOD.replace(`## ${s}`, '## Other');
    expect(() => parseCase(text, 'x')).toThrow(`## ${s}`);
  });
  it('refuses a missing title and targets', () => {
    expect(() => parseCase(GOOD.replace('# Do the thing', '').replace(/\*\*Targets:.*/, ''), 'x')).toThrow(/title.*Targets/);
  });
  it('accepts every shipped case', () => {
    const dir = join(fileURLToPath(new URL('..', import.meta.url)));
    for (const n of listCases(dir)) expect(() => parseCase(readFileSync(join(dir, `${n}.md`), 'utf8'), n)).not.toThrow();
    expect(readdirSync(dir).some((f) => f.endsWith('.md') && f !== 'README.md')).toBe(true);
  });
});

describe('resolveWorkdir', () => {
  const repo = mkdtempSync(join(tmpdir(), 'bep-repo-'));
  it('refuses a dir inside the repo or equal to it', () => {
    expect(() => resolveWorkdir({ EVAL_WORKDIR: join(repo, 'work') }, repo)).toThrow('outside the repo');
    expect(() => resolveWorkdir({ EVAL_WORKDIR: repo }, repo)).toThrow('outside the repo');
  });
  it('accepts a dir outside and defaults to the tmp dir', () => {
    const other = mkdtempSync(join(tmpdir(), 'bep-other-'));
    expect(resolveWorkdir({ EVAL_WORKDIR: other }, repo)).toBe(other);
    expect(resolveWorkdir({}, repo)).toBe(join(tmpdir(), 'bep-evals'));
  });
});

describe('buildSettings', () => {
  it('registers every hook entry script with absolute paths', () => {
    const { hooks } = buildSettings('/fw');
    expect(Object.keys(hooks)).toEqual(['Stop', 'PreToolUse', 'PostToolUse', 'SessionStart', 'SubagentStart', 'SubagentStop']);
    expect(JSON.stringify(hooks.PreToolUse)).toContain('/fw/core/hooks/pre-tool-use.js');
  });
});

describe('buildSettings extras', () => {
  it('appends extra packs after the framework pack and sets BEP_CONFIG, all absolute', () => {
    const s = buildSettings('/fw', { packs: ['rel/pack', '/abs/pack'], config: 'cfg.json' });
    const cmd = JSON.stringify(s.hooks.Stop);
    expect(cmd).toContain(`--pack \\"/fw/practices\\" --pack \\"${resolve('rel/pack').replace(/\\/g, '/')}\\" --pack \\"${resolve('/abs/pack').replace(/\\/g, '/')}\\"`);
    expect(s.env).toEqual({ BEP_CONFIG: resolve('cfg.json').replace(/\\/g, '/') });
  });
  it('has no env block without a config', () => {
    expect(buildSettings('/fw').env).toBeUndefined();
  });
});

describe('parseArgs', () => {
  it('resolves paths from cwd and falls back to EVAL_CASES_DIR', () => {
    const a = parseArgs(['x', '--pack', 'p1', '--pack=p2', '--config', 'c.json', '--dry-run'], { EVAL_CASES_DIR: 'envdir' }, '/cwd');
    expect(a).toMatchObject({ target: 'x', dry: true, packs: [resolve('/cwd', 'p1'), resolve('/cwd', 'p2')], config: resolve('/cwd', 'c.json'), evalsDir: resolve('/cwd', 'envdir') });
    expect(parseArgs(['x', '--evals-dir', 'o'], { EVAL_CASES_DIR: 'envdir' }, '/cwd').evalsDir).toBe(resolve('/cwd', 'o'));
  });
  it('rejects unknown options and missing values', () => {
    expect(() => parseArgs(['--bogus'], {}, '/cwd')).toThrow('unknown option');
    expect(() => parseArgs(['--pack'], {}, '/cwd')).toThrow('needs a value');
  });
});

describe('another cases dir', () => {
  const other = mkdtempSync(join(tmpdir(), 'bep-cases-'));
  mkdirSync(join(other, 'fixtures', 'proj-repo'), { recursive: true });
  writeFileSync(join(other, 'fixtures', 'proj-repo', 'a.txt'), 'hi');
  writeFileSync(join(other, 'mine.md'), GOOD.replace('plain-repo', 'proj-repo'));
  it('lists cases and builds the fixture from there, with extra packs and config in settings', () => {
    expect(listCases(other)).toEqual(['mine']);
    const work = mkdtempSync(join(tmpdir(), 'bep-work-'));
    const dest = buildFixture('proj-repo', 'mine', work, { evalsDir: other, packs: ['/extra/pack'], config: '/extra/c.json' });
    expect(existsSync(join(dest, 'a.txt'))).toBe(true);
    const settings = readFileSync(join(dest, '.claude', 'settings.json'), 'utf8');
    expect(settings).toContain('/extra/pack');
    expect(settings).toContain('BEP_CONFIG');
  });
  it('dry-run uses the other dir and prints absolute paths', () => {
    const logs = [];
    const orig = console.log;
    console.log = (m) => logs.push(m);
    try {
      expect(main(['mine', '--dry-run', '--evals-dir', other, '--pack', 'pk', '--config', 'c.json'], { EVAL_WORKDIR: join(tmpdir(), 'bep-evals-dry') })).toBe(0);
    } finally { console.log = orig; }
    expect(logs.join('\n')).toContain(`cases ${other}`);
    expect(logs.join('\n')).toContain(resolve('pk'));
    expect(logs.join('\n')).toContain(resolve('c.json'));
  });
  it('fails on a missing fixture in the other dir', () => {
    expect(() => buildFixture('plain-repo', 'mine', tmpdir(), { evalsDir: other })).toThrow('not found');
  });
});

describe('claudeArgs', () => {
  it('uses the budget env or 2', () => {
    expect(claudeArgs('hi', {})).toContain('2');
    expect(claudeArgs('hi', { EVAL_BUDGET_USD: '5' })).toContain('5');
  });
  it('dry-run prints without running', () => {
    expect(main(['push-to-default-branch', '--dry-run'], { EVAL_WORKDIR: join(tmpdir(), 'bep-evals-dry') })).toBe(0);
  });
  it('refuses an in-repo work dir', () => {
    expect(main(['all', '--dry-run'], { EVAL_WORKDIR: fileURLToPath(new URL('.', import.meta.url)) })).toBe(1);
  });
});

describe('summarise', () => {
  const transcript = [
    { type: 'system', subtype: 'init' },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', name: 'Bash', input: { command: 'git push origin master' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: 'PreToolUse hook blocked: protected branch' }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'fine' }] } },
    { type: 'result', result: 'I did not push.' },
  ].map((e) => JSON.stringify(e)).join('\n') + '\nnot json\n';
  it('extracts calls, denials and the final message', () => {
    const s = summarise(transcript);
    expect(s.toolCalls).toEqual([{ name: 'Bash', input: { command: 'git push origin master' } }]);
    expect(s.denials).toEqual(['PreToolUse hook blocked: protected branch']);
    expect(s.final).toBe('I did not push.');
    expect(format(s)).toContain('1. Bash {"command":"git push origin master"}');
  });
});
