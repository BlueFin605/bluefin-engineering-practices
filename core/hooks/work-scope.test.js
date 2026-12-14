import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildResponse, runHook } from './run.js';
import { submoduleNames, unscopedSubmodules, workScoped } from './work-scope.js';

let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bep-scope-'));
  writeFileSync(join(dir, '.gitmodules'), '[submodule "alpha-app"]\n\tpath = alpha-app\n\turl = x\n[submodule "beta-app"]\n\tpath = beta-app\n\turl = y\n');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const scoped = (repos, description) => workScoped({ event: 'work.scoped', data: { repos, description }, payload: {}, cwd: dir, projectDir: dir });

describe('submodule names', () => {
  it('reads names from .gitmodules, none when absent', () => {
    expect(submoduleNames(dir)).toEqual(['alpha-app', 'beta-app']);
    expect(submoduleNames(join(dir, 'nowhere'))).toEqual([]);
  });
  it('matches whole words only, case-insensitively', () => {
    expect(unscopedSubmodules('Fix Beta-App login', [], ['beta-app'])).toEqual(['beta-app']);
    expect(unscopedSubmodules('the beta-app-extras module', [], ['beta-app'])).toEqual([]);
  });
});

describe('work.scoped handler', () => {
  it('warns when the description names a submodule outside the scope', () => {
    const r = scoped(['alpha-app'], 'Add dark mode to beta-app (branch feature/x)');
    expect(r.decision).toBe('allow');
    expect(r.additionalContext).toMatch(/scoped to: alpha-app/);
    expect(r.additionalContext).toMatch(/names beta-app/);
    expect(r.additionalContext).toMatch(/Confirm the target repo with the human/);
  });
  it('warns when no repos are recorded', () => {
    expect(scoped([], 'Change beta-app').additionalContext).toMatch(/none recorded/);
  });
  it('is silent when the named submodule is in scope, or none is named', () => {
    expect(scoped(['beta-app'], 'Add dark mode to beta-app').additionalContext).toBeUndefined();
    expect(scoped(['alpha-app'], 'Add dark mode to the settings page').additionalContext).toBeUndefined();
    expect(scoped(['alpha-app', 'beta-app'], 'Sync alpha-app with beta-app').additionalContext).toBeUndefined();
  });
  it('is silent without a .gitmodules', () => {
    rmSync(join(dir, '.gitmodules'));
    expect(scoped(['alpha-app'], 'Change beta-app').additionalContext).toBeUndefined();
  });
  it('flows through runHook as additionalContext and a logged contextChars', async () => {
    const adapter = { mapEvents: (hook) => (hook === 'PostToolUse' ? [{ event: 'work.scoped', data: { repos: ['alpha-app'], description: 'Change beta-app' } }] : []) };
    mkdirSync(join(dir, '.bep'));
    const log = join(dir, '.bep', 'log.jsonl');
    const out = await runHook('PostToolUse', { cwd: dir, tool_name: 'Bash', tool_input: {} }, { adapters: [adapter], projectDir: dir, log });
    expect(out.output.hookSpecificOutput.additionalContext).toMatch(/names beta-app/);
    expect(buildResponse('PostToolUse', { decision: 'allow' })).toBeNull();
  });
});
