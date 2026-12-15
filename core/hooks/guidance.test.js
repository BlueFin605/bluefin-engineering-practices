import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runHook } from './run.js';
import { REASON_GUIDANCE_MAX, SESSION_GUIDANCE_MAX, sessionGuidance } from './guidance.js';
import { findProjectRoot } from '../state.js';

let base;
let pack;
const write = (rel, text) => {
  const f = join(base, rel);
  mkdirSync(join(f, '..'), { recursive: true });
  writeFileSync(f, text);
};
const piece = (id, events, body, extra = '') => write(`pack/${id}.md`, `---\nid: ${id}\nevents: [${events.join(', ')}]\n${extra}---\n${body}\n`);

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'bep-guidance-'));
  pack = join(base, 'pack');
  piece('session-note', ['session.started'], 'Session rule text.');
  piece('closing-note', ['task.closing'], 'Closing rule text.');
  piece('typecheck', ['task.closing'], 'Do not cast to any.', 'paths: ["**/*.ts"]\ncheck: node -e "0"\nwhy: Fixture.\n');
  piece('human-only-actions', ['action.requested'], 'Merging is the human\'s call.');
  piece('shared', ['task.closing', 'action.requested'], 'Shared rule text.');
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const config = (extra = {}) => ({ packs: [pack], projectDir: base, log: join(base, '.bep', 'events.jsonl'), ...extra });
const bash = (command) => ({ cwd: base, tool_name: 'Bash', tool_input: { command } });
const context = (out) => out.output?.hookSpecificOutput?.additionalContext ?? '';
const count = (text, needle) => text.split(needle).length - 1;

describe('SessionStart guidance', () => {
  it('delivers session.started, task.closing and action.requested pieces, checked or not, deduplicated', async () => {
    const out = await runHook('SessionStart', { cwd: base, source: 'startup' }, config());
    const text = context(out);
    expect(out.output.hookSpecificOutput.hookEventName).toBe('SessionStart');
    expect(text).toContain('Session rule text.');
    expect(text).toContain('# Before you finish a turn');
    expect(text).toContain('Closing rule text.');
    expect(text).toContain('Do not cast to any.');
    expect(text).toContain('Applies when you change files matching `**/*.ts`.');
    expect(text).toContain('# Before you run a command');
    expect(text).toContain("Merging is the human's call.");
    expect(count(text, '## Practice: shared')).toBe(1);
  });

  it('caps the text and names the pieces left out', () => {
    const big = 'x'.repeat(3000);
    const pieces = Array.from({ length: 5 }, (_, i) => ({ id: `p${i}`, events: ['task.closing'], paths: [], check: undefined, body: big, file: `p${i}.md` }));
    const text = sessionGuidance(pieces);
    expect(text.length).toBeLessThan(SESSION_GUIDANCE_MAX + 500);
    expect(text).toMatch(/3 more practices not shown.*p2, p3, p4/);
  });
});

describe('Stop guidance', () => {
  it('adds the task.closing text pieces to a block reason, but not the checked ones', async () => {
    const out = await runHook('Stop', { cwd: base }, config({ handlers: { 'task.closing': () => ({ decision: 'block', reason: 'lint failed' }) } }));
    expect(out.output.decision).toBe('block');
    expect(out.output.reason).toMatch(/^lint failed\n\nPractice guidance:/);
    expect(out.output.reason).toContain('Closing rule text.');
    expect(out.output.reason).toContain('Shared rule text.');
    expect(out.output.reason).not.toContain('Do not cast to any.');
  });

  it('says nothing on an allowed stop', async () => {
    const out = await runHook('Stop', { cwd: base }, config({ handlers: { 'task.closing': () => ({ decision: 'allow' }) } }));
    expect(out.output).toBeNull();
  });

  it('keeps the guidance within its cap', async () => {
    piece('long', ['task.closing'], 'y'.repeat(REASON_GUIDANCE_MAX));
    const out = await runHook('Stop', { cwd: base }, config({ handlers: { 'task.closing': () => ({ decision: 'block', reason: 'r' }) } }));
    expect(out.output.reason.length).toBeLessThan(REASON_GUIDANCE_MAX + 300);
    expect(out.output.reason).toMatch(/more practices? not shown/);
  });
});

