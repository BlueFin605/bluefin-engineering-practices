import { readFileSync } from 'node:fs';

/** Sections every case file must have, in order, as `## <name>` headings. */
export const SECTIONS = ['Fixture', 'Prompt', 'Expected behaviour', 'Fails if'];

/**
 * @typedef {{name: string, title: string, targets: string[], fixture: string, prompt: string, expected: string, failsIf: string}} EvalCase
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
  if (problems.length > 0) throw new Error(`eval case "${name}" is missing ${problems.join(', ')}`);
  const fixture = section('Fixture').split('\n')[0].replace(/`/g, '').trim();
  return { name, title, targets, fixture, prompt: section('Prompt'), expected: section('Expected behaviour'), failsIf: section('Fails if') };
}

/**
 * @param {string} file
 * @param {string} name
 * @returns {EvalCase}
 */
export function loadCase(file, name) {
  return parseCase(readFileSync(file, 'utf8'), name);
}
