import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import picomatch from 'picomatch';
import { parse as parseYaml } from 'yaml';

/**
 * A practice or profile piece loaded from a markdown file with YAML frontmatter.
 * Consumed by the gate runner (`check`, `paths`) and the hooks (`body`).
 *
 * @typedef {object} Piece
 * @property {string} id Unique piece id.
 * @property {string[]} events Events the piece applies to (e.g. `task.closing`). Never empty.
 * @property {string[]} paths Glob patterns matched against repo-relative, forward-slash
 *   changed-file paths. Empty array means the piece applies regardless of changed files.
 * @property {string|undefined} check Optional shell command run by the gate.
 * @property {string} body Markdown guidance text after the frontmatter, trimmed.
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
  if (fm.check !== undefined && (typeof fm.check !== 'string' || fm.check.trim() === '')) {
    throw fail('"check" must be a non-empty string');
  }
  return {
    id: fm.id.trim(),
    events: fm.events,
    paths: fm.paths ?? [],
    check: fm.check,
    body: (m[2] ?? '').trim(),
    file,
  };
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
 * @param {string[]} dirs
 * @returns {Piece[]}
 */
export function loadPieces(dirs) {
  /** @type {Piece[]} */
  const pieces = [];
  const seen = new Map();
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
    if (p.paths.length === 0) return true;
    const isMatch = picomatch(p.paths, { dot: true });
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
  if (piece.paths.length === 0) return files;
  const isMatch = picomatch(piece.paths, { dot: true });
  return files.filter((f) => isMatch(f));
}

/**
 * Concatenate piece bodies with a short header each, for hook `additionalContext`.
 * @param {Piece[]} pieces
 * @returns {string}
 */
export function renderContext(pieces) {
  return pieces.map((p) => `## Practice: ${p.id}\n\n${p.body}`).join('\n\n');
}