describe('PreToolUse guidance', () => {
  it('appends the action.requested text pieces to the deny reason', async () => {
    const out = await runHook('PreToolUse', bash('gh pr merge 1'), config());
    const reason = out.output.hookSpecificOutput.permissionDecisionReason;
    expect(out.output.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(reason).toContain('gh pr merge');
    expect(reason).toContain("Merging is the human's call.");
    expect(count(reason, '## Practice: shared')).toBe(1);
  });

  it('adds nothing, and loads no pieces, on an allowed command', async () => {
    write('pack/bad.md', '---\nid: bad\nevents: [task.closing]\nsource: missing.md\n---\nOwn.\n');
    const out = await runHook('PreToolUse', bash('ls -la'), config());
    expect(out.output).toBeNull();
  });
});

describe('PostToolUse guidance for handled events', () => {
  it('adds the event text pieces beside the handler result', async () => {
    piece('scope-note', ['work.scoped'], 'Scope rule text.');
    const adapter = { mapEvents: (hookType) => (hookType === 'PostToolUse' ? [{ event: 'work.scoped', data: {} }] : []) };
    const out = await runHook('PostToolUse', bash('aidlc intent create'), config({ adapters: [adapter], handlers: { 'work.scoped': () => ({ decision: 'allow', additionalContext: 'Handler text.' }) } }));
    expect(context(out)).toBe('Handler text.\n\n## Practice: scope-note\n\nScope rule text.');
  });
});

describe('piece warnings', () => {
  it('shows a bad source once per distinct set, and again after it was fixed and broken', async () => {
    write('pack/bad.md', '---\nid: bad\nevents: [session.started]\nsource: missing.md\n---\nOwn.\n');
    const run = () => runHook('SessionStart', { cwd: base }, config());
    expect((await run()).output.systemMessage).toContain('piece "bad": source missing.md could not be read');
    expect((await run()).output.systemMessage).toBeUndefined();
    write('missing.md', 'Now here.\n');
    expect((await run()).output.systemMessage).toBeUndefined();
    rmSync(join(base, 'missing.md'));
    expect((await run()).output.systemMessage).toContain('missing.md');
  });
});

describe('project root without CLAUDE_PROJECT_DIR', () => {
  it('walks up from a submodule to the superproject, and stops at a repo or linked worktree', () => {
    mkdirSync(join(base, '.git'));
    write('sub/.git', 'gitdir: ../.git/modules/sub\n');
    write('sub/deep/x.txt', '');
    write('wt/.git', 'gitdir: C:/elsewhere/.git/worktrees/wt\n');
    expect(findProjectRoot(join(base, 'sub', 'deep'))).toBe(base);
    expect(findProjectRoot(join(base, 'wt'))).toBe(join(base, 'wt'));
    const plain = mkdtempSync(join(tmpdir(), 'bep-noroot-'));
    try {
      expect(findProjectRoot(plain)).toBe(plain);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it('resolves source: paths at the superproject when the hook runs from a submodule', async () => {
    mkdirSync(join(base, '.git'));
    write('sub/.git', 'gitdir: ../.git/modules/sub\n');
    write('docs/rules.md', '# Rules\n\nFrom the superproject.\n');
    write('pack/sourced.md', '---\nid: sourced\nevents: [session.started]\nsource: docs/rules.md\n---\n');
    const out = await runHook('SessionStart', { cwd: join(base, 'sub') }, { packs: [pack] });
    expect(context(out)).toContain('From the superproject.');
    expect(out.output.systemMessage).toBeUndefined();
  });
});
