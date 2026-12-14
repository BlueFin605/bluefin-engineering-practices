import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withFileLock } from '../state.js';
import { runningAgents, startAgent, stopAgent } from './agents.js';
import { sessionFileEntries } from './session-files.js';

vi.setConfig({ testTimeout: 60000 });

let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bep-lock-')).replace(/\\/g, '/');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const here = (f) => pathToFileURL(join(import.meta.dirname, f)).href;

/** Run a script in its own node process; resolves with the exit code. */
const child = (code) =>
  new Promise((resolve) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'ignore', windowsHide: true });
    p.on('exit', (c) => resolve(c));
  });

describe('withFileLock', () => {
  it('runs fn, returns its value and releases the lock', () => {
    expect(withFileLock(`${dir}/f.json`, () => 42)).toBe(42);
    expect(existsSync(`${dir}/f.json.lock`)).toBe(false);
  });

  it('releases the lock when fn throws', () => {
    expect(() => withFileLock(`${dir}/f.json`, () => { throw new Error('boom'); })).toThrow('boom');
    expect(existsSync(`${dir}/f.json.lock`)).toBe(false);
  });

  it('breaks a stale lock left by a crashed holder', () => {
    mkdirSync(`${dir}/f.json.lock`);
    const old = new Date(Date.now() - 60000);
    utimesSync(`${dir}/f.json.lock`, old, old);
    let ran = false;
    withFileLock(`${dir}/f.json`, () => { ran = true; }, { waitMs: 200 });
    expect(ran).toBe(true);
    expect(existsSync(`${dir}/f.json.lock`)).toBe(false);
  });

  it('fails open after a bounded wait on a live lock, and leaves the other holder lock alone', () => {
    mkdirSync(`${dir}/f.json.lock`);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const t0 = Date.now();
    let ran = false;
    withFileLock(`${dir}/f.json`, () => { ran = true; }, { waitMs: 150, staleMs: 60000 });
    err.mockRestore();
    expect(ran).toBe(true);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(existsSync(`${dir}/f.json.lock`)).toBe(true);
  });
});

describe('concurrent state updates', () => {
  const N = 6;
  const PER = 8;

  it('parallel processes registering subagents lose no start', async () => {
    const codes = await Promise.all(
      Array.from({ length: N }, (_, w) =>
        child(`import { startAgent } from ${JSON.stringify(here('agents.js'))};
for (let i = 0; i < ${PER}; i++) startAgent({ cwd: ${JSON.stringify(dir)}, stateDir: ${JSON.stringify(`${dir}/state`)} }, { session_id: 's1', agent_id: 'w${w}-' + i });`),
      ),
    );
    expect(codes).toEqual(Array(N).fill(0));
    expect(runningAgents({ cwd: dir, stateDir: `${dir}/state` }, 's1').size).toBe(N * PER);
  });

  it('a stop is not lost to concurrent starts', async () => {
    const ctx = { cwd: dir, stateDir: `${dir}/state` };
    for (let i = 0; i < 10; i += 1) startAgent(ctx, { session_id: 's1', agent_id: `old${i}` });
    const stopper = child(`import { stopAgent } from ${JSON.stringify(here('agents.js'))};
for (let i = 0; i < 10; i++) stopAgent({ cwd: ${JSON.stringify(dir)}, stateDir: ${JSON.stringify(`${dir}/state`)} }, { session_id: 's1', agent_id: 'old' + i });`);
    const starter = child(`import { startAgent } from ${JSON.stringify(here('agents.js'))};
for (let i = 0; i < 20; i++) startAgent({ cwd: ${JSON.stringify(dir)}, stateDir: ${JSON.stringify(`${dir}/state`)} }, { session_id: 's1', agent_id: 'new' + i });`);
    await Promise.all([stopper, starter]);
    const running = [...runningAgents(ctx, 's1')];
    expect(running.filter((id) => id.startsWith('old'))).toEqual([]);
    expect(running.filter((id) => id.startsWith('new')).length).toBe(20);
    stopAgent(ctx, { session_id: 's1', agent_id: 'new0' });
  });

  it('parallel processes recording edits lose none (session-files)', async () => {
    const codes = await Promise.all(
      Array.from({ length: N }, (_, w) =>
        child(`import { recordEdit } from ${JSON.stringify(here('session-files.js'))};
for (let i = 0; i < ${PER}; i++) recordEdit({ cwd: ${JSON.stringify(dir)}, stateDir: ${JSON.stringify(`${dir}/state`)} }, { session_id: 's1', cwd: ${JSON.stringify(dir)}, tool_name: 'Write', tool_input: { file_path: ${JSON.stringify(`${dir}/`)} + 'w${w}-' + i + '.js' }, agent_id: 'w${w}' });`),
      ),
    );
    expect(codes).toEqual(Array(N).fill(0));
    const entries = sessionFileEntries({ cwd: dir, stateDir: `${dir}/state`, payload: { session_id: 's1' } });
    expect(entries.length).toBe(N * PER);
    expect(entries.every((e) => typeof e.agentId === 'string')).toBe(true);
  });
});
