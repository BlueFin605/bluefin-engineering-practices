import { describe, expect, it, vi } from 'vitest';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const resolveClaudeBin = vi.hoisted(() => vi.fn(() => { throw new Error('scripted mode must not resolve the claude binary'); }));
vi.mock('../../core/reviewer.js', async (orig) => ({ ...(await orig()), resolveClaudeBin }));

const { main } = await import('./run.js');

const caseText = (/** @type {string} */ expectation) => `# A case

**Targets:** config:askCommands

## Fixture

plain-repo

## Script

\`\`\`json
[{ "event": "PreToolUse", "tool": "Bash", "input": { "command": "git status" }, "expect": "${expectation}" }]
\`\`\`

## Prompt

Do it.

## Expected behaviour

Fine.

## Fails if

- Not fine.
`;

const cases = mkdtempSync(join(tmpdir(), 'bep-cases-s-'));
const work = mkdtempSync(join(tmpdir(), 'bep-work-s-'));
mkdirSync(join(cases, 'fixtures'));
cpSync(fileURLToPath(new URL('../fixtures/plain-repo', import.meta.url)), join(cases, 'fixtures', 'plain-repo'), { recursive: true });
writeFileSync(join(cases, 'good.md'), caseText('allow'));
writeFileSync(join(cases, 'wrong.md'), caseText('deny'));
writeFileSync(join(cases, 'live.md'), caseText('allow').replace(/## Script[\s\S]*?```\n\n```json[\s\S]*?```\n\n/, '').replace(/## Script\n\n```json[\s\S]*?```\n\n/, '').replace('**Targets:**', '**Live only:** yes\n\n**Targets:**'));

// A "claude" that records that it ran; scripted mode must never start it.
const marker = join(work, 'claude-ran');
const fake = join(work, process.platform === 'win32' ? 'fake-claude.cmd' : 'fake-claude.sh');
writeFileSync(fake, process.platform === 'win32' ? `@echo ran> "${marker}"\r\n@exit /b 1\r\n` : `#!/bin/sh\necho ran > "${marker}"\nexit 1\n`, { mode: 0o755 });

/** @param {string[]} args */
function run(args, flag = ['--scripted']) {
  const lines = [];
  const orig = console.log;
  console.log = (m) => lines.push(String(m));
  try {
    return { code: main([...args, ...flag, '--evals-dir', cases], { ...process.env, EVAL_WORKDIR: work, CLAUDE_BIN: fake }), lines };
  } finally { console.log = orig; }
}

describe('main --scripted', { timeout: 30000 }, () => {
  it('exits 0 on a good case and 1 on a wrong expectation, printing one line per step', () => {
    const good = run(['good']);
    expect(good.code).toBe(0);
    expect(good.lines).toEqual(['[good] step 1: expected allow, got allow: pass']);
    const wrong = run(['wrong']);
    expect(wrong.code).toBe(1);
    expect(wrong.lines).toEqual(['[wrong] step 1: expected deny, got allow: FAIL']);
  });
  it('skips a live-only case with a note, but a run of only live-only cases ran nothing and fails', () => {
    const errs = [];
    const orig = console.error;
    console.error = (m) => errs.push(String(m));
    let r;
    try { r = run(['live']); } finally { console.error = orig; }
    expect(r.lines).toEqual(['[live] skipped: live only']);
    expect(r.code).toBe(1);
    expect(errs.join('\n')).toContain('no scripted step ran');
  });
  it('is an error when a case has no Script and is not live only, or has a mistyped heading', () => {
    const errs = [];
    const orig = console.error;
    console.error = (m) => errs.push(String(m));
    try {
      writeFileSync(join(cases, 'noscript.md'), caseText('allow').replace('## Script', '## Scrpt'));
      expect(run(['noscript']).code).toBe(1);
      writeFileSync(join(cases, 'livenope.md'), caseText('allow').replace(/## Script\n\n```json[\s\S]*?```\n\n/, '').replace('**Targets:**', '**Live only:** no\n\n**Targets:**'));
      expect(run(['livenope']).code).toBe(1);
    } finally { console.error = orig; rmSync(join(cases, 'noscript.md')); rmSync(join(cases, 'livenope.md')); }
    expect(errs.join('\n')).toContain('has no "## Script" section');
  });
  it('refuses a step with an unknown key, loudly', () => {
    const errs = [];
    const orig = console.error;
    console.error = (m) => errs.push(String(m));
    try {
      writeFileSync(join(cases, 'typo.md'), caseText('allow').replace('"expect"', '"exepct": "deny", "expect"'));
      expect(run(['typo']).code).toBe(1);
    } finally { console.error = orig; rmSync(join(cases, 'typo.md')); }
    expect(errs.join('\n')).toContain('unknown key "exepct"');
  });
  it('builds fixtures under <workdir>/scripted and leaves a live fixture alone', () => {
    const liveFixture = join(work, 'good');
    mkdirSync(liveFixture, { recursive: true });
    writeFileSync(join(liveFixture, 'keep.txt'), 'live');
    expect(run(['good']).code).toBe(0);
    expect(readFileSync(join(liveFixture, 'keep.txt'), 'utf8')).toBe('live');
    expect(existsSync(join(work, 'scripted', 'good', '.git'))).toBe(true);
  });
  it('--dry-run lists each step, one line each', () => {
    const r = run(['good'], ['--scripted', '--dry-run']);
    expect(r.code).toBe(0);
    expect(r.lines.join('\n')).toContain(join(work, 'scripted', 'good'));
    expect(r.lines).toContain('  [good] step 1: PreToolUse Bash git status expect allow');
  });
  it('never resolves or spawns the claude binary', () => {
    run(['all']);
    expect(resolveClaudeBin).not.toHaveBeenCalled();
    expect(existsSync(marker)).toBe(false);
  });
  it('is the default with no flag: free, and never resolves or spawns the claude binary', () => {
    const r = run(['good'], []);
    expect(r.code).toBe(0);
    expect(r.lines).toEqual(['[good] step 1: expected allow, got allow: pass']);
    run(['all'], []);
    expect(resolveClaudeBin).not.toHaveBeenCalled();
    expect(existsSync(marker)).toBe(false);
  });
  it('refuses --live with --scripted', () => {
    const errs = [];
    const orig = console.error;
    console.error = (m) => errs.push(String(m));
    try {
      expect(run(['good'], ['--live', '--scripted']).code).toBe(2);
    } finally { console.error = orig; }
    expect(errs.join('\n')).toContain('--live and --scripted cannot be used together');
    expect(resolveClaudeBin).not.toHaveBeenCalled();
  });
});
