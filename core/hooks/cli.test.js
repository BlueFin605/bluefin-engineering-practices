import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const stop = join(dirname(fileURLToPath(import.meta.url)), 'stop.js');
const cli = join(dirname(fileURLToPath(import.meta.url)), 'cli.js');

describe('BEP_REVIEWER early exit', () => {
  it('main() exits 0 silently without reading stdin or loading config', () => {
    const code = `import(${JSON.stringify(pathToFileURL(cli).href)}).then((m) => m.main('Stop', ['--bogus']))`;
    const r = spawnSync(process.execPath, ['-e', code], { env: { ...process.env, BEP_REVIEWER: '1' }, input: 'not json', encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('');
  });

  it('stop.js exits 0 silently inside a reviewer session', () => {
    const r = spawnSync(process.execPath, [stop], { env: { ...process.env, BEP_REVIEWER: '1' }, input: 'not json', encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout + r.stderr).toBe('');
  });
});

describe('missing --jira-config', () => {
  it('still runs the other handlers (Stop blocks on a missing plan.yaml) and shows a systemMessage', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bep-cli-')).replace(/[\\]/g, '/');
    try {
      const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
      const planDir = 'aidlc/spaces/default/intents/261126-sample-intent/inception/delivery-planning';
      const run = (hook, payload) => spawnSync(process.execPath, [join(dirname(stop), hook), '--pack', join(root, 'practices'), '--adapter', join(root, 'adapters', 'aidlc', 'index.js'), '--log', join(dir, '.bep', 'log.jsonl'), '--jira-config', join(dir, 'nope.json')], { input: JSON.stringify({ cwd: dir, ...payload }), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: dir } });
      mkdirSync(join(dir, '.bep'), { recursive: true });
      writeFileSync(join(dir, '.bep', 'pending-plans.json'), JSON.stringify({ pending: { [`${planDir}/plan.yaml`]: 0 } }));
      const post = run('post-tool-use.js', { hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: `${dir}/${planDir}/bolt-plan.md` }, tool_response: {} });
      expect(post.stderr).not.toContain('failed open');
      expect(JSON.parse(post.stdout.trim().split('\n').pop()).systemMessage).toContain('cannot read jira config');
      const s = run('stop.js', { hook_event_name: 'Stop', stop_hook_active: false });
      expect(s.stderr).not.toContain('failed open');
      expect(s.stdout).toContain('plan.yaml');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000); // starts two hook processes

  it('a genuinely unexpected failure also emits a systemMessage on stdout', () => {
    const r = spawnSync(process.execPath, [stop, '--bogus'], { input: '{}', encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('failed open');
    expect(JSON.parse(r.stdout).systemMessage).toContain('unknown option');
  });

  it('a PreToolUse failure asks instead of allowing', () => {
    const r = spawnSync(process.execPath, [stop.replace('stop.js', 'pre-tool-use.js'), '--bogus'], { input: '{}', encoding: 'utf8' });
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.hookSpecificOutput).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'ask' });
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('unknown option');
  });
});
