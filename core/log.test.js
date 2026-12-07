import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendLog, repoName } from './log.js';

let root;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'bep-log-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('appendLog', () => {
  it('appends JSONL lines, creating the parent dir and adding ts', () => {
    const file = join(root, 'a', 'b', 'events.jsonl');
    appendLog(file, { event: 'task.closing', repo: 'r', checks: [], decision: 'allow', durationMs: 3 });
    appendLog(file, { event: 'x', repo: 'r', checks: [], decision: 'block', durationMs: 1, escalation: 'e' });
    const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ event: 'task.closing', repo: 'r', checks: [], decision: 'allow', durationMs: 3 });
    expect(Number.isNaN(Date.parse(lines[0].ts))).toBe(false);
    expect(lines[1].escalation).toBe('e');
  });

  it('is a no-op without a file', () => {
    expect(() => appendLog(undefined, { event: 'x', repo: 'r', checks: [], decision: 'allow', durationMs: 0 })).not.toThrow();
  });
});

describe('repoName', () => {
  it('uses the nearest ancestor with .git, including a .git file', () => {
    mkdirSync(join(root, 'proj', 'sub', 'deep'), { recursive: true });
    writeFileSync(join(root, 'proj', '.git'), 'gitdir: elsewhere');
    expect(repoName(join(root, 'proj', 'sub', 'deep'))).toBe('proj');
  });

  it('falls back to the cwd basename outside a repo', () => {
    mkdirSync(join(root, 'plain'));
    expect(existsSync(join(root, '.git'))).toBe(false);
    expect(repoName(join(root, 'plain'))).toBe('plain');
  });
});
