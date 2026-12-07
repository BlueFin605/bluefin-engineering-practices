import { describe, expect, it } from 'vitest';
import { buildResponse, mergeResults, runHook } from './run.js';

describe('mergeResults', () => {
  it('allows when nothing blocks and concatenates contexts', () => {
    expect(mergeResults([{ decision: 'allow', additionalContext: 'a' }, { decision: 'allow' }, { decision: 'allow', additionalContext: 'b' }])).toEqual({
      decision: 'allow',
      additionalContext: 'a\n\nb',
    });
  });

  it('any block wins and reasons are joined', () => {
    const m = mergeResults([{ decision: 'allow' }, { decision: 'block', reason: 'r1' }, { decision: 'block', reason: 'r2' }]);
    expect(m).toEqual({ decision: 'block', reason: 'r1\n\nr2' });
  });
});

describe('buildResponse', () => {
  it('Stop: allow is silent, block is decision JSON', () => {
    expect(buildResponse('Stop', { decision: 'allow' })).toBeNull();
    expect(buildResponse('Stop', { decision: 'allow', additionalContext: 'x' })).toBeNull();
    expect(buildResponse('Stop', { decision: 'block', reason: 'no' })).toEqual({ decision: 'block', reason: 'no' });
  });

  it('PostToolUse: context goes in hookSpecificOutput', () => {
    expect(buildResponse('PostToolUse', { decision: 'allow', additionalContext: 'x' })).toEqual({
      hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'x' },
    });
  });
});

describe('runHook', () => {
  it('maps Stop to task.closing with stopHookActive and allows by default', async () => {
    let seen;
    const out = await runHook('Stop', { cwd: process.cwd(), stop_hook_active: true }, {
      handlers: { 'task.closing': ({ data }) => ((seen = data), { decision: 'allow' }) },
    });
    expect(seen).toEqual({ stopHookActive: true });
    expect(out).toEqual({ output: null, exitCode: 0 });
  });

  it('blocks Stop when the handler blocks', async () => {
    const out = await runHook('Stop', { cwd: process.cwd() }, { handlers: { 'task.closing': () => ({ decision: 'block', reason: 'not done' }) } });
    expect(out.output).toEqual({ decision: 'block', reason: 'not done' });
  });

  it('fails open when a handler throws', async () => {
    const out = await runHook('Stop', { cwd: process.cwd() }, { handlers: { 'task.closing': () => { throw new Error('boom'); } } });
    expect(out).toEqual({ output: null, exitCode: 0 });
  });

  it('fails open when an adapter cannot be loaded', async () => {
    const out = await runHook('Stop', { cwd: process.cwd() }, { adapters: ['/nonexistent/adapter.js'] });
    expect(out).toEqual({ output: null, exitCode: 0 });
  });
});
