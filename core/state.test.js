import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { projectRoot, readJson, stateDirOf, writeJsonAtomic } from './state.js';

let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bep-state-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const errno = (code) => Object.assign(new Error(code), { code });

describe('readJson', () => {
  it('returns the fallback for a missing or corrupt file', () => {
    expect(readJson(join(dir, 'none.json'), { a: 1 })).toEqual({ a: 1 });
    writeFileSync(join(dir, 'bad.json'), '{"half":');
    expect(readJson(join(dir, 'bad.json'), {})).toEqual({});
  });
});

describe('writeJsonAtomic', () => {
  it('creates the directory, writes the JSON and leaves no temp file', () => {
    const file = join(dir, 'nested', 'x.json');
    writeJsonAtomic(file, { a: 1 });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ a: 1 });
    expect(readdirSync(join(dir, 'nested'))).toEqual(['x.json']);
  });

  it('never exposes a partial file: the target only changes by rename', () => {
    const file = join(dir, 'x.json');
    writeJsonAtomic(file, { v: 'old' });
    let seenDuringWrite;
    writeJsonAtomic(file, { v: 'new' }, {
      rename: (from, to) => {
        seenDuringWrite = readFileSync(to, 'utf8');
        renameSync(from, to);
      },
    });
    expect(JSON.parse(seenDuringWrite)).toEqual({ v: 'old' });
    expect(readJson(file, null)).toEqual({ v: 'new' });
  });

  it('retries a rename that fails with EPERM or EBUSY', () => {
    const file = join(dir, 'x.json');
    let calls = 0;
    writeJsonAtomic(file, { ok: true }, {
      rename: (from, to) => {
        calls += 1;
        if (calls < 3) throw errno(calls === 1 ? 'EPERM' : 'EBUSY');
        renameSync(from, to);
      },
    });
    expect(calls).toBe(3);
    expect(readJson(file, null)).toEqual({ ok: true });
  });

  it('throws other errors at once and cleans up the temp file', () => {
    const file = join(dir, 'x.json');
    let calls = 0;
    expect(() => writeJsonAtomic(file, {}, { rename: () => { calls += 1; throw errno('ENOSPC'); } })).toThrow('ENOSPC');
    expect(calls).toBe(1);
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe('projectRoot and stateDirOf', () => {
  it('prefer projectDir over cwd, and stateDir over both', () => {
    expect(projectRoot({ cwd: '/a/sub', projectDir: '/a' })).toBe('/a');
    expect(projectRoot({ cwd: '/a/sub' })).toBe('/a/sub');
    expect(stateDirOf({ cwd: '/a/sub', projectDir: '/a' })).toBe(join('/a', '.bep'));
    expect(stateDirOf({ cwd: '/a/sub', projectDir: '/a', stateDir: '/logs' })).toBe('/logs');
  });
});
