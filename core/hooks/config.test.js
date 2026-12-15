import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_PR_SIZE_EXCLUDE } from '../gates/pr-size.js';
import { askCommands, DEFAULT_PROTECTED_BRANCHES, DEFAULT_STATUSES, humanOnlyCommands, parseConfig, prSizeSettings, protectedBranches, statusNames, trailerKey } from './config.js';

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

describe('parseConfig statuses and protectedBranches', () => {
  it('has no overrides and no warnings when the keys are absent', () => {
    const c = withFile({});
    expect(c.statuses).toBeUndefined();
    expect(c.protectedBranches).toBeUndefined();
    expect(c.configWarnings).toEqual([]);
    expect(statusNames(c)).toEqual({ backlog: 'Backlog', ready: 'Ready', waitingForHuman: 'Waiting for Action' });
    expect(protectedBranches(c)).toEqual(['master', 'main']);
  });

  it('exposes the defaults', () => {
    expect(DEFAULT_STATUSES).toEqual({ backlog: 'Backlog', ready: 'Ready', waitingForHuman: 'Waiting for Action' });
    expect(DEFAULT_PROTECTED_BRANCHES).toEqual(['master', 'main']);
  });

  it('honours custom values, merging statuses over the defaults', () => {
    const c = withFile({ statuses: { ready: 'To Do', waitingForHuman: 'Blocked' }, protectedBranches: ['trunk', 'release'] });
    expect(c.configWarnings).toEqual([]);
    expect(statusNames(c)).toEqual({ backlog: 'Backlog', ready: 'To Do', waitingForHuman: 'Blocked' });
    expect(protectedBranches(c)).toEqual(['trunk', 'release']);
  });

  it('fails open with a warning on bad values, keeping the defaults', () => {
    const c = withFile({ statuses: { backlog: 5, ready: '', waitingForHuman: 'Hold' }, protectedBranches: ['ok', 3] });
    expect(c.configWarnings).toHaveLength(3);
    expect(c.configWarnings.join(' ')).toContain('statuses.backlog');
    expect(c.configWarnings.join(' ')).toContain('statuses.ready');
    expect(c.configWarnings.join(' ')).toContain('protectedBranches');
    expect(statusNames(c)).toEqual({ backlog: 'Backlog', ready: 'Ready', waitingForHuman: 'Hold' });
    expect(protectedBranches(c)).toEqual(['master', 'main']);
  });

  it('warns when statuses is not an object or protectedBranches is empty or not a list', () => {
    expect(withFile({ statuses: 'x' }).configWarnings).toHaveLength(1);
    expect(withFile({ protectedBranches: 'main' }).configWarnings).toHaveLength(1);
    expect(withFile({ protectedBranches: [] }).configWarnings).toHaveLength(1);
  });
});

describe('parseConfig humanOnlyCommands', () => {
  it('is absent by default and keeps the built-in commands', () => {
    const c = withFile({});
    expect(c.humanOnlyCommands).toBeUndefined();
    expect(humanOnlyCommands(c)).toEqual([['gh', 'pr', 'merge'], ['gh', 'workflow', 'run'], ['gh', 'run', 'rerun']]);
  });
  it('extends the built-in commands with a valid list', () => {
    const c = withFile({ humanOnlyCommands: ['npm run deploy'] });
    expect(c.configWarnings).toEqual([]);
    expect(humanOnlyCommands(c)).toContainEqual(['npm', 'run', 'deploy']);
  });
  it('fails open with a warning on a bad value', () => {
    for (const bad of ['npm run deploy', ['ok', 3], [''], { a: 1 }]) {
      const c = withFile({ humanOnlyCommands: bad });
      expect(c.configWarnings.join(' ')).toContain('humanOnlyCommands');
      expect(humanOnlyCommands(c)).toHaveLength(3);
    }
  });
});

describe('parseConfig trailerKey', () => {
  it('defaults to Kanban', () => {
    const c = withFile({});
    expect(c.trailerKey).toBeUndefined();
    expect(trailerKey(c)).toBe('Kanban');
  });
  it('takes a valid key', () => {
    const c = withFile({ trailerKey: 'Ticket' });
    expect(c.configWarnings).toEqual([]);
    expect(trailerKey(c)).toBe('Ticket');
  });
  it('warns and keeps the default on a bad value', () => {
    for (const bad of ['', 'two words', 'a:b', 5, ['x']]) {
      const c = withFile({ trailerKey: bad });
      expect(c.configWarnings.join(' ')).toContain('trailerKey');
      expect(trailerKey(c)).toBe('Kanban');
    }
  });
});

describe('parseConfig prSize', () => {
  it('reads limit, exclude and exceptionLabel, defaulting what is missing', () => {
    expect(prSizeSettings(withFile({}))).toEqual({ limit: 400, exclude: [...DEFAULT_PR_SIZE_EXCLUDE], exceptionLabel: 'size-exception' });
    const c = withFile({ prSize: { limit: 250, exclude: ['gen/**'], exceptionLabel: 'big-ok' } });
    expect(prSizeSettings(c)).toEqual({ limit: 250, exclude: ['gen/**'], exceptionLabel: 'big-ok' });
    expect(c.configWarnings).toEqual([]);
  });

  it('ignores bad values with a warning', () => {
    const c = withFile({ prSize: { limit: 0, exclude: [1], exceptionLabel: '' } });
    expect(prSizeSettings(c)).toEqual({ limit: 400, exclude: [...DEFAULT_PR_SIZE_EXCLUDE], exceptionLabel: 'size-exception' });
    expect(c.configWarnings).toHaveLength(3);
    expect(withFile({ prSize: 'x' }).configWarnings).toHaveLength(1);
  });
});

describe('parseConfig askCommands', () => {
  it('is absent by default, with no built-in commands', () => {
    const c = withFile({});
    expect(c.askCommands).toBeUndefined();
    expect(askCommands(c)).toEqual([]);
  });
  it('reads a valid list', () => {
    const c = withFile({ askCommands: ['cdk deploy'] });
    expect(c.configWarnings).toEqual([]);
    expect(askCommands(c)).toEqual([['cdk', 'deploy']]);
  });
  it('is ignored with a warning on a bad value', () => {
    for (const bad of ['cdk deploy', ['ok', 3], [''], { a: 1 }]) {
      const c = withFile({ askCommands: bad });
      expect(c.configWarnings.join(' ')).toContain('askCommands');
      expect(askCommands(c)).toEqual([]);
    }
  });
});
