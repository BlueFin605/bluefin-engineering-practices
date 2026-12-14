import { existsSync, globSync, readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse as parseYaml } from 'yaml';

const USAGE = `usage: node core/context-size.js [options] [--group <label>] <file|glob>...
  Counts the size of the text that would be loaded into an agent's context.
  --group <label>      start a new group; later paths are summed under it (repeatable)
  --follow-imports     follow "@path" import lines inside markdown files (relative to the importing file)
  --import-root <dir>  also resolve an import that is not found beside its file against this directory
  --description-only   count only the frontmatter name and description of each file (skill listings)
  --json               print JSON instead of a table
  Tokens come from the Anthropic token counting API when ANTHROPIC_API_KEY is set and --no-api is not given;
  otherwise they are estimated as characters / 4. The method is printed with the result.`;

const IMPORT_LINE = /^\s*@(\S+)\s*$/;
const FRONTMATTER = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/;
const GLOB_CHARS = /[*?[\]{}]/;

/**
 * Estimate tokens as characters / 4, rounded up.
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text) {
  return Math.ceil(text.length / 4);
}

/**
 * Expand each argument: a glob becomes its matches (sorted), a plain path stays as given.
 * @param {string[]} patterns
 * @param {string} cwd
 * @returns {string[]} Absolute, de-duplicated paths.
 */
export function expandPaths(patterns, cwd) {
  const out = [];
  for (const pat of patterns) {
    if (GLOB_CHARS.test(pat)) out.push(...globSync(pat, { cwd }).sort().map((f) => resolve(cwd, f)));
    else out.push(resolve(cwd, pat));
  }
  return [...new Set(out)];
}

/**
 * Name and description from a markdown file's YAML frontmatter, joined as "name: description" (the fallback name when the
 * frontmatter has none).
 * @param {string} text
 * @returns {string} Empty when there is no frontmatter or description.
 */
export function frontmatterDescription(text, fallbackName = '') {
  const m = FRONTMATTER.exec(text);
  if (!m) return '';
  let fm;
  try {
    fm = parseYaml(m[1]);
  } catch {
    return '';
  }
  if (!fm || typeof fm.description !== 'string') return '';
  return `${typeof fm.name === 'string' ? fm.name : fallbackName}: ${fm.description}`.trim();
}

/**
 * Read a file and, with `followImports`, the files it imports through `@path` lines (a leading `~/` is the home
 * directory). Each file is returned once, in load order; a missing import is reported, not fatal.
 * @param {string} file Absolute path.
 * @param {{followImports?: boolean, importRoot?: string, descriptionOnly?: boolean, seen?: Set<string>, home?: string}} [opts]
 * @returns {{file: string, text: string, missing?: boolean}[]}
 */
export function readSources(file, opts = {}) {
  const seen = opts.seen ?? new Set();
  if (seen.has(file)) return [];
  seen.add(file);
  if (!existsSync(file)) return [{ file, text: '', missing: true }];
  const raw = readFileSync(file, 'utf8');
  const text = opts.descriptionOnly ? frontmatterDescription(raw, basename(dirname(file))) : raw;
  const result = [{ file, text }];
  if (opts.followImports) {
    for (const line of raw.split(/\r?\n/)) {
      const m = IMPORT_LINE.exec(line);
      if (!m) continue;
      let target = m[1].startsWith('~/') ? resolve(opts.home ?? process.env.HOME ?? process.env.USERPROFILE ?? '', m[1].slice(2)) : isAbsolute(m[1]) ? m[1] : resolve(dirname(file), m[1]);
      // Not found beside the importing file: try the import root (a project's top directory), if one was given.
      if (!existsSync(target) && opts.importRoot && !isAbsolute(m[1]) && !m[1].startsWith('~/')) target = resolve(opts.importRoot, m[1]);
      result.push(...readSources(target, { ...opts, seen }));
    }
  }
  return result;
}

/**
 * Count tokens with the Anthropic token counting endpoint.
 * @param {string} text
 * @param {{apiKey: string, model: string, fetch?: typeof fetch}} cfg
 * @returns {Promise<number>}
 */
