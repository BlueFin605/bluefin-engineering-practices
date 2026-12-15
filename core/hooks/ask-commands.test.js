import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { askCommands } from './config.js';
import { buildResponse, mergeResults, runHook } from './run.js';

const CWD = resolve('/work/repo');
const ASK = ['cdk deploy', 'aws s3 rm', 'deploy-infra.ps1', './deploy-infra.ps1', 'pwsh -File deploy-infra.ps1'];
const pre = (command, tool = 'Bash') => ({ hook_event_name: 'PreToolUse', tool_name: tool, cwd: CWD, tool_input: { command } });
const run = (command, config = {}, tool = 'Bash') => runHook('PreToolUse', pre(command, tool), { log: undefined, projectDir: CWD, sleep: () => {}, askCommands: ASK, ...config });
const decisionOf = (r) => r.output?.hookSpecificOutput?.permissionDecision;
const reasonOf = (r) => r.output?.hookSpecificOutput?.permissionDecisionReason;

describe('mergeResults with ask', () => {
  it('orders deny over ask over allow', () => {
    expect(mergeResults([{ decision: 'allow' }, { decision: 'ask', reason: 'a' }]).decision).toBe('ask');
    expect(mergeResults([{ decision: 'ask', reason: 'a' }, { decision: 'block', reason: 'b' }])).toEqual({ decision: 'block', reason: 'b' });
    expect(mergeResults([{ decision: 'allow' }]).decision).toBe('allow');
  });
  it('joins the reasons of several asks', () => {
    expect(mergeResults([{ decision: 'ask', reason: 'one' }, { decision: 'ask', reason: 'two' }])).toEqual({ decision: 'ask', reason: 'one\n\ntwo' });
  });
  it('maps ask to permissionDecision ask on PreToolUse only', () => {
    expect(buildResponse('PreToolUse', { decision: 'ask', reason: 'r' })).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: 'r' } });
    expect(buildResponse('Stop', { decision: 'ask', reason: 'r' })).toBeNull();
  });
});

describe('askCommands config', () => {
  it('has no defaults and reads a list of prefixes', () => {
    expect(askCommands({})).toEqual([]);
    expect(askCommands({ askCommands: ['  cdk  deploy '] })).toEqual([['cdk', 'deploy']]);
  });
});

describe('askCommands matching', () => {
  it.each([
    'cdk deploy MyStack',
    'aws s3 rm s3://b --recursive',
    'cd infra && cdk deploy',
    'env AWS_PROFILE=x cdk deploy',
    'sudo cdk deploy',
    'bash -c "cdk deploy"',
    'echo $(cdk deploy)',
    './deploy-infra.ps1',
    'pwsh -File deploy-infra.ps1',
  ])('asks for %s', async (command) => {
    const r = await run(command);
    expect(decisionOf(r)).toBe('ask');
    expect(reasonOf(r)).toMatch(/needs your approval \(askCommands\)/);
  });
  it('names the matched pattern', async () => {
    expect(reasonOf(await run('cdk deploy X'))).toBe('cdk deploy needs your approval (askCommands)');
  });
  it('asks through PowerShell', async () => {
    for (const c of ['cdk deploy', '& cdk deploy', 'echo hi; cdk deploy', '$r = cdk deploy', '.\\deploy-infra.ps1', 'pwsh -File deploy-infra.ps1']) {
      expect(decisionOf(await run(c, {}, 'PowerShell'))).toBe('ask');
    }
  });
  it('allows a command that matches nothing', async () => {
    for (const c of ['cdk diff', 'aws s3 ls', 'echo "cdk deploy"', 'npm test']) expect((await run(c)).output).toBeNull();
  });
  it('allows everything when askCommands is not configured', async () => {
    expect((await run('cdk deploy', { askCommands: undefined })).output).toBeNull();
  });
  it('lets a human-only deny win over an ask in the same command line', async () => {
    const r = await run('cdk deploy && gh pr merge 5');
    expect(decisionOf(r)).toBe('deny');
  });
  it('lets a configured human-only match win over an ask', async () => {
    expect(decisionOf(await run('cdk deploy', { humanOnlyCommands: ['cdk deploy'] }))).toBe('deny');
  });
  it('logs the ask decision with its reason', async () => {
    const lines = [];
    const { mkdtempSync, readFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const log = join(mkdtempSync(join(tmpdir(), 'bep-ask-')), 'log.jsonl');
    await run('cdk deploy', { log });
    lines.push(...readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)));
    expect(lines[0]).toMatchObject({ event: 'action.requested', decision: 'ask', reason: 'cdk deploy needs your approval (askCommands)' });
  });
});
