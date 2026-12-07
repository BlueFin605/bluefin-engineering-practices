import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { parse, stringify } from 'yaml';
import { describe, expect, it } from 'vitest';
import { validatePlan, validatePlanFile } from './validate.js';

const here = dirname(fileURLToPath(import.meta.url));
const validText = readFileSync(join(here, '..', '..', 'test', 'fixtures', 'work-breakdown', 'valid.yaml'), 'utf8');

/** Validate the valid plan after `mutate` changes a parsed copy. */
function check(mutate) {
  const plan = parse(validText);
  mutate(plan);
  return validatePlan(stringify(plan));
}

describe('validatePlan', () => {
  it('accepts a valid plan, including keys and an issue-key after', () => {
    expect(validatePlan(validText)).toEqual({ ok: true, errors: [] });
    expect(check((p) => { p.epic.key = 'BEP-1'; p.stories[0].key = 'BEP-2'; p.stories[0].tasks[0].key = 'BEP-3'; }).ok).toBe(true);
  });

  it.each([
    ['missing top-level field', (p) => { delete p.spec; }, 'spec: is required'],
    ['missing epic field', (p) => { delete p.epic.description; }, 'epic.description: is required'],
    ['bad project key', (p) => { p.project = 'bep'; }, 'project: "bep" does not match'],
    ['bad initiative', (p) => { p.initiative = 'vertical'; }, 'initiative: "vertical" does not match'],
    ['zero stories', (p) => { p.stories = []; }, 'stories: must have at least 1 item'],
    ['story with no tasks', (p) => { p.stories[1].tasks = []; }, 'stories[1].tasks: must have at least 1 item'],
    ['task with no acceptance', (p) => { p.stories[0].tasks[1].acceptance = []; }, 'stories[0].tasks[1].acceptance: must have at least 1 item'],
    ['bad owner', (p) => { p.stories[0].tasks[0].owner = 'bob'; }, 'stories[0].tasks[0].owner: must be one of claude, human'],
    ['unknown property', (p) => { p.stories[1].tasks[0].decription = 'x'; }, 'stories[1].tasks[0].decription: unknown property'],
    ['unknown top-level property', (p) => { p.extra = 1; }, 'extra: unknown property'],
    ['bad key', (p) => { p.epic.key = 'nope'; }, 'epic.key: "nope" does not match'],
    ['unresolved after', (p) => { p.stories[0].tasks[1].after = 'No such task'; }, 'stories[0].tasks[1].after: "No such task" is neither a task title'],
    ['wrong type', (p) => { p.stories[0].tasks[0].files = 'a.js'; }, 'stories[0].tasks[0].files: must be array'],
  ])('rejects %s', (_name, mutate, expected) => {
    const r = check(mutate);
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toContain(expected);
  });

  it('reports every error, not just the first', () => {
    const r = check((p) => { p.project = 'x'; p.stories[0].tasks[0].owner = 'bob'; });
    expect(r.errors).toHaveLength(2);
  });

  it('reports a YAML syntax error with its line number', () => {
    const r = validatePlan('project: BEP\nepic: [unclosed\nstories: x\n');
    expect(r.ok).toBe(false);
    expect(r.errors[0]).toMatch(/YAML syntax error at line \d+/);
  });

  it('rejects an empty file and a non-mapping top level', () => {
    expect(validatePlan('  \n').errors[0]).toMatch(/is empty/);
    expect(validatePlan('- a\n- b\n').errors[0]).toMatch(/\(root\): must be a mapping/);
    expect(validatePlan('just text').errors[0]).toMatch(/\(root\): must be a mapping/);
  });
});

describe('validatePlanFile', () => {
  it('reports a missing file', () => {
    const r = validatePlanFile(join(tmpdir(), 'bep-no-such-dir', 'plan.yaml'));
    expect(r).toMatchObject({ ok: false, missing: true });
    expect(r.errors[0]).toContain('does not exist');
  });

  it('validates a file on disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bep-plan-'));
    try {
      writeFileSync(join(dir, 'plan.yaml'), validText);
      expect(validatePlanFile(join(dir, 'plan.yaml'))).toEqual({ ok: true, errors: [] });
      writeFileSync(join(dir, 'plan.yaml'), 'project: nope\n');
      expect(validatePlanFile(join(dir, 'plan.yaml')).ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
