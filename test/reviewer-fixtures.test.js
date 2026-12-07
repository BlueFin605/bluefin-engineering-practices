import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { validatePlan } from '../practices/work-breakdown/validate.js';

// The live reviewer fixtures must be structurally valid plans, so only the review can fail them.
const dir = join(dirname(fileURLToPath(import.meta.url)), 'reviewer', 'fixtures');

describe('reviewer fixtures', () => {
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.yaml'))) {
    it(`${f} passes the plan.yaml schema`, () => {
      const r = validatePlan(readFileSync(join(dir, f), 'utf8'));
      expect(r.errors ?? [], f).toEqual([]);
    });
  }
});
