import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUDIT_TTL_MS, auditAdvisory } from './session-audit.js';
import { mapEvents } from './core-adapter.js';
import { hasBaseline } from './session-files.js';
import { runHook } from './run.js';

vi.setConfig({ testTimeout: 60000, hookTimeout: 60000 });

let base;
let work;
let state;
const git = (args, cwd = work) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, stdio: 'pipe' });
const write = (file, text, cwd = base) => {
  mkdirSync(join(cwd, file, '..'), { recursive: true });
  writeFileSync(join(cwd, file), text);
};

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'bep-audit-')).replace(/\\/g, '/');
  work = `${base}/work`;
  state = `${base}/.bep`;
  // The audit check appends a line to a counter file, then fails when FAIL exists in the repo root.
  write('audit.js', `const fs=require('fs');fs.appendFileSync('${base}/runs.txt',process.cwd()+'\\n');if(fs.existsSync('FAIL')){console.error('no CODEOWNERS');process.exit(1);}\n`);
  write('pack/audit.md', `---\nid: repo-protection\nevents: [session.started]\ncheck: node ${base}/audit.js\nwhy: Without it the repo is unprotected.\n---\nAudit.\n`);
  write('pack/other.md', '---\nid: other\nevents: [session.started]\n---\nText only.\n');
  mkdirSync(work);
  git(['init', '-q', '-b', 'feature/x'], work);
  git(['config', 'user.email', 't@example.com']);
  git(['config', 'user.name', 'T']);
  git(['remote', 'add', 'origin', 'https://github.com/acme/widgets.git']);
  write('a.txt', 'x\n', work);
  git(['add', '.']);
  git(['commit', '-q', '-m', 'seed']);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const config = (extra = {}) => ({ packs: [`${base}/pack`], log: `${state}/events.jsonl`, projectDir: work, deadlineMs: 60000, ...extra });
const start = (extra = {}, payload = {}) => runHook('SessionStart', { session_id: 's1', cwd: work, source: 'startup', ...payload }, config(extra));
const runs = () => (existsSync(`${base}/runs.txt`) ? readFileSync(`${base}/runs.txt`, 'utf8').trim().split('\n').length : 0);
const ageAudit = (ms) => {
  const f = `${state}/repo-audit.json`;
  const j = JSON.parse(readFileSync(f, 'utf8'));
  for (const r of Object.values(j.repos)) r.at -= ms;
  writeFileSync(f, JSON.stringify(j));
};

describe('SessionStart mapping', () => {
  it('maps SessionStart to session.started with the source and cwd', () => {
    expect(mapEvents('SessionStart', { cwd: '/w', source: 'resume' })).toEqual([{ event: 'session.started', data: { source: 'resume', repoDir: '/w' } }]);
  });
  it('tolerates a payload with no source', () => {
    expect(mapEvents('SessionStart', { cwd: '/w' })[0].data.source).toBeUndefined();
  });
});

describe('session.started audit', () => {
  it('runs the check, allows, and tells the model about a failure through additionalContext', async () => {
    write('FAIL', '1', work);
    const out = (await start()).output;
    expect(out.decision).toBeUndefined();
    expect(out.hookSpecificOutput.hookEventName).toBe('SessionStart');
    expect(out.hookSpecificOutput.additionalContext).toContain('repo-protection');
    expect(out.hookSpecificOutput.additionalContext).toContain('no CODEOWNERS');
    expect(out.hookSpecificOutput.additionalContext).toContain('tell the human');
    expect(runs()).toBe(1);
  });

  it('reports no audit problem when the audit passes, and logs an allow', async () => {
    const r = await start();
    // Only the session guidance is delivered: no audit report.
    expect(r.output.hookSpecificOutput.additionalContext).not.toContain('Repository audit');
    expect(runs()).toBe(1);
    const lines = readFileSync(`${state}/events.jsonl`, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines[0]).toMatchObject({ event: 'session.started', decision: 'allow' });
  });

  it('runs at most once per repo per 24 hours, and again after that', async () => {
    await start();
    await start({}, { session_id: 's2' });
    expect(runs()).toBe(1);
    ageAudit(AUDIT_TTL_MS + 1000);
    await start({}, { session_id: 's3' });
    expect(runs()).toBe(2);
  });

  it('repeats a cached failure within the window without re-running the check', async () => {
    write('FAIL', '1', work);
    await start();
    const again = (await start({}, { session_id: 's2' })).output;
    expect(runs()).toBe(1);
    expect(again.hookSpecificOutput.additionalContext).toContain('no CODEOWNERS');
  });

  it('skips a repo whose origin is not on GitHub', async () => {
    git(['remote', 'set-url', 'origin', 'https://example.org/acme/widgets.git']);
    const r = await start();
    expect(r.output.hookSpecificOutput.additionalContext).not.toContain('Repository audit');
    expect(runs()).toBe(0);
  });

  it('audits an initialised submodule that has a GitHub origin, not only the top repo', async () => {
    const sub = `${base}/subsrc`;
    mkdirSync(sub);
    git(['init', '-q', '-b', 'main'], sub);
    git(['config', 'user.email', 't@example.com'], sub);
    git(['config', 'user.name', 'T'], sub);
    write('s.txt', 'x\n', sub);
    git(['add', '.'], sub);
    git(['commit', '-q', '-m', 'seed'], sub);
    git(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'mod']);
    git(['remote', 'set-url', 'origin', 'https://github.com/acme/mod.git'], `${work}/mod`);
    git(['commit', '-q', '-m', 'sub']);
    await start();
    expect(runs()).toBe(2);
  });

  it('fails open when the check cannot run at all', async () => {
    write('pack/audit.md', '---\nid: repo-protection\nevents: [session.started]\ncheck: node does-not-exist.js\nwhy: Without it the repo is unprotected.\n---\nAudit.\n');
    const r = await start();
    expect(r.exitCode).toBe(0);
    expect(r.output.decision).toBeUndefined();
    expect(r.output.hookSpecificOutput.additionalContext).toContain('repo-protection');
  });

  it('takes the session-files baseline at SessionStart', async () => {
    await start();
    expect(hasBaseline({ cwd: work, projectDir: work, stateDir: state, payload: { session_id: 's1' } })).toBe(true);
  });

  it('does not block or write audit state when no piece carries a check', async () => {
    rmSync(`${base}/pack/audit.md`);
    const r = await start();
    expect(r.output.decision).toBeUndefined();
    expect(r.output.hookSpecificOutput.additionalContext).toContain('## Practice: other');
    expect(existsSync(`${state}/repo-audit.json`)).toBe(false);
  });
});

