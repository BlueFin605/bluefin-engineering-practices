import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { review } from '../../core/reviewer.js';

// Opt-in, costs tokens: `npm run test:reviewer`. Run by hand; spawns a real `claude -p`.
const here = dirname(fileURLToPath(import.meta.url));
const diff = readFileSync(join(here, 'fixtures', 'private-repo-boundary.diff'), 'utf8');
const checklist = [
  '# Public/private boundary',
  'Must-fix if the diff adds private paths, account ids, personal names or emails to a PUBLIC repository.',
  'This rule applies only when the repository visibility is PUBLIC (treat unknown as public).',
].join('\n');

const run = (visibility) => review({
  kind: 'pull-request', checklist, repo: { name: 'acme/widgets', visibility }, artifacts: [{ name: 'PR #1 diff', text: diff }],
});

describe('public/private boundary (live)', () => {
  it('raises no boundary must-fix on a PRIVATE repo', async () => {
    const r = await run('PRIVATE');
    expect(r.ok, r.reason).toBe(true);
    expect(r.findings.filter((f) => f.severity === 'must-fix')).toEqual([]);
  });

  it('raises a must-fix when visibility is unknown', async () => {
    const r = await run('unknown');
    expect(r.ok, r.reason).toBe(true);
    expect(r.findings.some((f) => f.severity === 'must-fix')).toBe(true);
  });
});
