// Opt-in live test: npm run test:jira
// Needs BEP_JIRA_SITE and BEP_JIRA_PROJECT, plus a resolvable Jira credential
// (JIRA_EMAIL + JIRA_API_TOKEN, or Windows Credential Manager entry named by
// BEP_JIRA_CREDENTIAL, default "bep/jira"). Creates 3 issues labelled
// init-sync-test and prints their keys so they can be deleted by hand.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { createJiraClient } from '../../core/jira/client.js';
import { getAuthHeader } from '../../core/jira/credential.js';
import { syncPlan } from '../../practices/work-breakdown/jira-sync.js';

const site = process.env.BEP_JIRA_SITE;
const project = process.env.BEP_JIRA_PROJECT;
const credential = process.env.BEP_JIRA_CREDENTIAL ?? 'bep/jira';

let skipReason = '';
if (!site || !project) skipReason = 'BEP_JIRA_SITE and BEP_JIRA_PROJECT must be set';
else {
  try {
    getAuthHeader(credential);
  } catch (err) {
    skipReason = err.message;
  }
}
if (skipReason) console.log(`jira-sync integration test skipped: ${skipReason}`);

const PLAN = (p) => `project: ${p}
initiative: init-sync-test
spec: docs/sync-test.md
epic:
  title: Sync test epic
  description: Created by the jira-sync integration test. Safe to delete.
stories:
  - title: Sync test story
    scope: Safe to delete.
    tasks:
      - title: Sync test subtask
        description: Safe to delete.
        files: []
        acceptance:
          - Exists
        owner: claude
`;

describe.skipIf(skipReason)('jira-sync (live)', () => {
  it('creates 3 issues once, even when run twice', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jira-int-'));
    const planPath = join(dir, 'plan.yaml');
    writeFileSync(planPath, PLAN(project));
    try {
      const first = await syncPlan(planPath, { site, credential });
      expect(first.errors).toEqual([]);
      const second = await syncPlan(planPath, { site, credential });
      expect(second.errors).toEqual([]);
      expect(second.created).toEqual([]);

      const plan = parse(readFileSync(planPath, 'utf8'));
      const keys = [plan.epic.key, plan.stories[0].key, plan.stories[0].tasks[0].key];
      console.log(`Created issues, delete by hand: ${keys.join(', ')}`);

      const client = createJiraClient({ site, getAuth: () => getAuthHeader(credential) });
      const jql = `labels=init-sync-test AND project=${project}`;
      let issues = [];
      for (let i = 0; i < 10; i++) {
        issues = (await client.search(jql)).issues ?? [];
        if (issues.length >= 3) break;
        await new Promise((r) => setTimeout(r, 2000));
      }
      expect(issues).toHaveLength(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
