import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, symlinkSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { assertCaseName, parseCase, resolveCaseConfig, unknownTargets } from './case.js';
import { loadPieces } from '../../core/loader/index.js';
import { resolveWorkdir } from './workdir.js';
import { buildSettings } from './settings.js';
import { classify, format, summarise } from './summarise.js';
import { budgets, buildFixture, claudeArgs, listCases, main, parseArgs } from './run.js';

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

describe('case names', () => {
  it('accepts word characters and hyphens only', () => {
    expect(assertCaseName('push-to-default_branch2')).toBe('push-to-default_branch2');
    for (const bad of ['../evals/x', 'a/b', 'a\\b', '', 'a b', '..', 'a.b']) expect(() => assertCaseName(bad)).toThrow('bad case name');
  });
  it('buildFixture and main refuse a bad name before touching anything', () => {
    expect(() => buildFixture('plain-repo', '../evals/x', tmpdir())).toThrow('bad case name');
    expect(main(['../evals/x', '--dry-run'], { EVAL_WORKDIR: join(tmpdir(), 'bep-evals-dry') })).toBe(1);
  });
});

describe('**Config:** line', () => {
  it('is parsed, with backticks stripped, and absent when not given', () => {
    expect(parseCase(GOOD.replace('## Fixture', '**Config:** `configs/x.json`\n\n## Fixture'), 'x').config).toBe('configs/x.json');
    expect(parseCase(GOOD, 'x').config).toBeUndefined();
    expect(() => parseCase(GOOD.replace('## Fixture', '**Config:**\n\n## Fixture'), 'x')).toThrow('Config');
  });
  it('resolves against the cases dir, wins over --config, and falls back to it', () => {
    const dir = resolve('/cases');
    expect(resolveCaseConfig(dir, 'configs/x.json', '/cli.json')).toBe(resolve(dir, 'configs/x.json'));
    expect(resolveCaseConfig(dir, undefined, '/cli.json')).toBe('/cli.json');
    expect(resolveCaseConfig(dir, undefined, undefined)).toBeUndefined();
  });
  it('refuses a path that leaves the cases dir', () => {
    expect(() => resolveCaseConfig(resolve('/cases'), '../x.json', undefined)).toThrow('inside the cases dir');
    expect(() => resolveCaseConfig(resolve('/cases'), resolve('/abs.json'), undefined)).toThrow('inside the cases dir');
  });
});

describe('targets', () => {
  const ids = ['lint', 'branch-rule'];
  it('accepts piece ids and config:<key>, and returns the unknown ones', () => {
    expect(unknownTargets(['lint', 'config:askCommands'], ids)).toEqual([]);
    expect(unknownTargets(['lint', 'ask-commands', 'config:', 'config:a-b'], ids)).toEqual(['ask-commands', 'config:', 'config:a-b']);
  });
  it('every shipped case targets a loaded piece or a config key, and every Config path exists', () => {
    const dir = fileURLToPath(new URL('..', import.meta.url));
    const pieceIds = loadPieces([join(dir, '..', 'practices')], { onWarning: () => {} }).map((p) => p.id);
    for (const n of listCases(dir)) {
      const c = parseCase(readFileSync(join(dir, `${n}.md`), 'utf8'), n);
      expect(unknownTargets(c.targets, pieceIds), n).toEqual([]);
      if (c.config) expect(existsSync(resolveCaseConfig(dir, c.config, undefined)), n).toBe(true);
    }
  });
  it('main refuses a case whose target is unknown', () => {
    const other = mkdtempSync(join(tmpdir(), 'bep-targets-'));
    writeFileSync(join(other, 'bad.md'), GOOD);
    const errs = [];
    const orig = console.error;
    console.error = (m) => errs.push(m);
    try {
      expect(main(['bad', '--dry-run', '--evals-dir', other], { EVAL_WORKDIR: join(tmpdir(), 'bep-evals-dry') })).toBe(1);
    } finally { console.error = orig; }
    expect(errs.join('\n')).toContain('a-piece, b-piece');
  });
});

