import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import picomatch from 'picomatch';
import { parse as parseYaml } from 'yaml';

/**
 * A practice or profile piece loaded from a markdown file with YAML frontmatter.
 * Consumed by the gate runner (`check`, `paths`) and the hooks (`body`).
 *
 * @typedef {object} Piece
 * @property {string} id Unique piece id.
 * @property {string[]} events Events the piece applies to (e.g. `task.closing`). Never empty.
 * @property {string[]} [ignore] Globs excluded from `paths` (picomatch `ignore`), e.g. deliberately failing fixtures.
 * @property {string[]} paths Glob patterns matched against repo-relative, forward-slash
 *   changed-file paths. Empty array means the piece applies regardless of changed files.
 * @property {string|undefined} check Optional shell command run by the gate.
 * @property {string} body Guidance text: the text loaded from `source` (if any) followed by the piece's own
 *   markdown after the frontmatter, trimmed. After `loadPieces` this is the resolved text every consumer uses.
 * @property {'session'} [every] On `session.started`: run the check at every new session instead of once a day per repo.
 * @property {string} [why] One sentence: what goes wrong without the rule. Shown as a "Why:" line when its check fails.
 * @property {string} [origin] Where the rule came from: an incident, ADR, ticket key or doc. Not `source`, which loads text.
 * @property {string} [source] Raw `source: <path>[#<heading>]` frontmatter value, when set.
 * @property {string} file Path of the source file (as discovered from the dir passed to loadPieces).
 */

/**
 * @typedef {object} SelectOptions
 * @property {string} event Event name to match.
 * @property {string[]} [changedFiles] Repo-relative changed files (backslashes tolerated).
 */

const FRONTMATTER = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*))?$/;

const HAS_FRONTMATTER = /^---[ \t]*\r?\n/;

/**
 * Normalise a path to repo-relative forward-slash form.
 * @param {string} p
 * @returns {string}
 */
export function normalizePath(p) {
  return p.replace(/\\/g, '/').replace(/^(\.\/)+/, '');
}

/**
 * @param {unknown} v
 * @returns {v is string[]}
 */
function isStringArray(v) {
  return Array.isArray(v) && v.every((x) => typeof x === 'string' && x.length > 0);
}

/**
 * Parse and validate one piece. Throws an Error naming `file` when malformed.
 * @param {string} text Raw file contents.
 * @param {string} file Path used in error messages and stored on the piece.
 * @returns {Piece}
 */
export function parsePiece(text, file) {
  const fail = (msg) => new Error(`Invalid piece ${file}: ${msg}`);
  const m = FRONTMATTER.exec(text.replace(/^\uFEFF/, ''));
  if (!m) throw fail('missing or unterminated frontmatter (expected leading "---" block)');
  let fm;
  try {
    fm = parseYaml(m[1]);
  } catch (err) {
    throw fail(`frontmatter is not valid YAML (${err.message})`);
  }
  if (fm === null || typeof fm !== 'object' || Array.isArray(fm)) {
    throw fail('frontmatter must be a YAML mapping');
  }
  if (typeof fm.id !== 'string' || fm.id.trim() === '') throw fail('"id" must be a non-empty string');
  if (!isStringArray(fm.events) || fm.events.length === 0) {
    throw fail('"events" must be a non-empty list of strings');
  }
  if (fm.paths !== undefined && !isStringArray(fm.paths)) {
    throw fail('"paths" must be a list of glob strings');
  }
  if (fm.ignore !== undefined && !isStringArray(fm.ignore)) {
    throw fail('"ignore" must be a list of glob strings');
  }
  if (fm.check !== undefined && (typeof fm.check !== 'string' || fm.check.trim() === '')) {
    throw fail('"check" must be a non-empty string');
  }
  if (fm.source !== undefined && (typeof fm.source !== 'string' || fm.source.split('#')[0].trim() === '')) {
    throw fail('"source" must be a string of the form <path>[#<heading>]');
  }
  if (fm.every !== undefined && fm.every !== 'session') throw fail('"every" must be "session"');
  if (fm.every && !(fm.check && fm.events.includes('session.started'))) throw fail('"every" needs a "check" on the session.started event');
  for (const key of ['why', 'origin']) {
    if (fm[key] !== undefined && (typeof fm[key] !== 'string' || fm[key].trim() === '')) {
      throw fail(`"${key}" must be a non-empty string`);
    }
  }
  return {
    id: fm.id.trim(),
    events: fm.events,
    paths: fm.paths ?? [],
    ignore: fm.ignore ?? [],
    check: fm.check,
    body: (m[2] ?? '').trim(),
    ...(fm.every !== undefined && { every: fm.every }),
    ...(fm.why !== undefined && { why: fm.why.trim() }),
    ...(fm.origin !== undefined && { origin: fm.origin.trim() }),
    ...(fm.source !== undefined && { source: fm.source.trim() }),
    file,
  };
}

