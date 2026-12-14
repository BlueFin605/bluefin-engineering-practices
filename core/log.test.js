import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendLog, branchOf, FINDING_MESSAGE_MAX, FINDINGS_MAX, logFindings, repoFromSlug, repoName, repoOf, truncate } from './log.js';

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

/** A main checkout `<name>` with its `.git` directory, and a linked worktree `<wt>` pointing back at it. */
function worktreeOf(name, wt) {
  const main = join(root, name);
  mkdirSync(join(main, '.git', 'worktrees', wt), { recursive: true });
  writeFileSync(join(main, '.git', 'worktrees', wt, 'commondir'), '../..\n');
  const dir = join(root, wt);
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, '.git'), `gitdir: ${join(main, '.git', 'worktrees', wt)}\n`);
  return dir;
}

describe('repoOf', () => {
  it('resolves a linked worktree to the main working tree, not the worktree folder', () => {
    const wt = worktreeOf('widgets', 'fix-widgets');
    expect(repoOf(join(wt, 'src'))).toBe('widgets');
    expect(repoName(join(wt, 'src'))).toBe('widgets');
  });

  it('resolves a submodule worktree to the origin remote name', () => {
    const common = join(root, 'super', '.git', 'modules', 'lib');
    mkdirSync(join(common, 'worktrees', 'lib-wt'), { recursive: true });
    writeFileSync(join(common, 'config'), '[core]\n\tbare = false\n[remote "origin"]\n\turl = git@example.com:acme/lib.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n');
    writeFileSync(join(common, 'worktrees', 'lib-wt', 'commondir'), '../..');
    mkdirSync(join(root, 'lib-wt'));
    writeFileSync(join(root, 'lib-wt', '.git'), `gitdir: ${join(common, 'worktrees', 'lib-wt')}`);
    expect(repoOf(join(root, 'lib-wt'))).toBe('lib');
  });

  it('keeps a plain submodule checkout under its own name and takes a file that does not exist', () => {
    mkdirSync(join(root, 'sub', 'a'), { recursive: true });
    writeFileSync(join(root, 'sub', '.git'), 'gitdir: ../elsewhere/.git/modules/sub');
    expect(repoOf(join(root, 'sub', 'a', 'new-file.ts'))).toBe('sub');
  });

  it('is null outside any repo', () => {
    mkdirSync(join(root, 'plain'));
    expect(repoOf(join(root, 'plain'))).toBeNull();
  });
});

describe('repoFromSlug', () => {
  it('takes the repo part of owner/name', () => {
    expect(repoFromSlug('acme/widgets')).toBe('widgets');
    expect(repoFromSlug('widgets')).toBeUndefined();
  });
});

describe('branchOf', () => {
  it('reads HEAD of a plain checkout from a subdirectory', () => {
    mkdirSync(join(root, 'r', '.git'), { recursive: true });
    mkdirSync(join(root, 'r', 'src'));
    writeFileSync(join(root, 'r', '.git', 'HEAD'), 'ref: refs/heads/feature/x\n');
    expect(branchOf(join(root, 'r', 'src'))).toBe('feature/x');
  });

  it('follows a linked worktree to its own HEAD, and is undefined when detached or outside a repo', () => {
    const dir = worktreeOf('main-repo', 'wt1');
    writeFileSync(join(root, 'main-repo', '.git', 'worktrees', 'wt1', 'HEAD'), 'ref: refs/heads/fix/y\n');
    expect(branchOf(dir)).toBe('fix/y');
    writeFileSync(join(root, 'main-repo', '.git', 'worktrees', 'wt1', 'HEAD'), '0123456789abcdef\n');
    expect(branchOf(dir)).toBeUndefined();
    expect(branchOf(join(root, 'nowhere'))).toBeUndefined();
  });
});

describe('reason and finding caps', () => {
  it('truncate cuts to the limit with an ellipsis and leaves short text alone', () => {
    expect(truncate('abc', 5)).toBe('abc');
    expect(truncate('abcdef', 5)).toBe('abcd\u2026');
  });

  it('logFindings keeps at most 5 findings and cuts long messages', () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ item: `i${i}`, message: 'x'.repeat(500) }));
    const out = logFindings(many);
    expect(out).toHaveLength(FINDINGS_MAX);
    expect(out[0].message).toHaveLength(FINDING_MESSAGE_MAX);
  });
});
