import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadPieces, parsePiece, renderContext, selectPieces } from './index.js';

let root;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pieces-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(dir, name, text) {
  const d = join(root, dir);
  mkdirSync(d, { recursive: true });
  const f = join(d, name);
  writeFileSync(f, text);
  return f;
}
const piece = (fm, body = 'Guidance.') => `---\n${fm}\n---\n${body}\n`;

describe('parsePiece / loadPieces', () => {
  it('skips markdown files without frontmatter (README)', () => {
    write('pack', 'README.md', '# Pack\n\nNot a piece.\n');
    write('pack', 'a.md', piece('id: a\nevents: [task.closing]'));
    expect(loadPieces([join(root, 'pack')]).map((p) => p.id)).toEqual(['a']);
  });

  it('still throws for a file with invalid frontmatter', () => {
    const f = write('pack', 'bad.md', '---\nid: x\n---\nbody\n');
    expect(() => loadPieces([join(root, 'pack')])).toThrow(f);
  });

  it('parses frontmatter, body and optional check', () => {
    const f = write('pack', 'a.md', piece('id: a\nevents: [task.closing]\npaths: ["**/*.ts"]\ncheck: npm run lint', 'Hello'));
    const [p] = loadPieces([join(root, 'pack')]);
    expect(p).toEqual({ id: 'a', events: ['task.closing'], paths: ['**/*.ts'], check: 'npm run lint', body: 'Hello', file: f });
  });

  it('defaults paths to [] and check to undefined', () => {
    write('pack', 'a.md', piece('id: a\nevents: [plan.drafted]'));
    const [p] = loadPieces([join(root, 'pack')]);
    expect(p.paths).toEqual([]);
    expect(p.check).toBeUndefined();
  });

  it('loads from multiple dirs in order (pack + profile), skips missing dirs', () => {
    write('pack', 'a.md', piece('id: a\nevents: [x]'));
    write('profile/sub', 'b.md', piece('id: b\nevents: [x]'));
    const ps = loadPieces([join(root, 'pack'), join(root, 'nope'), join(root, 'profile')]);
    expect(ps.map((p) => p.id)).toEqual(['a', 'b']);
  });

  it('throws on duplicate ids across dirs', () => {
    write('pack', 'a.md', piece('id: a\nevents: [x]'));
    write('profile', 'a2.md', piece('id: a\nevents: [x]'));
    expect(() => loadPieces([join(root, 'pack'), join(root, 'profile')])).toThrow(/Duplicate piece id "a"/);
  });

  it.each([
    ['unterminated', '---\nid: a\nevents: [x]\n'],
    ['bad yaml', piece('id: [unclosed')],
    ['missing id', piece('events: [x]')],
    ['missing events', piece('id: a')],
    ['empty events', piece('id: a\nevents: []')],
    ['paths not a list', piece('id: a\nevents: [x]\npaths: "*.ts"')],
    ['check not a string', piece('id: a\nevents: [x]\ncheck: 5')],
  ])('malformed (%s) throws an error naming the file', (_n, text) => {
    const f = write('pack', 'bad.md', text);
    expect(() => loadPieces([join(root, 'pack')])).toThrow(f);
  });

  it('parsePiece names the supplied file', () => {
    expect(() => parsePiece('nope', 'x/y.md')).toThrow(/x\/y\.md/);
  });
});

describe('selectPieces', () => {
  const mk = (id, events, paths = []) => ({ id, events, paths, check: undefined, body: id, file: id });
  const pieces = [
    mk('ts', ['task.closing'], ['**/*.ts', '**/*.html']),
    mk('any', ['task.closing']),
    mk('plan', ['plan.drafted']),
    mk('docs', ['task.closing'], ['docs/**']),
  ];
  const ids = (r) => r.map((p) => p.id);

  it('matches by event', () => {
    expect(ids(selectPieces(pieces, { event: 'plan.drafted', changedFiles: ['a.ts'] }))).toEqual(['plan']);
  });

  it('matches by path glob', () => {
    expect(ids(selectPieces(pieces, { event: 'task.closing', changedFiles: ['src/app/a.ts'] }))).toEqual(['ts', 'any']);
  });

  it('pieces without paths match regardless of changed files', () => {
    expect(ids(selectPieces(pieces, { event: 'task.closing', changedFiles: [] }))).toEqual(['any']);
    expect(ids(selectPieces(pieces, { event: 'task.closing' }))).toEqual(['any']);
  });

  it('normalises Windows backslashes and ./ prefixes', () => {
    expect(ids(selectPieces(pieces, { event: 'task.closing', changedFiles: ['docs\\guide\\a.md', '.\\x.ts'] }))).toEqual(['ts', 'any', 'docs']);
  });

  it('matches dotfiles', () => {
    const r = selectPieces([mk('d', ['e'], ['**/*.yml'])], { event: 'e', changedFiles: ['.github/ci.yml'] });
    expect(ids(r)).toEqual(['d']);
  });
});

describe('renderContext', () => {
  it('concatenates bodies with a header per piece', () => {
    const out = renderContext([
      { id: 'a', events: ['x'], paths: [], check: undefined, body: 'Body A', file: 'a' },
      { id: 'b', events: ['x'], paths: [], check: undefined, body: 'Body B', file: 'b' },
    ]);
    expect(out).toBe('## Practice: a\n\nBody A\n\n## Practice: b\n\nBody B');
  });

  it('returns empty string for no pieces', () => {
    expect(renderContext([])).toBe('');
  });
});

describe('shipped definition-of-done selection', () => {
  const dod = fileURLToPath(new URL('../../practices/definition-of-done', import.meta.url));
  const files = ['pkg/src/a.ts'];
  const withCheck = (event) =>
    selectPieces(loadPieces([dod]), { event, changedFiles: files }).filter((p) => p.check).map((p) => `${p.id}:${p.check}`);

  it('task.closing selects lint and typecheck', () => {
    expect(withCheck('task.closing').sort()).toEqual(['lint:npm run lint', 'typecheck:npm run typecheck']);
  });

  it('pr.changed selects unit-tests', () => {
    expect(withCheck('pr.changed')).toEqual(['unit-tests:npm test']);
  });
});