describe('checks that run every session', () => {
  beforeEach(() => {
    rmSync(`${base}/pack/audit.md`);
    write('pack/folders.md', `---\nid: folders\nevents: [session.started]\nevery: session\ncheck: node ${base}/audit.js\nwhy: Old folders mislead.\n---\nFolders.\n`);
  });

  it('runs at each new session in the project repo, with no cached result and no PR advisory', async () => {
    write('FAIL', '1', work);
    const out = (await start()).output.hookSpecificOutput.additionalContext;
    expect(out).toContain('Local folders');
    expect(out).toContain('no CODEOWNERS');
    await start({}, { session_id: 's2', source: 'resume' });
    expect(runs()).toBe(2);
    expect(auditAdvisory({ stateDir: state, cwd: work }, work)).toBe('');
  });

  it('says so when the check times out, and still allows', async () => {
    write('audit.js', 'setTimeout(() => {}, 30000);');
    const r = await start({ checkTimeoutMs: 1000 });
    expect(r.exitCode).toBe(0);
    expect(readFileSync(`${state}/events.jsonl`, 'utf8')).toContain('local folder check did not finish: folders');
  });

  it('reports beside the daily audit, and only the audit is cached', async () => {
    write('daily.js', "console.error('no ruleset');process.exit(1);");
    write('pack/audit.md', `---\nid: daily\nevents: [session.started]\ncheck: node ${base}/daily.js\nwhy: w.\n---\nAudit.\n`);
    write('FAIL', '1', work);
    const out = (await start()).output.hookSpecificOutput.additionalContext;
    expect(out).toContain('no ruleset');
    expect(out).toContain('no CODEOWNERS');
    const cached = readFileSync(`${state}/repo-audit.json`, 'utf8');
    expect(cached).toContain('no ruleset');
    expect(cached).not.toContain('no CODEOWNERS');
  });

  it('does not run again when a session is compacted', async () => {
    await start({}, { source: 'compact' });
    expect(runs()).toBe(0);
  });

  it('reports nothing once the folders are tidy, and needs no GitHub origin', async () => {
    git(['remote', 'remove', 'origin']);
    expect((await start()).output.hookSpecificOutput.additionalContext).not.toContain('Local folders');
    expect(runs()).toBe(1);
  });
});

describe('auditAdvisory', () => {
  it('is empty with no audit record', () => {
    expect(auditAdvisory({ stateDir: state, cwd: work }, work)).toBe('');
  });

  it('reports the last audit result, failing or passing', async () => {
    write('FAIL', '1', work);
    await start();
    const failing = auditAdvisory({ stateDir: state, cwd: work }, work);
    expect(failing).toContain('Repository settings audit');
    expect(failing).toContain('advisory');
    expect(failing).toContain('no CODEOWNERS');
    rmSync(`${work}/FAIL`);
    ageAudit(AUDIT_TTL_MS + 1000);
    await start({}, { session_id: 's2' });
    expect(auditAdvisory({ stateDir: state, cwd: work }, work)).toContain('passed');
  });
});
