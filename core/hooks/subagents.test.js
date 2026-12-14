import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_RUNNING_MS, runningAgents, startAgent, stopAgent } from './agents.js';
import { mapEvents } from './core-adapter.js';
import { runHook } from './run.js';
import { summarize } from '../log-summary.js';

vi.setConfig({ testTimeout: 60000, hookTimeout: 60000 });

let base;
let work;
let state;
const git = (args, cwd = work) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', windowsHide: true, stdio: 'pipe' });
const write = (file, text, cwd = work) => {
  mkdirSync(join(cwd, file, '..'), { recursive: true });
  writeFileSync(join(cwd, file), text);
};

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'bep-sub-')).replace(/\\/g, '/');
  work = `${base}/work`;
  state = `${base}/.bep`;
  // A "lint" that fails when any .js file in the package holds the word BAD.
  write('lint.js', "const fs=require('fs');process.exit(fs.readdirSync('.').some((f)=>f.endsWith('.js')&&fs.readFileSync(f,'utf8').includes('BAD'))?1:0);\n", base);
  write('pack/lint.md', `---\nid: lint\nevents: [task.closing]\npaths: ["**/*.js"]\ncheck: node ${base}/lint.js\n---\nLint.\n`, base);
  mkdirSync(work);
  git(['init', '-q', '-b', 'feature/x'], work);
  git(['config', 'user.email', 't@example.com']);
  git(['config', 'user.name', 'T']);
  for (const p of ['main-pkg', 'sub-pkg']) {
    write(`${p}/package.json`, '{}\n');
    write(`${p}/x.js`, 'seed\n');
  }
  git(['add', '.']);
  git(['commit', '-q', '-m', 'seed']);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const config = () => ({ packs: [`${base}/pack`], log: `${state}/events.jsonl`, projectDir: work, deadlineMs: 60000 });
