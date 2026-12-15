import { describe, expect, it, vi } from 'vitest';
import { cpSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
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
    return { code: main([...args, ...flag, '--evals-dir', cases], { EVAL_WORKDIR: work, CLAUDE_BIN: fake }), lines };
  } finally { console.log = orig; }
}

describe('main --scripted', () => {
  it('exits 0 on a good case and 1 on a wrong expectation, printing one line per step', () => {
    const good = run(['good']);
    expect(good.code).toBe(0);
    expect(good.lines).toEqual(['[good] step 1: expected allow, got allow: pass']);
    const wrong = run(['wrong']);
    expect(wrong.code).toBe(1);
    expect(wrong.lines).toEqual(['[wrong] step 1: expected deny, got allow: FAIL']);
  });
  it('skips a live-only case with a note', () => {
    const r = run(['live']);
    expect(r.code).toBe(0);
    expect(r.lines).toEqual(['[live] skipped: live only']);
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
  }, 30000);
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
