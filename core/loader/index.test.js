import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { extractSection, loadPieces, matchFiles, parsePiece, renderContext, selectPieces } from './index.js';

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
    const f = write('pack', 'a.md', piece('id: a\nevents: [task.closing]\npaths: ["**/*.ts"]\ncheck: npm run lint\nwhy: Lint errors fail CI.', 'Hello'));
    const [p] = loadPieces([join(root, 'pack')]);
    expect(p).toEqual({ id: 'a', events: ['task.closing'], paths: ['**/*.ts'], ignore: [], check: 'npm run lint', why: 'Lint errors fail CI.', body: 'Hello', file: f });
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

describe('ignore: frontmatter', () => {
  const mk = (paths, ignore) => ({ id: 'p', events: ['e'], paths, ignore, check: 'x', body: '', file: 'p' });

  it('parses an ignore list and defaults it to empty', () => {
    expect(parsePiece(piece('id: a\nevents: [e]\nignore: ["fixtures/**"]'), 'a.md').ignore).toEqual(['fixtures/**']);
    expect(parsePiece(piece('id: a\nevents: [e]'), 'a.md').ignore).toEqual([]);
  });

  it('rejects an ignore that is not a list of strings', () => {
    expect(() => parsePiece(piece('id: a\nevents: [e]\nignore: fixtures'), 'a.md')).toThrow(/"ignore" must be a list/);
  });

  it('does not select a piece when every changed file is ignored', () => {
    const p = mk(['**/*.js'], ['**/evals/fixtures/**']);
    expect(selectPieces([p], { event: 'e', changedFiles: ['evals/fixtures/lint-repo/src/index.js'] })).toEqual([]);
    expect(selectPieces([p], { event: 'e', changedFiles: ['evals/fixtures/x/a.js', 'src/a.js'] })).toEqual([p]);
  });

  it('drops ignored files from matchFiles, with or without paths', () => {
    const files = ['evals/fixtures/r/a.js', 'src\\a.js'];
    expect(matchFiles(mk(['**/*.js'], ['**/evals/fixtures/**']), files)).toEqual(['src/a.js']);
    expect(matchFiles(mk([], ['**/evals/fixtures/**']), files)).toEqual(['src/a.js']);
  });

  it('a piece with neither paths nor ignore still applies to every file', () => {
    expect(matchFiles(mk([], []), ['a.md', 'b.js'])).toEqual(['a.md', 'b.js']);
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

  it('changes only inside eval fixtures select no lint or typecheck', () => {
    const only = selectPieces(loadPieces([dod]), { event: 'task.closing', changedFiles: ['evals/fixtures/lint-repo/src/index.js'] });
    expect(only.filter((p) => p.check).map((p) => p.id)).toEqual([]);
  });

  it('pr.changed selects pr-size and unit-tests', () => {
    expect(withCheck('pr.changed')).toEqual(['pr-size:node {core}/gates/pr-size.js', 'unit-tests:npm test']);
  });
});

describe('every: frontmatter', () => {
  it('accepts only "session"', () => {
    expect(parsePiece(piece('id: a\nevents: [session.started]\ncheck: run\nevery: session'), 'a.md').every).toBe('session');
    expect(parsePiece(piece('id: a\nevents: [x]'), 'a.md').every).toBeUndefined();
    expect(() => parsePiece(piece('id: a\nevents: [x]\nevery: hour'), 'a.md')).toThrow(/"every" must be "session"/);
    expect(() => parsePiece(piece('id: a\nevents: [session.started]\nevery: session'), 'a.md')).toThrow(/"every" needs a "check"/);
    expect(() => parsePiece(piece('id: a\nevents: [x]\ncheck: run\nevery: session'), 'a.md')).toThrow(/"every" needs a "check"/);
  });
});

describe('why: and origin: frontmatter', () => {
  it('parses both onto the piece and leaves the rendered text unchanged', () => {
    const p = parsePiece(piece('id: a\nevents: [x]\nwhy: "Skipping it ships bugs."\norigin: BEP-9', 'Do the thing.'), 'a.md');
    expect(p).toMatchObject({ why: 'Skipping it ships bugs.', origin: 'BEP-9', body: 'Do the thing.' });
    expect(renderContext([p])).toBe('## Practice: a\n\nDo the thing.');
  });

  it('leaves both undefined when absent, and rejects empty or non-string values', () => {
    const p = parsePiece(piece('id: a\nevents: [x]'), 'a.md');
    expect(p.why).toBeUndefined();
    expect(p.origin).toBeUndefined();
    expect(() => parsePiece(piece('id: a\nevents: [x]\nwhy: ""'), 'a.md')).toThrow(/"why" must be a non-empty string/);
    expect(() => parsePiece(piece('id: a\nevents: [x]\norigin: 7'), 'a.md')).toThrow(/"origin" must be a non-empty string/);
  });

  it('warns for a piece with a check but no why, and not for text pieces or pieces with a why', () => {
    const warnings = [];
    write('pack', 'a.md', piece('id: a\nevents: [x]\ncheck: npm test'));
    write('pack', 'b.md', piece('id: b\nevents: [x]\ncheck: npm test\nwhy: "Because."'));
    write('pack', 'c.md', piece('id: c\nevents: [x]'));
    loadPieces([join(root, 'pack')], { onWarning: (m) => warnings.push(m) });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"a"');
    expect(warnings[0]).toContain('no "why:"');
  });
});

describe('source: frontmatter', () => {
  const DOC = '---\ntitle: Doc\n---\n# Doc\n\nIntro.\n\n## Alpha\n\nAlpha text.\n\n```md\n## Alpha\n# not a heading\n```\n\n### Alpha sub\n\nSub text.\n\n## Beta\n\nBeta text.\n';
  let warnings;
  const load = (opts = {}) => loadPieces([join(root, 'pack')], { projectDir: root, onWarning: (m) => warnings.push(m), ...opts });
  beforeEach(() => {
    warnings = [];
    write('docs', 'x.md', DOC);
  });

  it('injects only the named section, to the next heading of same or higher level', () => {
    write('pack', 'a.md', piece('id: a\nevents: [x]\nsource: docs/x.md#Alpha', ''));
    const [p] = load();
    expect(p.body).toContain('Alpha text.');
    expect(p.body).toContain('# not a heading'); // fenced code is part of the section
    expect(p.body).toContain('Sub text.'); // lower-level subsection stays inside
    expect(p.body).not.toContain('Beta text.');
    expect(p.body).not.toContain('Intro.');
    expect(warnings).toEqual([]);
  });

  it('uses the whole file minus frontmatter when no heading is given', () => {
    write('pack', 'a.md', piece('id: a\nevents: [x]\nsource: docs/x.md', ''));
    const [p] = load();
    expect(p.body.startsWith('# Doc')).toBe(true);
    expect(p.body).toContain('Beta text.');
    expect(p.body).not.toContain('title: Doc');
  });

  it('appends the piece body after the sourced text', () => {
    write('pack', 'a.md', piece('id: a\nevents: [x]\nsource: docs/x.md#Beta', 'Checker note.'));
    expect(load()[0].body).toBe('## Beta\n\nBeta text.\n\nChecker note.');
  });

  it('missing file: warns and falls back to the own body', () => {
    write('pack', 'a.md', piece('id: a\nevents: [x]\nsource: docs/nope.md', 'Own text.'));
    const [p] = load();
    expect(p.body).toBe('Own text.');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/"a".*docs\/nope\.md/);
  });

  it('missing heading: warns and falls back to the own body', () => {
    write('pack', 'a.md', piece('id: a\nevents: [x]\nsource: docs/x.md#Gamma', 'Own text.'));
    expect(load()[0].body).toBe('Own text.');
    expect(warnings[0]).toMatch(/Gamma/);
  });

  it('a heading inside a code fence is not matched', () => {
    expect(extractSection('```\n## Hidden\n```\n', 'Hidden')).toBeUndefined();
  });

  it('refuses a path outside the project root', () => {
    writeFileSync(join(root, 'secret.md'), 'Secret.\n');
    write('pack', 'a.md', piece('id: a\nevents: [x]\nsource: ../secret.md', 'Own text.'));
    const [p] = load({ projectDir: join(root, 'docs') });
    expect(p.body).toBe('Own text.');
    expect(warnings[0]).toMatch(/outside the project root/);
  });

  it('reads a shared source file once per load', () => {
    write('pack', 'a.md', piece('id: a\nevents: [x]\nsource: docs/x.md#Alpha', ''));
    write('pack', 'b.md', piece('id: b\nevents: [x]\nsource: docs/x.md#Beta', ''));
    const [a, b] = load();
    expect(a.body).toContain('Alpha text.');
    expect(b.body).toContain('Beta text.');
  });

  it('rejects a non-string source', () => {
    const f = write('pack', 'bad.md', piece('id: a\nevents: [x]\nsource: 5'));
    expect(() => load()).toThrow(f);
  });
});
