import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { createJiraClient } from '../../core/jira/client.js';
import { getAuthHeader, resetCredentialCache, resolveCredential } from '../../core/jira/credential.js';
import { main, syncPlan, toAdf } from './jira-sync.js';

const PLAN = `# Plan for the sync tests
project: BEP
initiative: init-sync-test
spec: docs/spec.md
epic:
  title: Sync epic   # trailing comment
  description: The epic.
stories:
  # first story
  - title: Story one
    scope: Scope one.
    tasks:
      - title: Build it
        description: Build the thing with \`code\`.
        files: [src/a.js]
        acceptance:
          - Works
        owner: claude
      - title: Release it
        description: Ship.
        files: []
        acceptance:
          - Shipped
        owner: human
        after: Build it
      - title: Check it
        description: Check.
        files: []
        acceptance:
          - Checked
        owner: human
        after: BEP-99
`;

const SECRET = 'super-secret-token-value';
let dir;
let planPath;
/** @type {{method: string, url: string, body: any, headers: any}[]} */
let calls;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'jira-sync-'));
  planPath = join(dir, 'plan.yaml');
  writeFileSync(planPath, PLAN);
  calls = [];
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  resetCredentialCache();
});

/** Mock fetch: POST issue returns BEP-n in call order; failAt (1-based POST number) returns 400. */
function mockFetch({ failAt } = {}) {
  let n = 0;
  let posts = 0;
  return async (url, init) => {
    calls.push({ method: init.method, url, body: init.body ? JSON.parse(init.body) : undefined, headers: init.headers });
    if (init.method === 'POST') {
      posts += 1;
      if (posts === failAt) {
        return new Response(JSON.stringify({ errorMessages: [], errors: { summary: 'bad summary' } }), { status: 400 });
      }
      n += 1;
      return new Response(JSON.stringify({ key: `BEP-${n}` }), { status: 201 });
    }
    return new Response(null, { status: 204 });
  };
}

const opts = (fetch) => ({ site: 'https://example.atlassian.net/', credential: 'x/y', fetch, getAuth: () => 'Basic abc' });