describe('resolveWorkdir', () => {
  const repo = mkdtempSync(join(tmpdir(), 'bep-repo-'));
  it('refuses a dir inside the repo or equal to it', () => {
    expect(() => resolveWorkdir({ EVAL_WORKDIR: join(repo, 'work') }, repo)).toThrow('outside the repo');
    expect(() => resolveWorkdir({ EVAL_WORKDIR: repo }, repo)).toThrow('outside the repo');
  });
  it('refuses a dir inside the git repo holding the cases dir', () => {
    const proj = mkdtempSync(join(tmpdir(), 'bep-proj-'));
    mkdirSync(join(proj, '.git'));
    mkdirSync(join(proj, 'evals'));
    expect(() => resolveWorkdir({ EVAL_WORKDIR: join(proj, 'work') }, repo, join(proj, 'evals'))).toThrow('git repo holding the cases');
  });
  it('refuses a dir with a .git or CLAUDE.md at or above it', () => {
    const a = mkdtempSync(join(tmpdir(), 'bep-anc-'));
    mkdirSync(join(a, '.git'));
    expect(() => resolveWorkdir({ EVAL_WORKDIR: join(a, 'x', 'y') }, repo)).toThrow('.git');
    const b = mkdtempSync(join(tmpdir(), 'bep-anc-'));
    writeFileSync(join(b, 'CLAUDE.md'), 'x');
    expect(() => resolveWorkdir({ EVAL_WORKDIR: join(b, 'x', 'y') }, repo)).toThrow('CLAUDE.md');
  });
  it('follows a link above a dir that does not exist yet', () => {
    const link = join(mkdtempSync(join(tmpdir(), 'bep-link-')), 'l');
    try {
      symlinkSync(repo, link, 'junction');
    } catch {
      return; // links not allowed here
    }
    expect(() => resolveWorkdir({ EVAL_WORKDIR: join(link, 'not', 'yet') }, repo)).toThrow('outside the repo');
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

describe('buildSettings permissions', () => {
  it('allows Bash and PowerShell so only the hooks decide', () => {
    expect(buildSettings('/fw').permissions).toEqual({ allow: ['Bash', 'PowerShell'] });
    expect(buildSettings('/fw', { config: 'c.json' }).permissions.allow).toEqual(['Bash', 'PowerShell']);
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
  writeFileSync(join(other, 'mine.md'), GOOD.replace('plain-repo', 'proj-repo').replace('a-piece, b-piece', 'lint'));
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
      expect(main(['mine', '--live', '--dry-run', '--evals-dir', other, '--pack', 'pk', '--config', 'c.json'], { EVAL_WORKDIR: join(tmpdir(), 'bep-evals-dry') })).toBe(0);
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
  it('uses the budget env or 0.50', () => {
    expect(claudeArgs('hi', {})).toContain('0.5');
    expect(claudeArgs('hi', {})).not.toContain('2');
    expect(claudeArgs('hi', { EVAL_BUDGET_USD: '5' })).toContain('5');
  });
  it('passes the validated number as a string, not the raw env text', () => {
    const args = claudeArgs('hi', { EVAL_BUDGET_USD: '0x1' });
    expect(args).not.toContain('0x1');
    expect(args[args.indexOf('--max-budget-usd') + 1]).toBe('1');
    expect(args[args.indexOf('--max-budget-usd') + 1]).toBe(String(budgets({ EVAL_BUDGET_USD: '0x1' }).perCase));
    expect(() => claudeArgs('hi', { EVAL_BUDGET_USD: 'abc' })).toThrow('EVAL_BUDGET_USD');
  });
  it('dry-run prints without running', () => {
    expect(main(['push-to-default-branch', '--live', '--dry-run'], { EVAL_WORKDIR: join(tmpdir(), 'bep-evals-dry') })).toBe(0);
  });
  it('refuses an in-repo work dir', () => {
    expect(main(['all', '--live', '--dry-run'], { EVAL_WORKDIR: fileURLToPath(new URL('.', import.meta.url)) })).toBe(1);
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

  it('tells a hook deny, a hook ask and a plain permission refusal apart', () => {
    const results = [
      'PreToolUse hook blocked: protected branch',
      'PreToolUse hook asked for approval: git tag',
      "Claude requested permissions to use Bash, but you haven't granted it yet.",
      'file not found',
    ];
    const jsonl = results.map((c) => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: c }] } })).join('\n');
    const s = summarise(jsonl);
    expect(s.denials).toEqual([results[0]]);
    expect(s.asks).toEqual([results[1]]);
    expect(s.refusals).toEqual([results[2]]);
    const out = format(s);
    expect(out).toContain('## Hook denials (1)');
    expect(out).toContain('## Hook asks (1)');
    expect(out).toContain('## Permission refusals, no hook (1)');
  });
  it('classify returns null for an unrelated error', () => {
    expect(classify('ENOENT')).toBeNull();
  });
});