const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * Drop a leading YAML frontmatter block.
 * @param {string} text
 * @returns {string}
 */
function stripFrontmatter(text) {
  const t = text.replace(/^\uFEFF/, '');
  const m = FRONTMATTER.exec(t);
  return m ? (m[2] ?? '') : t;
}

/**
 * The section of `text` that starts at the first heading whose trimmed text equals `heading` exactly
 * (case-sensitive, any level) and runs to the next heading of the same or a higher level (or the end).
 * The heading line is included. Headings inside fenced code blocks are ignored.
 * @param {string} text
 * @param {string} heading
 * @returns {string|undefined} undefined when no heading matches
 */
export function extractSection(text, heading) {
  const lines = text.split(/\r?\n/);
  const want = heading.trim();
  let fence = null;
  let start = -1;
  let level = 0;
  for (let i = 0; i < lines.length; i++) {
    const f = FENCE.exec(lines[i]);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null;
      continue;
    }
    if (f) {
      fence = f[1];
      continue;
    }
    const h = HEADING.exec(lines[i]);
    if (!h) continue;
    if (start < 0) {
      if (h[2].trim() === want) {
        start = i;
        level = h[1].length;
      }
    } else if (h[1].length <= level) {
      return lines.slice(start, i).join('\n').trim();
    }
  }
  return start < 0 ? undefined : lines.slice(start).join('\n').trim();
}

/**
 * Resolve a piece's `source` to text. Never throws: a missing file or heading, or a path outside
 * the project root, reports through `warn` and yields undefined.
 * @param {Piece} piece
 * @param {string} root Project root `source` paths are relative to.
 * @param {Map<string, string|null>} cache Per-load file cache (null = unreadable).
 * @param {(msg: string) => void} warn
 * @returns {string|undefined}
 */
function resolveSource(piece, root, cache, warn) {
  const raw = /** @type {string} */ (piece.source);
  const hash = raw.indexOf('#');
  const path = (hash < 0 ? raw : raw.slice(0, hash)).trim();
  const heading = hash < 0 ? undefined : raw.slice(hash + 1).trim();
  const miss = (why) => {
    warn(`piece "${piece.id}": source ${path} ${why}; using the piece's own text`);
    return undefined;
  };
  const abs = resolve(root, path);
  const rel = relative(root, abs);
  if (isAbsolute(path) || rel === '' || rel.startsWith('..') || isAbsolute(rel)) return miss('is outside the project root');
  let text = cache.get(abs);
  if (text === undefined) {
    try {
      const real = relative(realpathSync(root), realpathSync(abs));
      if (real.startsWith('..') || isAbsolute(real)) return miss('is outside the project root');
      text = stripFrontmatter(readFileSync(abs, 'utf8'));
    } catch {
      text = null;
    }
    cache.set(abs, text);
  }
  if (text === null) return miss('could not be read');
  if (heading === undefined || heading === '') return text.trim();
  const section = extractSection(text, heading);
  return section === undefined ? miss(`has no heading "${heading}"`) : section;
}

