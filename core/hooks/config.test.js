import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseConfig } from './config.js';

let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bep-config-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const withFile = (obj) => {
  writeFileSync(join(dir, 'bep.json'), JSON.stringify(obj));
  return parseConfig([], { BEP_CONFIG: 'bep.json' }, dir);
};

describe('parseConfig time limits', () => {
  it('reads checkTimeoutMs, reviewTimeoutMs and deadlineMs from BEP_CONFIG', () => {
    expect(withFile({ checkTimeoutMs: 60000, reviewTimeoutMs: 90000, deadlineMs: 200000 })).toMatchObject({
      checkTimeoutMs: 60000, reviewTimeoutMs: 90000, deadlineMs: 200000,
    });
  });

  it('leaves them undefined (defaults apply) when missing or not positive integers', () => {
    expect(withFile({ checkTimeoutMs: -1, reviewTimeoutMs: '5', deadlineMs: 1.5 })).toMatchObject({
      checkTimeoutMs: undefined, reviewTimeoutMs: undefined, deadlineMs: undefined,
    });
  });
});

describe('parseConfig projectDir', () => {
  it('comes from CLAUDE_PROJECT_DIR when set', () => {
    expect(parseConfig([], { CLAUDE_PROJECT_DIR: dir }, dir).projectDir).toBe(resolve(dir));
    expect(parseConfig([], {}, dir).projectDir).toBeUndefined();
  });
});
