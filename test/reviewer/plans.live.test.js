import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { review } from '../../core/reviewer.js';

// Opt-in, costs tokens: `npm run test:reviewer`. Spawns a real `claude -p` per case.
const here = dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(join(here, rel), 'utf8');
const checklist = readFileSync(join(here, '..', '..', 'practices', 'work-breakdown', 'review-checklist.md'), 'utf8');
const spec = read('fixtures/spec.md');

const run = (name) => review({ checklist, artifacts: [{ name: 'plan.yaml', text: read(`fixtures/${name}.yaml`) }], spec });

describe('plan reviewer (live)', () => {
  for (const name of ['bad-vague-acceptance', 'bad-oversized-buried-human']) {
    it(`fails ${name}`, async () => {
      const r = await run(name);
      expect(r.ok, r.reason).toBe(true);
      expect(r.findings.some((f) => f.severity === 'must-fix')).toBe(true);
    });
  }

  it('passes good', async () => {
    const r = await run('good');
    expect(r.ok, r.reason).toBe(true);
    expect(r.findings.filter((f) => f.severity === 'must-fix')).toEqual([]);
  });
});