describe('syncPlan', () => {
  it('creates the tree with the right payloads and writes keys back preserving comments', async () => {
    const r = await syncPlan(planPath, opts(mockFetch()));
    expect(r.errors).toEqual([]);
    expect(r.updated).toEqual([]);
    expect(r.created.map((c) => c.path)).toEqual([
      'epic', 'stories[0]', 'stories[0].tasks[0]', 'stories[0].tasks[1]', 'stories[0].tasks[2]',
    ]);
    const posts = calls.filter((c) => c.method === 'POST');
    expect(posts.every((c) => c.url === 'https://example.atlassian.net/rest/api/3/issue')).toBe(true);
    const [epic, story, claude, dean1, dean2] = posts.map((c) => c.body.fields);
    expect(epic).toMatchObject({ project: { key: 'BEP' }, issuetype: { name: 'Epic' }, summary: 'Sync epic', labels: ['init-sync-test'] });
    expect(JSON.stringify(epic.description)).toContain('Spec: docs/spec.md');
    expect(story).toMatchObject({ issuetype: { name: 'Story' }, parent: { key: 'BEP-1' }, labels: ['init-sync-test'] });
    expect(story.description.type).toBe('doc');
    expect(claude).toMatchObject({ issuetype: { name: 'Subtask' }, parent: { key: 'BEP-2' }, labels: ['init-sync-test'] });
    expect(JSON.stringify(claude.description)).toContain('Acceptance');
    expect(JSON.stringify(claude.description)).toContain('"code"');
    expect(dean1.labels).toEqual(['init-sync-test', 'human']);
    expect(dean1.parent).toEqual({ key: 'BEP-2' });
    expect(dean2.labels).toContain('human');

    const text = readFileSync(planPath, 'utf8');
    expect(text).toContain('# Plan for the sync tests');
    expect(text).toContain('# trailing comment');
    expect(text).toContain('# first story');
    const plan = parse(text);
    expect(Object.keys(plan)).toEqual(['project', 'initiative', 'spec', 'epic', 'stories']);
    expect(plan.epic.key).toBe('BEP-1');
    expect(plan.stories[0].key).toBe('BEP-2');
    expect(plan.stories[0].tasks.map((t) => t.key)).toEqual(['BEP-3', 'BEP-4', 'BEP-5']);
  });

  it('resolves after to the key of a title, or uses an existing key as is', async () => {
    await syncPlan(planPath, opts(mockFetch()));
    const posts = calls.filter((c) => c.method === 'POST').map((c) => JSON.stringify(c.body.fields.description));
    expect(posts[3]).toContain('needs: human owner. After: BEP-3.');
    expect(posts[4]).toContain('needs: human owner. After: BEP-99.');
  });

  it('names the human owner generically, or as configured via humanOwner', async () => {
    await syncPlan(planPath, { ...opts(mockFetch()), humanOwner: 'Pat' });
    const posts = calls.filter((c) => c.method === 'POST').map((c) => JSON.stringify(c.body.fields.description));
    expect(posts[3]).toContain('needs: Pat. After: BEP-3.');
    expect(posts[4]).toContain('needs: Pat. After: BEP-99.');
    expect(posts.join('')).not.toContain('human owner');
  });

  it('puts a configured humanLabel on human tasks at create, and add/remove on update', async () => {
    await syncPlan(planPath, { ...opts(mockFetch()), humanLabel: 'owner-x' });
    const posts = calls.filter((c) => c.method === 'POST').map((c) => c.body.fields);
    expect(posts[2].labels).toEqual(['init-sync-test']);
    expect(posts[3].labels).toEqual(['init-sync-test', 'owner-x']);
    expect(posts[4].labels).toContain('owner-x');
    expect(posts.flatMap((f) => f.labels)).not.toContain('human');
    calls.length = 0;
    await syncPlan(planPath, { ...opts(mockFetch()), humanLabel: 'owner-x' });
    const puts = Object.fromEntries(calls.filter((c) => c.method === 'PUT').map((c) => [c.url.split('/').pop(), c.body]));
    expect(puts['BEP-3'].update.labels).toEqual([{ add: 'init-sync-test' }, { remove: 'owner-x' }]);
    expect(puts['BEP-4'].update.labels).toEqual([{ add: 'init-sync-test' }, { add: 'owner-x' }]);
  });

  it('is idempotent: a re-run only PUTs (plus the orphan search)', async () => {
    await syncPlan(planPath, opts(mockFetch()));
    calls.length = 0;
    const r = await syncPlan(planPath, opts(mockFetch()));
    expect(r.created).toEqual([]);
    expect(r.errors).toEqual([]);
    expect(r.updated).toHaveLength(5);
    expect(calls.filter((c) => c.method !== 'PUT').map((c) => c.method)).toEqual(['GET']);
    expect(calls[0].url).toBe('https://example.atlassian.net/rest/api/3/issue/BEP-1');
    expect(Object.keys(calls[0].body.fields).sort()).toEqual(['description', 'summary']);
  });

  it('updates labels (add/remove, keeping labels added in Jira) and parent, not just summary and description', async () => {
    await syncPlan(planPath, opts(mockFetch()));
    calls.length = 0;
    await syncPlan(planPath, opts(mockFetch()));
    const puts = Object.fromEntries(calls.filter((c) => c.method === 'PUT').map((c) => [c.url.split('/').pop(), c.body]));
    expect(puts['BEP-1'].update).toEqual({ labels: [{ add: 'init-sync-test' }] });
    expect(puts['BEP-2'].fields.parent).toEqual({ key: 'BEP-1' });
    expect(puts['BEP-3'].fields.parent).toEqual({ key: 'BEP-2' });
    expect(puts['BEP-3'].update.labels).toEqual([{ add: 'init-sync-test' }, { remove: 'human' }]);
    expect(puts['BEP-4'].update.labels).toEqual([{ add: 'init-sync-test' }, { add: 'human' }]);
  });

  it('keeps the rest of an update when Jira refuses the parent, and warns', async () => {
    await syncPlan(planPath, opts(mockFetch()));
    calls.length = 0;
    const refuseParent = async (url, init) => {
      const body = init.body ? JSON.parse(init.body) : undefined;
      calls.push({ method: init.method, url, body });
      if (init.method === 'PUT' && body.fields.parent && url.endsWith('BEP-3')) {
        return new Response(JSON.stringify({ errors: { parent: 'cannot be changed' } }), { status: 400 });
      }
      return new Response(null, { status: 204 });
    };
    const r = await syncPlan(planPath, opts(refuseParent));
    expect(r.errors).toEqual([]);
    expect(r.updated).toContain('BEP-3');
    expect(r.warnings).toEqual(['BEP-3: parent not updated (Jira PUT /rest/api/3/issue/BEP-3 failed (400): parent: cannot be changed)']);
  });

  it('reports issues under the epic that are no longer in the plan as orphans, without deleting them', async () => {
    await syncPlan(planPath, opts(mockFetch()));
    calls.length = 0;
    const withSearch = async (url, init) => {
      calls.push({ method: init.method, url, body: init.body ? JSON.parse(init.body) : undefined });
      if (url.includes('/search/jql')) return new Response(JSON.stringify({ issues: [{ key: 'BEP-2' }, { key: 'BEP-9' }, { key: 'BEP-3' }, { key: 'BEP-7' }] }));
      return new Response(null, { status: 204 });
    };
    const r = await syncPlan(planPath, opts(withSearch));
    expect(r.orphans).toEqual(['BEP-7', 'BEP-9']);
    const search = calls.find((c) => c.url.includes('/search/jql'));
    expect(decodeURIComponent(search.url)).toContain('parent = BEP-1 OR parent in (BEP-2)');
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  it('retries the key write-back once after a create', async () => {
    let writes = 0;
    const flaky = (path, text) => {
      writes += 1;
      if (writes === 1) throw new Error('EBUSY');
      writeFileSync(path, text);
    };
    const r = await syncPlan(planPath, { ...opts(mockFetch()), writeFile: flaky });
    expect(r.errors).toEqual([]);
    expect(parse(readFileSync(planPath, 'utf8')).epic.key).toBe('BEP-1');
  });

  it('fails loudly, naming the created key, when the write-back fails twice', async () => {
    const r = await syncPlan(planPath, { ...opts(mockFetch()), writeFile: () => { throw new Error('EPERM'); } });
    expect(r.created).toEqual([{ path: 'epic', key: 'BEP-1' }]);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toContain('created BEP-1 for epic');
    expect(r.errors[0]).toContain('key: BEP-1');
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('keeps already-created keys on partial failure and a re-run creates only the rest', async () => {
    const r = await syncPlan(planPath, opts(mockFetch({ failAt: 3 })));
    expect(r.created).toHaveLength(2);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toContain('summary: bad summary');
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(3);
    const plan = parse(readFileSync(planPath, 'utf8'));
    expect(plan.epic.key).toBe('BEP-1');
    expect(plan.stories[0].key).toBe('BEP-2');
    expect(plan.stories[0].tasks[0].key).toBeUndefined();

    calls.length = 0;
    const again = await syncPlan(planPath, opts(mockFetch()));
    expect(again.errors).toEqual([]);
    expect(again.created).toHaveLength(3);
    expect(again.updated).toEqual(['BEP-1', 'BEP-2']);
  });

  it('refuses an invalid plan without any fetch', async () => {
    writeFileSync(planPath, 'project: BEP\n');
    const fetch = vi.fn();
    const r = await syncPlan(planPath, opts(fetch));
    expect(fetch).not.toHaveBeenCalled();
    expect(r.created).toEqual([]);
    expect(r.errors[0]).toContain('plan invalid');
  });

  it('never leaks auth or secrets in errors or output', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = await syncPlan(planPath, {
      site: 'https://example.atlassian.net',
      credential: 'x/y',
      getAuth: () => `Basic ${SECRET}`,
      fetch: async () => new Response('{}', { status: 401 }),
    });
    expect(JSON.stringify(r)).not.toContain(SECRET);
    expect(r.errors[0]).toContain('401');
    expect(JSON.stringify([log.mock.calls, err.mock.calls])).not.toContain(SECRET);
  });
});

describe('main (CLI)', () => {
  it('reads site and credential from a config file path and fails readably', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const cfg = join(dir, 'c.json');
    writeFileSync(cfg, JSON.stringify({ a: { b: { site: 'https://x.test' } } }));
    expect(await main([planPath, '--config', cfg, '--config-path', 'a.b'])).toBe(1);
    expect(err.mock.calls.flat().join('\n')).toContain('site and credential are required');
  });
});

describe('createJiraClient', () => {
  it('reports Jira error messages without headers', async () => {
    const client = createJiraClient({
      site: 'https://x.test',
      getAuth: () => `Basic ${SECRET}`,
      fetch: async () => new Response(JSON.stringify({ errorMessages: ['nope'] }), { status: 403 }),
    });
    const e = await client.request('GET', '/rest/api/3/myself').catch((x) => x);
    expect(e.message).toBe('Jira GET /rest/api/3/myself failed (403): nope');
    expect(e.message).not.toContain(SECRET);
  });

  it('aborts a request that hangs, with a timeout error', async () => {
    const hang = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
    const client = createJiraClient({ site: 'https://x.test', getAuth: () => 'Basic x', fetch: hang, timeoutMs: 50 });
    const e = await client.request('GET', '/rest/api/3/myself').catch((x) => x);
    expect(e.message).toBe('Jira GET /rest/api/3/myself timed out after 0s');
  });

  it('passes an abort signal on every request', async () => {
    let signal;
    const client = createJiraClient({ site: 'https://x.test', getAuth: () => 'Basic x', fetch: async (url, init) => ((signal = init.signal), new Response('{}')) });
    await client.getStatus('BEP-1');
    expect(signal).toBeInstanceOf(AbortSignal);
  });
});

describe('resolveCredential', () => {
  it('prefers env and never spawns', () => {
    const spawn = vi.fn();
    const c = resolveCredential('bep/jira', { env: { JIRA_EMAIL: 'a@b.c', JIRA_API_TOKEN: SECRET }, platform: 'win32', spawn });
    expect(c).toEqual({ email: 'a@b.c', token: SECRET });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('falls back to Credential Manager on win32, once per process', () => {
    const spawn = vi.fn(() => ({ status: 0, stdout: JSON.stringify({ username: 'u@x.y', secret: SECRET }), stderr: '' }));
    const o = { env: {}, platform: 'win32', spawn };
    expect(resolveCredential('bep/jira', o)).toEqual({ email: 'u@x.y', token: SECRET });
    resolveCredential('bep/jira', o);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0][2].input).toBe(JSON.stringify({ target: 'bep/jira' }));
    expect(getAuthHeader('bep/jira', o)).toBe(`Basic ${Buffer.from(`u@x.y:${SECRET}`).toString('base64')}`);
  });

  it('fails clearly off Windows without env, and when nothing is stored', () => {
    const spawn = vi.fn();
    expect(() => resolveCredential('bep/jira', { env: {}, platform: 'linux', spawn })).toThrow(/No Jira credential found/);
    expect(spawn).not.toHaveBeenCalled();
    const none = vi.fn(() => ({ status: 0, stdout: 'null', stderr: '' }));
    expect(() => resolveCredential('bep/jira', { env: {}, platform: 'win32', spawn: none })).toThrow(/cmdkey/);
  });

  it('reports the spawn error when PowerShell fails with empty stderr', () => {
    const spawn = vi.fn(() => ({ status: null, stdout: '', stderr: '', error: new Error('spawnSync powershell.exe ETIMEDOUT') }));
    expect(() => resolveCredential('bep/jira', { env: {}, platform: 'win32', spawn })).toThrow('Credential Manager lookup failed: spawnSync powershell.exe ETIMEDOUT');
  });

  it('keeps the secret out of helper failure messages', () => {
    const spawn = vi.fn(() => ({ status: 1, stdout: SECRET, stderr: 'boom\nmore' }));
    expect(() => resolveCredential('bep/jira', { env: {}, platform: 'win32', spawn })).toThrow('boom');
    try {
      resolveCredential('bep/jira', { env: {}, platform: 'win32', spawn });
    } catch (e) {
      expect(e.message).not.toContain(SECRET);
    }
  });
});

describe('toAdf', () => {
  it('converts paragraphs, bullets and inline code', () => {
    const adf = toAdf('Hello `x` there\n\nFiles\n- `a.js`\n- b');
    expect(adf.type).toBe('doc');
    expect(adf.content.map((n) => n.type)).toEqual(['paragraph', 'paragraph', 'bulletList']);
    expect(adf.content[0].content[1]).toEqual({ type: 'text', text: 'x', marks: [{ type: 'code' }] });
    expect(adf.content[2].content).toHaveLength(2);
  });
});
