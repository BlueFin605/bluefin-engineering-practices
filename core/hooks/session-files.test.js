import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readJson, writeJsonAtomic } from '../state.js';
import { MAX_AGE_MS, MAX_FILES, diffSnapshot, editedPath, entriesOf, recordEdit, recordSnapshot, sessionFileEntries, sessionFiles, takeSnapshot, finalizeSession } from './session-files.js';

let dir;
let ctx;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bep-sf-')).replace(/\\/g, '/');
  ctx = { cwd: `${dir}/proj`, stateDir: `${dir}/state`, payload: { session_id: 's1' } };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const write = (file, extra = {}) => ({ session_id: 's1', cwd: `${dir}/proj`, hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: file }, ...extra });

describe('editedPath', () => {
  it('takes the file_path of Write, Edit and MultiEdit', () => {
    for (const tool of ['Write', 'Edit', 'MultiEdit']) {
      expect(editedPath({ tool_name: tool, cwd: '/p', tool_input: { file_path: `${dir}/p/a.ts` } })).toBe(`${dir}/p/a.ts`);
    }
  });
  it('normalises backslashes and resolves relative paths against cwd', () => {
    expect(editedPath({ tool_name: 'Edit', cwd: `${dir}/p`, tool_input: { file_path: 'src\\a.ts' } })).toBe(`${dir}/p/src/a.ts`);
  });
  it('ignores other tools and missing paths', () => {
    expect(editedPath({ tool_name: 'Bash', cwd: '/p', tool_input: { command: 'ls' } })).toBeUndefined();
    expect(editedPath({ tool_name: 'Write', cwd: '/p', tool_input: {} })).toBeUndefined();
  });
});

describe('recordEdit', () => {
  it('records the absolute path under the session id', () => {
    recordEdit(ctx, write(`${dir}/proj/src/a.ts`));
    expect(sessionFiles(ctx)).toEqual([`${dir}/proj/src/a.ts`]);
    expect(readJson(`${dir}/state/session-files.json`, {}).sessions.s1.files[`${dir}/proj/src/a.ts`]).toBeTruthy();
  });
  it('keeps sessions apart and de-duplicates', () => {
    recordEdit(ctx, write(`${dir}/proj/a.ts`));
    recordEdit(ctx, write(`${dir}/proj/a.ts`));
    recordEdit(ctx, write(`${dir}/proj/b.ts`, { session_id: 's2' }));
    expect(sessionFiles(ctx)).toEqual([`${dir}/proj/a.ts`]);
    expect(sessionFiles({ ...ctx, payload: { session_id: 's2' } })).toEqual([`${dir}/proj/b.ts`]);
  });
  it('records agent_id and agent_type when present', () => {
    recordEdit(ctx, write(`${dir}/proj/a.ts`, { agent_id: 'ag1', agent_type: 'Explore' }));
    recordEdit(ctx, write(`${dir}/proj/b.ts`));
    expect(sessionFileEntries(ctx)).toEqual([
      { file: `${dir}/proj/a.ts`, source: 'edit', agentId: 'ag1', agentType: 'Explore' },
      { file: `${dir}/proj/b.ts`, source: 'edit' },
    ]);
  });
  it('does nothing without a session id or a file edit', () => {
    recordEdit(ctx, write(`${dir}/proj/a.ts`, { session_id: undefined }));
    recordEdit(ctx, { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'ls' } });
    expect(sessionFiles(ctx)).toEqual([]);
  });
  it('drops sessions older than seven days and caps entries per session', () => {
    const now = Date.now();
    const files = {};
    for (let i = 0; i < MAX_FILES + 4; i += 1) files[`${dir}/proj/f${i}.ts`] = { source: 'edit' };
    writeJsonAtomic(`${dir}/state/session-files.json`, { sessions: { old: { updated: now - MAX_AGE_MS - 1, files: { '/x': { source: 'edit' } } }, s1: { updated: now, files } } });
    recordEdit(ctx, write(`${dir}/proj/f${MAX_FILES + 4}.ts`), now);
    const state = readJson(`${dir}/state/session-files.json`, {});
    expect(state.sessions.old).toBeUndefined();
    expect(sessionFiles(ctx)).toHaveLength(MAX_FILES);
    expect(sessionFiles(ctx)).toContain(`${dir}/proj/f${MAX_FILES + 4}.ts`);
  });
  it('survives a corrupt state file', () => {
    writeJsonAtomic(`${dir}/state/session-files.json`, 'garbage');
    recordEdit(ctx, write(`${dir}/proj/a.ts`));
    expect(sessionFiles(ctx)).toEqual([`${dir}/proj/a.ts`]);
  });
});

describe('snapshot diff', () => {
  it('diffSnapshot returns paths dirty now but not in the baseline', () => {
    expect(diffSnapshot(['/a', '/b'], ['/b', '/c', '/d'])).toEqual(['/c', '/d']);
    expect(diffSnapshot([], ['/z'])).toEqual(['/z']);
  });
  it('takeSnapshot lists absolute dirty paths across all scanned repos', () => {
    const scans = [
      { root: `${dir}/top`, files: ['a.ts'] },
      { root: `${dir}/top/sub`, files: ['b.ts', 'c\\d.ts'] },
    ];
    expect(takeSnapshot(scans)).toEqual([`${dir}/top/a.ts`, `${dir}/top/sub/b.ts`, `${dir}/top/sub/c/d.ts`]);
  });
  it('records the baseline once, at the first event only', () => {
    recordSnapshot(ctx, ['/a']);
    recordSnapshot(ctx, ['/a', '/later']);
    expect(readJson(`${dir}/state/session-files.json`, {}).sessions.s1.baseline).toEqual(['/a']);
  });
  it('finalizeSession adds files dirty now but not in the baseline, keeping edit attribution', () => {
    recordEdit(ctx, write(`${dir}/p/edited.ts`, { agent_id: 'ag1' }));
    recordSnapshot(ctx, [`${dir}/p/preexisting.ts`]);
    finalizeSession(ctx, [`${dir}/p/preexisting.ts`, `${dir}/p/formatted.ts`, `${dir}/p/edited.ts`]);
    expect(sessionFileEntries(ctx)).toEqual([
      { file: `${dir}/p/edited.ts`, source: 'edit', agentId: 'ag1' },
      { file: `${dir}/p/formatted.ts`, source: 'bash' },
    ]);
  });
  it('finalizeSession without a baseline adds nothing', () => {
    finalizeSession(ctx, [`${dir}/p/x.ts`]);
    expect(sessionFiles(ctx)).toEqual([]);
  });
  it('a bash-attributed file later edited by Write becomes an edit', () => {
    recordSnapshot(ctx, []);
    finalizeSession(ctx, [`${dir}/p/x.ts`]);
    recordEdit(ctx, write(`${dir}/p/x.ts`));
    expect(sessionFileEntries(ctx)).toEqual([{ file: `${dir}/p/x.ts`, source: 'edit' }]);
  });
});

describe('sessionFiles', () => {
  it('accepts an explicit session id and returns sorted paths', () => {
    recordEdit(ctx, write(`${dir}/p/b.ts`));
    recordEdit(ctx, write(`${dir}/p/a.ts`));
    expect(sessionFiles({ stateDir: ctx.stateDir, cwd: '/x' }, 's1')).toEqual([`${dir}/p/a.ts`, `${dir}/p/b.ts`]);
  });
  it('is empty for an unknown session', () => {
    expect(sessionFiles(ctx, 'nope')).toEqual([]);
  });
  it('entriesOf tolerates missing data', () => {
    expect(entriesOf(undefined)).toEqual([]);
  });
});
