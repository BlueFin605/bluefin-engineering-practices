import { describe, expect, it, vi } from 'vitest';
import { execWithRetry, isTransient } from './retry.js';

describe('isTransient', () => {
  it.each(['spawnSync gh ETIMEDOUT', 'dial tcp 1.2.3.4:443: did not properly respond', 'read: connection reset by peer', 'ECONNRESET'])('treats "%s" as transient', (m) => {
    expect(isTransient(new Error(m))).toBe(true);
  });
  it('does not retry real answers', () => {
    expect(isTransient(new Error('gh: not logged in'))).toBe(false);
    expect(isTransient(new Error('no pull requests found for branch'))).toBe(false);
  });
  it('reads stderr and code too', () => {
    expect(isTransient(Object.assign(new Error('Command failed'), { stderr: 'dial tcp: i/o timeout' }))).toBe(true);
    expect(isTransient(Object.assign(new Error('x'), { code: 'ETIMEDOUT' }))).toBe(true);
  });
});

describe('execWithRetry', () => {
  it('passes the per-call timeout and returns on first success', () => {
    const exec = vi.fn(() => 'ok');
    expect(execWithRetry(exec, 'gh', ['a'], '/x')).toBe('ok');
    expect(exec).toHaveBeenCalledWith('gh', ['a'], { cwd: '/x', timeout: 10_000 });
  });

  it('retries with backoff then succeeds, without really sleeping', () => {
    const sleep = vi.fn();
    const exec = vi.fn().mockImplementationOnce(() => { throw new Error('ETIMEDOUT'); }).mockReturnValue('ok');
    expect(execWithRetry(exec, 'gh', [], '/x', { sleep })).toBe('ok');
    expect(sleep).toHaveBeenCalledWith(1000);
  });

  it('gives up after 3 attempts', () => {
    const exec = vi.fn(() => { throw new Error('ETIMEDOUT'); });
    expect(() => execWithRetry(exec, 'gh', [], '/x', { sleep: () => {} })).toThrow('ETIMEDOUT');
    expect(exec).toHaveBeenCalledTimes(3);
  });

  it('does not retry when the deadline cannot cover another attempt', () => {
    const exec = vi.fn(() => { throw new Error('ETIMEDOUT'); });
    expect(() => execWithRetry(exec, 'gh', [], '/x', { sleep: () => {}, deadline: Date.now() + 10_500 })).toThrow();
    expect(exec).toHaveBeenCalledTimes(1);
  });
});