export async function countTokensApi(text, { apiKey, model, fetch: f = fetch }) {
  const res = await f('https://api.anthropic.com/v1/messages/count_tokens', {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: text }] }),
  });
  if (!res.ok) throw new Error(`count_tokens failed: HTTP ${res.status}`);
  const body = await res.json();
  if (!Number.isFinite(body.input_tokens)) throw new Error('count_tokens returned no input_tokens');
  return body.input_tokens;
}

/**
 * Parse argv into ordered groups of path patterns plus flags.
 * @param {string[]} argv
 */
export function parseArgv(argv) {
  const flags = { followImports: false, descriptionOnly: false, json: false, noApi: false, model: 'claude-sonnet-4-5', importRoot: undefined };
  /** @type {{label: string, patterns: string[]}[]} */
  const groups = [{ label: 'files', patterns: [] }];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--follow-imports') flags.followImports = true;
    else if (a === '--description-only') flags.descriptionOnly = true;
    else if (a === '--json') flags.json = true;
    else if (a === '--no-api') flags.noApi = true;
    else if (a === '--model') flags.model = argv[++i];
    else if (a === '--import-root') flags.importRoot = argv[++i];
    else if (a === '--group') {
      if (groups.length === 1 && groups[0].patterns.length === 0) groups.pop();
      groups.push({ label: argv[++i], patterns: [] });
    } else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else groups[groups.length - 1].patterns.push(a);
  }
  return { flags, groups: groups.filter((g) => g.patterns.length > 0) };
}

/**
 * Measure every group.
 * @param {string[]} argv
 * @param {{cwd?: string, env?: Record<string,string|undefined>, fetch?: typeof fetch}} [ctx]
 */
export async function measure(argv, { cwd = process.cwd(), env = process.env, fetch: f } = {}) {
  const { flags, groups } = parseArgv(argv);
  if (groups.length === 0) throw new Error('no paths given');
  const apiKey = flags.noApi ? undefined : env.ANTHROPIC_API_KEY;
  const method = apiKey ? `anthropic count_tokens API (${flags.model})` : 'estimate: characters / 4';
  const seen = new Set();
  const out = [];
  for (const g of groups) {
    const files = [];
    for (const file of expandPaths(g.patterns, cwd)) {
      for (const src of readSources(file, { followImports: flags.followImports, importRoot: flags.importRoot ? resolve(cwd, flags.importRoot) : undefined, descriptionOnly: flags.descriptionOnly, seen })) {
        const chars = src.text.length;
        const tokens = src.missing ? 0 : apiKey ? await countTokensApi(src.text, { apiKey, model: flags.model, fetch: f }) : estimateTokens(src.text);
        files.push({ file: src.file, chars, tokens, ...(src.missing && { missing: true }) });
      }
    }
    out.push({ label: g.label, files, chars: files.reduce((n, x) => n + x.chars, 0), tokens: files.reduce((n, x) => n + x.tokens, 0) });
  }
  return { method, groups: out, chars: out.reduce((n, g) => n + g.chars, 0), tokens: out.reduce((n, g) => n + g.tokens, 0) };
}

/**
 * @param {Awaited<ReturnType<typeof measure>>} r
 * @returns {string}
 */
export function formatTable(r) {
  const lines = [`Token method: ${r.method}`, ''];
  for (const g of r.groups) {
    lines.push(`${g.label}: ${g.tokens} tokens, ${g.chars} chars, ${g.files.length} files`);
    for (const f of g.files) lines.push(`  ${String(f.tokens).padStart(7)} tokens ${String(f.chars).padStart(8)} chars  ${f.file}${f.missing ? ' (missing)' : ''}`);
  }
  lines.push('', `TOTAL: ${r.tokens} tokens, ${r.chars} chars`);
  return lines.join('\n');
}

/**
 * @param {string[]} argv
 * @returns {Promise<number>} Exit code: 0 ok, 1 failure, 2 usage error.
 */
export async function main(argv) {
  let r;
  try {
    if (argv.includes('--help')) {
      console.log(USAGE);
      return 0;
    }
    r = await measure(argv);
  } catch (err) {
    console.error(`${err instanceof Error ? err.message : err}\n${USAGE}`);
    return 2;
  }
  console.log(argv.includes('--json') ? JSON.stringify(r, null, 2) : formatTable(r));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