const hook = (type, payload) => runHook(type, { session_id: 's1', cwd: work, ...payload }, config());
const edit = (file, text, extra = {}) => {
  write(file, text);
  return hook('PostToolUse', { tool_name: 'Edit', tool_input: { file_path: `${work}/${file}` }, ...extra });
};
const SUB = { agent_id: 'a1', agent_type: 'general-purpose' };
const logged = () => readFileSync(`${state}/events.jsonl`, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

describe('running-subagent registry', () => {
  const ctx = () => ({ cwd: work, stateDir: state });
  it('SubagentStart adds and SubagentStop removes an agent id, per session', () => {
    startAgent(ctx(), { session_id: 's1', agent_id: 'a1', agent_type: 'Explore' });
    startAgent(ctx(), { session_id: 's1', agent_id: 'a2' });
    startAgent(ctx(), { session_id: 's2', agent_id: 'b1' });
    expect([...runningAgents(ctx(), 's1')].sort()).toEqual(['a1', 'a2']);
    stopAgent(ctx(), { session_id: 's1', agent_id: 'a1' });
    expect([...runningAgents(ctx(), 's1')]).toEqual(['a2']);
    expect([...runningAgents(ctx(), 's2')]).toEqual(['b1']);
    expect(JSON.parse(readFileSync(`${state}/agents.json`, 'utf8')).sessions.s1.running.a2.started).toBeTypeOf('number');
  });
  it('ignores payloads without session or agent id, and stops counting a stale agent', () => {
    startAgent(ctx(), { agent_id: 'a1' });
    startAgent(ctx(), { session_id: 's1' });
    expect(existsSync(`${state}/agents.json`)).toBe(false);
    startAgent(ctx(), { session_id: 's1', agent_id: 'old' }, 1000);
    expect(runningAgents(ctx(), 's1', 1000 + MAX_RUNNING_MS).has('old')).toBe(true);
    expect(runningAgents(ctx(), 's1', 1000 + MAX_RUNNING_MS + 1).has('old')).toBe(false);
  });
});

describe('core adapter', () => {
  it('maps SubagentStop to task.closing with the agent id, SubagentStart to nothing', () => {
    expect(mapEvents('SubagentStop', { agent_id: 'a1', agent_type: 'Explore', stop_hook_active: true })).toEqual([{ event: 'task.closing', data: { stopHookActive: true, agentId: 'a1', agentType: 'Explore' } }]);
    expect(mapEvents('SubagentStop', {})).toEqual([]);
    expect(mapEvents('SubagentStart', { agent_id: 'a1' })).toEqual([]);
  });
});

describe('recorded sequence: SubagentStart, edits, Stop, SubagentStop', () => {
  it('lint failure in a running subagent file allows the main Stop with a message and logs deferred', async () => {
    await hook('SubagentStart', SUB);
    await edit('sub-pkg/x.js', 'BAD\n', SUB);
    const out = await hook('Stop', {});
    expect(out.output.decision).toBeUndefined();
    expect(out.output.systemMessage).toMatch(/not blocking.*general-purpose/s);
    expect(out.output.systemMessage).toMatch(/lint/);
    const last = logged().filter((e) => e.event === 'task.closing').pop();
    expect(last.decision).toBe('deferred');
    expect(summarize(logged().map((e) => JSON.stringify(e))).all.deferred).toBe(1);
  });

  it('the same failure in the main agent file still blocks', async () => {
    await hook('SubagentStart', SUB);
    await edit('main-pkg/x.js', 'BAD\n');
    const out = await hook('Stop', {});
    expect(out.output.decision).toBe('block');
    expect(out.output.reason).toMatch(/Check failed \(lint\)/);
  });

  it('own failure blocks while the subagent failure is mentioned only as advice', async () => {
    await hook('SubagentStart', SUB);
    await edit('sub-pkg/x.js', 'BAD\n', SUB);
    await edit('main-pkg/x.js', 'BAD\n');
    const out = await hook('Stop', {});
    expect(out.output.decision).toBe('block');
    expect(out.output.reason).toMatch(/main-pkg/);
    expect(out.output.reason).not.toMatch(/sub-pkg/);
  });

  it('a clean subagent file never defers anything', async () => {
    await hook('SubagentStart', SUB);
    await edit('sub-pkg/x.js', 'fine\n', SUB);
    const out = await hook('Stop', {});
    expect(out.output).toBeNull();
    expect(logged().filter((e) => e.event === 'task.closing').pop().decision).toBe('allow');
  });

  it('SubagentStop gates that subagent files and blocks it; the subagent stays running', async () => {
    await hook('SubagentStart', SUB);
    await edit('sub-pkg/x.js', 'BAD\n', SUB);
    await edit('main-pkg/x.js', 'BAD\n');
    const out = await hook('SubagentStop', SUB);
    expect(out.output.decision).toBe('block');
    expect(out.output.reason).toMatch(/sub-pkg/);
    expect(out.output.reason).not.toMatch(/main-pkg/);
    expect(runningAgents({ cwd: work, stateDir: state }, 's1').has('a1')).toBe(true);
  });

  it('after a clean SubagentStop the agent is retired and its files are the main agent own', async () => {
    await hook('SubagentStart', SUB);
    await edit('sub-pkg/x.js', 'fine\n', SUB);
    expect((await hook('SubagentStop', SUB)).output).toBeNull();
    expect(runningAgents({ cwd: work, stateDir: state }, 's1').size).toBe(0);
    write('sub-pkg/x.js', 'BAD\n');
    const out = await hook('Stop', {});
    expect(out.output.decision).toBe('block');
  });

  it('a subagent that never stopped does not defer forever: its files block once the agent is stale', async () => {
    startAgent({ cwd: work, stateDir: state }, { session_id: 's1', agent_id: 'a1', agent_type: 'general-purpose' }, Date.now() - MAX_RUNNING_MS - 1000);
    await edit('sub-pkg/x.js', 'BAD\n', SUB);
    expect((await hook('Stop', {})).output.decision).toBe('block');
  });

  it('SubagentStop does not run the plan check or touch the main loop-guard files', async () => {
    await hook('SubagentStart', SUB);
    const out = await hook('SubagentStop', SUB);
    expect(out.output).toBeNull();
  });
});
