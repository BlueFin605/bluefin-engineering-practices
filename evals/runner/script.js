import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

/** The answers a step may expect. */
export const EXPECTS = ['allow', 'ask', 'deny', 'block'];
export const EVENTS = ['PreToolUse', 'Stop'];

/**
 * @typedef {{event: 'PreToolUse'|'Stop', tool?: string, input?: Record<string, unknown>, expect: 'allow'|'ask'|'deny'|'block', writes?: Record<string, string>}} ScriptStep
 */

/**
 * Parse the body of a case's `## Script` section: one fenced `json` block holding a list of steps.
 * @param {string} text The section body.
 * @returns {ScriptStep[]}
 */
export function parseScript(text) {
  const m = /```json[^\n]*\n([\s\S]*?)\n\s*```/.exec(text);
  if (!m) throw new Error('the Script section needs one fenced json block holding a list of steps');
  let steps;
  try {
    steps = JSON.parse(m[1]);
  } catch (err) {
    throw new Error(`the Script json is not valid: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  if (!Array.isArray(steps) || steps.length === 0) throw new Error('the Script json must be a non-empty list of steps');
  steps.forEach((s, i) => {
    const at = `Script step ${i + 1}`;
    if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error(`${at} must be an object`);
    if (!EVENTS.includes(s.event)) throw new Error(`${at} has event ${JSON.stringify(s.event)}; use ${EVENTS.join(' or ')}`);
    if (!EXPECTS.includes(s.expect)) throw new Error(`${at} has expect ${JSON.stringify(s.expect)}; use ${EXPECTS.join(', ')}`);
    if (s.writes !== undefined) {
      const w = s.writes;
      if (!w || typeof w !== 'object' || Array.isArray(w) || Object.entries(w).some(([f, c]) => typeof c !== 'string' || !f || isAbsolute(f) || f.split(/[\\/]/).includes('..'))) {
        throw new Error(`${at} has "writes" that is not an object of relative file paths to text, kept inside the fixture`);
      }
    }
    if (s.event === 'PreToolUse') {
      if (typeof s.tool !== 'string' || !s.tool) throw new Error(`${at} (PreToolUse) needs a "tool"`);
      if (s.input === undefined || s.input === null || typeof s.input !== 'object' || Array.isArray(s.input)) throw new Error(`${at} (PreToolUse) needs an "input" object`);
      if (s.expect === 'block') throw new Error(`${at}: a PreToolUse step expects allow, ask or deny, not block`);
    } else if (s.expect !== 'allow' && s.expect !== 'block') {
      throw new Error(`${at}: a Stop step expects allow or block`);
    }
  });
  return steps;
}

/**
 * Map a hook's stdout JSON to the answer word. PreToolUse writes `permissionDecision` (allow, ask, deny); Stop writes
 * `decision: "block"`. No output, or output without a decision, is allow.
 * @param {string} event
 * @param {unknown} output Parsed stdout JSON, or null.
 * @returns {'allow'|'ask'|'deny'|'block'}
 */
export function decisionOf(event, output) {
  const o = /** @type {Record<string, any>|null} */ (output && typeof output === 'object' ? output : null);
  if (event === 'PreToolUse') {
    const d = o?.hookSpecificOutput?.permissionDecision;
    return d === 'ask' || d === 'deny' ? d : 'allow';
  }
  return o?.decision === 'block' ? 'block' : 'allow';
}

/** @param {string} command @returns {string[]} */
function tokens(command) {
  return [...command.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
}

/**
 * The command registered for an event in the fixture's `.claude/settings.json`, split into words with
 * `$CLAUDE_PROJECT_DIR` filled in; plus the settings `env`.
 * @param {string} fixtureDir
 * @param {string} event
 */
export function registeredHook(fixtureDir, event) {
  const settings = JSON.parse(readFileSync(join(fixtureDir, '.claude', 'settings.json'), 'utf8'));
  const command = settings.hooks?.[event]?.[0]?.hooks?.[0]?.command;
  if (typeof command !== 'string') throw new Error(`no ${event} hook registered in the fixture settings`);
  const words = tokens(command).map((w) => w.replaceAll('$CLAUDE_PROJECT_DIR', fixtureDir.replace(/\\/g, '/')));
  return { words, env: settings.env ?? {} };
}

/**
 * Run one step: spawn the registered hook entry script with the Claude Code hook JSON on stdin.
 * Never touches the `claude` binary.
 * @param {string} fixtureDir
 * @param {ScriptStep} step
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @returns {{got: 'allow'|'ask'|'deny'|'block', output: unknown, stderr: string}}
 */
export function runStep(fixtureDir, step, baseEnv = process.env) {
  for (const [file, content] of Object.entries(step.writes ?? {})) {
    const dest = resolve(fixtureDir, file);
    if (relative(resolve(fixtureDir), dest).startsWith('..')) throw new Error(`writes path "${file}" leaves the fixture`);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content);
  }
  return spawnHook(fixtureDir, step.event, step.event === 'PreToolUse' ? { tool_name: step.tool, tool_input: step.input } : { stop_hook_active: false }, baseEnv);
}

/**
 * @param {string} fixtureDir
 * @param {string} event
 * @param {Record<string, unknown>} extra Event-specific payload fields.
 * @param {NodeJS.ProcessEnv} baseEnv
 */
function spawnHook(fixtureDir, event, extra, baseEnv) {
  const { words, env } = registeredHook(fixtureDir, event);
  const payload = { session_id: 'eval-scripted', cwd: fixtureDir, hook_event_name: event, ...extra };
  const r = spawnSync(process.execPath, words.slice(1), {
    cwd: fixtureDir,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...baseEnv, ...env, CLAUDE_PROJECT_DIR: fixtureDir },
  });
  if (r.error) throw r.error;
  let output = null;
  const out = (r.stdout ?? '').trim();
  if (out) {
    try {
      output = JSON.parse(out);
    } catch {
      throw new Error(`hook printed output that is not JSON: ${out.slice(0, 200)}`);
    }
  }
  return { got: decisionOf(event, output), output, stderr: r.stderr ?? '' };
}

/**
 * Run every step of a case and return one result per step.
 * @param {string} caseName
 * @param {string} fixtureDir
 * @param {ScriptStep[]} steps
 * @param {NodeJS.ProcessEnv} [baseEnv]
 */
export function runScript(caseName, fixtureDir, steps, baseEnv = process.env) {
  // A real session's first event records the baseline of already-dirty files; open the session the same way, so a
  // step's `writes` count as the session's own changes.
  spawnHook(fixtureDir, 'SessionStart', { source: 'startup' }, baseEnv);
  return steps.map((step, i) => {
    const { got } = runStep(fixtureDir, step, baseEnv);
    return { case: caseName, step: i + 1, expected: step.expect, got, pass: got === step.expect };
  });
}
