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

describe('parseConfig string and number options', () => {
  it('reads escalateTo, prDiffLimit, humanOwner and humanLabel', () => {
    expect(withFile({ escalateTo: 'the lead', prDiffLimit: 5000, humanOwner: 'Pat', humanLabel: 'needs-human' })).toMatchObject({
      escalateTo: 'the lead', prDiffLimit: 5000, humanOwner: 'Pat', humanLabel: 'needs-human',
    });
  });

  it('leaves them undefined when missing or invalid', () => {
    expect(withFile({})).toMatchObject({ escalateTo: undefined, prDiffLimit: undefined, humanOwner: undefined, humanLabel: undefined });
    expect(withFile({ escalateTo: 5, prDiffLimit: 'x', humanOwner: '', humanLabel: ['a'] })).toMatchObject({
      escalateTo: undefined, prDiffLimit: undefined, humanOwner: undefined, humanLabel: undefined,
    });
  });
});
