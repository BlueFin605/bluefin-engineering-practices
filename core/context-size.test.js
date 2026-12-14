import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { estimateTokens, expandPaths, formatTable, frontmatterDescription, measure, parseArgv } from './context-size.js';

let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bep-size-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('context-size', () => {
  it('estimates chars / 4 rounded up', () => {
    expect(estimateTokens('abcde')).toBe(2);
    expect(estimateTokens('')).toBe(0);
  });

  it('extracts name and description from frontmatter', () => {
    expect(frontmatterDescription('---\nname: a\ndescription: does b\n---\nbody')).toBe('a: does b');
    expect(frontmatterDescription('no frontmatter')).toBe('');
  });

  it('parses groups and flags', () => {
    const { flags, groups } = parseArgv(['--follow-imports', '--group', 'one', 'a.md', '--group', 'two', 'b.md', 'c.md']);
    expect(flags.followImports).toBe(true);
    expect(groups).toEqual([{ label: 'one', patterns: ['a.md'] }, { label: 'two', patterns: ['b.md', 'c.md'] }]);
  });

  it('expands globs and keeps plain paths', () => {
    writeFileSync(join(dir, 'a.md'), 'x');
    writeFileSync(join(dir, 'b.md'), 'y');
    expect(expandPaths(['*.md'], dir)).toEqual([join(dir, 'a.md'), join(dir, 'b.md')]);
    expect(expandPaths(['z.md'], dir)).toEqual([join(dir, 'z.md')]);
  });

  it('follows @ imports once each, reports missing ones, and sums per group', async () => {
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'root.md'), 'root\n@sub/child.md\n@sub/child.md\n@gone.md\n');
    writeFileSync(join(dir, 'sub', 'child.md'), '12345678');
    const r = await measure(['--follow-imports', '--group', 'g', 'root.md'], { cwd: dir, env: {} });
    expect(r.method).toContain('characters / 4');
    expect(r.groups[0].files.map((f) => !!f.missing)).toEqual([false, false, true]);
    expect(r.groups[0].tokens).toBe(estimateTokens('root\n@sub/child.md\n@sub/child.md\n@gone.md\n') + 2);
    expect(formatTable(r)).toContain('(missing)');
  });

  it('resolves an import against --import-root when it is not beside the file', async () => {
    mkdirSync(join(dir, 'a', 'rules'), { recursive: true });
    writeFileSync(join(dir, 'a', 'top.md'), '@a/rules/r.md\n');
    writeFileSync(join(dir, 'a', 'rules', 'r.md'), 'rule');
    const r = await measure(['--follow-imports', '--import-root', dir, 'a/top.md'], { cwd: dir, env: {} });
    expect(r.groups[0].files.map((f) => !!f.missing)).toEqual([false, false]);
  });

  it('counts only descriptions with --description-only', async () => {
    writeFileSync(join(dir, 's.md'), '---\nname: s\ndescription: short\n---\n' + 'x'.repeat(1000));
    const r = await measure(['--description-only', 's.md'], { cwd: dir, env: {} });
    expect(r.chars).toBe(8);
  });

  it('uses the token counting API when a key is set', async () => {
    writeFileSync(join(dir, 'a.md'), 'hello');
    const calls = [];
    const fetch = async (url, init) => {
      calls.push({ url, key: init.headers['x-api-key'] });
      return { ok: true, json: async () => ({ input_tokens: 7 }) };
    };
    const r = await measure(['a.md'], { cwd: dir, env: { ANTHROPIC_API_KEY: 'k' }, fetch });
    expect(r.tokens).toBe(7);
    expect(r.method).toContain('count_tokens');
    expect(calls[0].url).toContain('count_tokens');
  });

  it('rejects when no paths are given', async () => {
    await expect(measure([], { cwd: dir, env: {} })).rejects.toThrow('no paths');
  });
});
