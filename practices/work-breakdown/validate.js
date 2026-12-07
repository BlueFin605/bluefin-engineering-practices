import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import { parseDocument } from 'yaml';

const here = dirname(fileURLToPath(import.meta.url));
const schema = JSON.parse(readFileSync(join(here, 'plan.schema.json'), 'utf8'));
const validate = new Ajv({ allErrors: true, strict: true, verbose: true }).compile(schema);

const KEY = /^[A-Z][A-Z0-9]+-\d+$/;

/**
 * JSON pointer (`/stories/1/tasks/0`) to a YAML-style path (`stories[1].tasks[0]`).
 * @param {string} pointer
 * @returns {string}
 */
function toPath(pointer) {
  return pointer
    .split('/')
    .slice(1)
    .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'))
    .reduce((acc, seg) => (/^\d+$/.test(seg) ? `${acc}[${seg}]` : acc ? `${acc}.${seg}` : seg), '');
}

/**
 * @param {import('ajv').ErrorObject} e
 * @returns {string}
 */
function describeError(e) {
  let path = toPath(e.instancePath);
  const at = (/** @type {string} */ p) => (path ? `${path}.${p}` : p);
  const p = e.params;
  switch (e.keyword) {
    case 'required':
      return `${at(p.missingProperty)}: is required`;
    case 'additionalProperties':
      return `${at(p.additionalProperty)}: unknown property (check the spelling)`;
    case 'minItems':
      return `${path || '(root)'}: must have at least ${p.limit} item${p.limit === 1 ? '' : 's'}`;
    case 'minLength':
      return `${path}: must not be empty`;
    case 'pattern':
      return `${path}: "${e.data}" does not match ${p.pattern}`;
    case 'enum':
      return `${path}: must be one of ${p.allowedValues.join(', ')}`;
    case 'type':
      return `${path || '(root)'}: must be ${p.type}`;
    default:
      return `${path || '(root)'}: ${e.message}`;
  }
}

/**
 * Validate the text of a plan.yaml.
 * @param {string} text
 * @returns {{ok: boolean, errors: string[]}}
 */
export function validatePlan(text) {
  if (text.trim() === '') return { ok: false, errors: ['(file): is empty; write the plan in the work-breakdown format'] };
  const doc = parseDocument(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  if (doc.errors.length > 0) {
    const errors = doc.errors.map((e) => {
      const line = e.linePos?.[0]?.line;
      return `YAML syntax error${line ? ` at line ${line}` : ''}: ${e.message.split('\n')[0]}`;
    });
    return { ok: false, errors };
  }
  const data = doc.toJS();
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, errors: ['(root): must be a mapping of fields (project, initiative, spec, epic, stories)'] };
  }
  if (!validate(data)) return { ok: false, errors: (validate.errors ?? []).map(describeError) };

  /** @type {string[]} */
  const errors = [];
  const titles = new Set(data.stories.flatMap((/** @type {any} */ s) => s.tasks.map((/** @type {any} */ t) => t.title)));
  data.stories.forEach((/** @type {any} */ s, i) =>
    s.tasks.forEach((/** @type {any} */ t, j) => {
      if (t.after !== undefined && !titles.has(t.after) && !KEY.test(t.after)) {
        errors.push(`stories[${i}].tasks[${j}].after: "${t.after}" is neither a task title in this plan nor an issue key`);
      }
    }),
  );
  return { ok: errors.length === 0, errors };
}

/**
 * Validate a plan.yaml on disk.
 * @param {string} path
 * @returns {{ok: boolean, errors: string[], missing?: boolean}}
 */
export function validatePlanFile(path) {
  if (!existsSync(path)) return { ok: false, errors: [`${path} does not exist`], missing: true };
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    return { ok: false, errors: [`cannot read ${path}: ${err.message}`] };
  }
  return validatePlan(text);
}