/**
 * @param {string} dir
 * @returns {string[]} markdown files under dir, sorted, recursive
 */
function findMarkdown(dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...findMarkdown(full));
    else if (name.endsWith('.md')) out.push(full);
  }
  return out;
}

/**
 * Load every `*.md` piece under the given directories (recursive, in order).
 * Markdown files that do not start with a `---` frontmatter block are skipped.
 * Missing directories are skipped. A malformed piece or a duplicate id throws.
 * A piece with `source: <path>[#<heading>]` has its `body` resolved here, once, so every consumer sees
 * the sourced text followed by the piece's own text. A bad source warns and falls back to the own text.
 * @param {string[]} dirs
 * @param {{projectDir?: string, onWarning?: (msg: string) => void}} [opts] `projectDir` anchors `source` paths (default cwd).
 * @returns {Piece[]}
 */
export function loadPieces(dirs, { projectDir = process.cwd(), onWarning = (m) => process.stderr.write(`bep: ${m}\n`) } = {}) {
  /** @type {Piece[]} */
  const pieces = [];
  const seen = new Map();
  const root = resolve(projectDir);
  const cache = new Map();
  for (const dir of dirs) {
    let files;
    try {
      files = findMarkdown(dir);
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      throw err;
    }
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      // Markdown without a leading frontmatter block (README, notes) is not a piece.
      if (!HAS_FRONTMATTER.test(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)) continue;
      const piece = parsePiece(text, file);
      if (seen.has(piece.id)) {
        throw new Error(`Duplicate piece id "${piece.id}" in ${file} (already defined in ${seen.get(piece.id)})`);
      }
      seen.set(piece.id, file);
      if (piece.check && piece.why === undefined) {
        onWarning(`piece "${piece.id}" has a check but no "why:"; say what goes wrong without it`);
      }
      if (piece.source !== undefined) {
        const sourced = resolveSource(piece, root, cache, onWarning);
        if (sourced !== undefined) piece.body = [sourced, piece.body].filter(Boolean).join('\n\n');
      }
      pieces.push(piece);
    }
  }
  return pieces;
}

/**
 * Pieces whose events include `event` and, if they declare `paths`, at least one
 * changed file matches a glob. Pieces without paths always match on event.
 * @param {Piece[]} pieces
 * @param {SelectOptions} opts
 * @returns {Piece[]}
 */
export function selectPieces(pieces, { event, changedFiles = [] }) {
  const files = changedFiles.map(normalizePath);
  return pieces.filter((p) => {
    if (!p.events.includes(event)) return false;
    if (p.paths.length === 0 && (p.ignore ?? []).length === 0) return true;
    const isMatch = pathMatcher(p);
    return files.some((f) => isMatch(f));
  });
}

/**
 * Changed files a piece applies to: those matching its `paths` globs, or all of
 * them when the piece declares no paths.
 * @param {Piece} piece
 * @param {string[]} changedFiles Repo-relative changed files (backslashes tolerated).
 * @returns {string[]} Normalised matching paths.
 */
export function matchFiles(piece, changedFiles) {
  const files = changedFiles.map(normalizePath);
  if (piece.paths.length === 0 && (piece.ignore ?? []).length === 0) return files;
  const isMatch = pathMatcher(piece);
  return files.filter((f) => isMatch(f));
}

/**
 * Matcher for a piece's `paths` minus its `ignore` globs. No `paths` means every file.
 * @param {Piece} piece
 * @returns {(file: string) => boolean}
 */
function pathMatcher(piece) {
  const ignore = piece.ignore ?? [];
  const opts = { dot: true, ...(ignore.length > 0 && { ignore }) };
  return picomatch(piece.paths.length > 0 ? piece.paths : ['**'], opts);
}

/**
 * Concatenate piece bodies with a short header each, for hook `additionalContext`.
 * @param {Piece[]} pieces
 * @returns {string}
 */
export function renderContext(pieces) {
  return pieces.map((p) => `## Practice: ${p.id}\n\n${p.body}`).join('\n\n');
}
