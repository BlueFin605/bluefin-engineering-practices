import { readFileSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { parseScript } from './script.js';

/** Sections every case file must have, in order, as `## <name>` headings. */
export const SECTIONS = ['Fixture', 'Prompt', 'Expected behaviour', 'Fails if'];

/**
 * @typedef {{name: string, title: string, targets: string[], config?: string, fixture: string, prompt: string, expected: string, failsIf: string, liveOnly: boolean, script?: import('./script.js').ScriptStep[]}} EvalCase
 */

/**
 * Parse an eval case file. Throws an Error naming everything that is missing, so a bad case is refused before a run.
 * @param {string} text Contents of `evals/<case>.md`.
 * @param {string} name Case name (the file name without `.md`).
 * @returns {EvalCase}
 */
export function parseCase(text, name) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const problems = [];
  const title = lines.find((l) => /^# \S/.test(l))?.slice(2).trim() ?? '';
  if (!title) problems.push('the "# <what the agent should do>" title');
  const targetsLine = lines.find((l) => /^\*\*Targets:\*\*/.test(l));
  const targets = targetsLine
    ? targetsLine.replace(/^\*\*Targets:\*\*/, '').split(/[,\s]+/).filter(Boolean)
    : [];
  if (targets.length === 0) problems.push('the "**Targets:** <piece ids>" line');
  const configLine = lines.find((l) => /^\*\*Config:\*\*/.test(l));
  const config = configLine ? configLine.replace(/^\*\*Config:\*\*/, '').replace(/`/g, '').trim() : undefined;
  if (configLine && !config) problems.push('a path after "**Config:**"');

  /** @type {Record<string, string[]>} */
  const body = {};
  /** @type {string[]|undefined} */
  let current;
  for (const line of lines) {
    const h = /^## (.+?)\s*$/.exec(line);
    if (h) {
      current = body[h[1]] = body[h[1]] ?? [];
    } else if (current) current.push(line);
  }
  const section = (/** @type {string} */ s) => (body[s] ?? []).join('\n').trim();
  for (const s of SECTIONS) if (!section(s)) problems.push(`the "## ${s}" section`);
  const liveLine = lines.find((l) => /^\*\*Live only:\*\*/.test(l));
  const liveValue = liveLine ? liveLine.replace(/^\*\*Live only:\*\*/, '').replace(/`/g, '').trim().toLowerCase() : '';
  if (liveLine && liveValue !== 'yes' && liveValue !== 'no') problems.push('"yes" or "no" after "**Live only:**"');
  const liveOnly = liveValue === 'yes';
  /** @type {import('./script.js').ScriptStep[]|undefined} */
  let script;
  if ('Script' in body) {
    if (liveOnly) throw new Error(`eval case "${name}" is live-only but has a "## Script" section`);
    try {
      script = parseScript(section('Script'));
    } catch (err) {
      throw new Error(`eval case "${name}" has a bad "## Script" section: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
  }
  if (problems.length > 0) throw new Error(`eval case "${name}" is missing ${problems.join(', ')}`);
  const fixture = section('Fixture').split('\n')[0].replace(/`/g, '').trim();
  return { name, title, targets, ...(config ? { config } : {}), fixture, prompt: section('Prompt'), expected: section('Expected behaviour'), failsIf: section('Fails if'), liveOnly, ...(script ? { script } : {}) };
}

/**
 * @param {string} file
 * @param {string} name
 * @returns {EvalCase}
 */
export function loadCase(file, name) {
  return parseCase(readFileSync(file, 'utf8'), name);
}

/**
 * A case name becomes a directory under the work dir, so it may hold only word characters and hyphens.
 * @param {string} name
 * @returns {string} The name.
 */
export function assertCaseName(name) {
  if (!/^[\w-]+$/.test(name)) throw new Error(`bad case name "${name}": use letters, digits, "_" and "-" only`);
  if (name === 'scripted') throw new Error('bad case name "scripted": scripted runs build their fixtures in a directory of that name');
  return name;
}

/**
 * The config file a case runs with: its own `**Config:**` path (relative to the cases dir, and kept inside it), else the
 * command-line one.
 * @param {string} evalsDir
 * @param {string|undefined} caseConfig
 * @param {string|undefined} cliConfig Absolute path from `--config`.
 * @returns {string|undefined}
 */
export function resolveCaseConfig(evalsDir, caseConfig, cliConfig) {
  if (!caseConfig) return cliConfig;
  const file = resolve(evalsDir, caseConfig);
  const rel = relative(resolve(evalsDir), file);
  if (isAbsolute(caseConfig) || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`config "${caseConfig}" must be a path inside the cases dir ${evalsDir}`);
  }
  return file;
}

/**
 * Every target must be a loaded piece id, or `config:<key>` for a rule that is configuration only (such as
 * `config:askCommands`), which has no piece.
 * @param {string[]} targets
 * @param {Iterable<string>} pieceIds
 * @returns {string[]} The targets that are neither.
 */
export function unknownTargets(targets, pieceIds) {
  const ids = new Set(pieceIds);
  return targets.filter((t) => !ids.has(t) && !/^config:\w+$/.test(t));
}
