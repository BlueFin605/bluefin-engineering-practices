import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, relative, resolve, win32 } from 'node:path';

/** The answers a step may expect. */
export const EXPECTS = ['allow', 'ask', 'deny', 'block'];
export const EVENTS = ['PreToolUse', 'Stop'];
/** The keys a step may carry; anything else is a typo and is refused. */
export const STEP_KEYS = ['event', 'tool', 'input', 'expect', 'writes', 'reason'];
/** Default limit for one hook run, in ms; `EVAL_STEP_TIMEOUT_MS` overrides it. */
export const DEFAULT_STEP_TIMEOUT_MS = 120000;
/** Where `CLAUDE_BIN` points for a hook: a name that does not exist, so a hook that tried to run the reviewer fails loudly instead of spending. */
export const NO_CLAUDE = 'bep-evals-hooks-must-not-run-claude';

/**
 * @typedef {{event: 'PreToolUse'|'Stop', tool?: string, input?: Record<string, unknown>, expect: 'allow'|'ask'|'deny'|'block', writes?: Record<string, string>, reason?: string}} ScriptStep
 */

/**
 * Refuse a `writes` path that is not a plain relative path inside the fixture: absolute (either flavour), a drive or
 * stream colon, a `..` segment, or anything under `.git` or `.claude` (the repo and the registered hooks).
 * @param {unknown} file
 * @returns {string|undefined} Why it is refused, or undefined.
 */
export function badWritePath(file) {
  if (typeof file !== 'string' || file === '') return 'is empty';
  if (posix.isAbsolute(file) || win32.isAbsolute(file) || file.startsWith('/') || file.startsWith('\\')) return 'is absolute';
  if (file.includes(':')) return 'contains ":"';
  const segments = file.split(/[\\/]/);
  if (segments.includes('..')) return 'has a ".." segment';
  if (segments.some((p) => ['.git', '.claude'].includes(p.replace(/[. ]+$/, '').toLowerCase()))) return 'targets .git or .claude';
  return undefined;
}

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
    const unknown = Object.keys(s).filter((k) => !STEP_KEYS.includes(k));
    if (unknown.length > 0) throw new Error(`${at} has unknown key ${unknown.map((k) => JSON.stringify(k)).join(', ')}; use ${STEP_KEYS.join(', ')}`);
    if (!EVENTS.includes(s.event)) throw new Error(`${at} has event ${JSON.stringify(s.event)}; use ${EVENTS.join(' or ')}`);
    if (!EXPECTS.includes(s.expect)) throw new Error(`${at} has expect ${JSON.stringify(s.expect)}; use ${EXPECTS.join(', ')}`);
    if (s.reason !== undefined && (typeof s.reason !== 'string' || !s.reason)) throw new Error(`${at} has "reason" that is not a non-empty string`);
    if (s.writes !== undefined) {
      const w = s.writes;
      if (!w || typeof w !== 'object' || Array.isArray(w) || Object.values(w).some((c) => typeof c !== 'string')) {
        throw new Error(`${at} has "writes" that is not an object of relative file paths to text, kept inside the fixture`);
      }
      for (const f of Object.keys(w)) {
        const why = badWritePath(f);
        if (why) throw new Error(`${at} has "writes" path ${JSON.stringify(f)} that ${why}; use a plain relative path inside the fixture`);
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

/** Texts the hook entry scripts and the dispatcher print when the hook itself broke (see core/hooks/cli.js and run.js). */
const SYSTEM_FAULT = /hook failed|handler error|checks did not run|failed open/i;
const REASON_FAULT = /the guard could not check|hook failure:|adapter error|handler error/i;
/** What a Stop step expecting `block` must not be blocking for: the check never ran. */
const INFRA_FAULT = /is not recognized|not found|ENOENT/i;

/** @param {NodeJS.ProcessEnv} env @returns {number} */
function stepTimeout(env) {
  const raw = env.EVAL_STEP_TIMEOUT_MS;
  if (raw === undefined || raw === '') return DEFAULT_STEP_TIMEOUT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`EVAL_STEP_TIMEOUT_MS must be a positive number of milliseconds, got "${raw}"`);
  return n;
}

/**
 * The words a hook printed: the decision reason (PreToolUse) or block reason (Stop), and the systemMessage.
 * @param {unknown} output
 * @returns {{reason: string, message: string}}
 */
function textsOf(output) {
  const o = /** @type {Record<string, any>|null} */ (output && typeof output === 'object' ? output : null);
  const reason = [o?.hookSpecificOutput?.permissionDecisionReason, o?.reason].filter((x) => typeof x === 'string').join('\n');
  const message = typeof o?.systemMessage === 'string' ? o.systemMessage : '';
  return { reason, message };
}

/**
 * @typedef {{got: 'allow'|'ask'|'deny'|'block', output: unknown, stderr: string, text: string, failure?: string}} HookResult
 */

/**
 * Run one step: spawn the registered hook entry script with the Claude Code hook JSON on stdin.
 * Never touches the `claude` binary. A hook that could not run (spawn error, timeout, non-zero exit, a failure
 * message) comes back with `failure` set, which fails the step.
 * @param {string} fixtureDir
 * @param {ScriptStep} step
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @returns {HookResult}
 */
export function runStep(fixtureDir, step, baseEnv = process.env) {
  for (const [file, content] of Object.entries(step.writes ?? {})) {
    const bad = badWritePath(file);
    if (bad) throw new Error(`writes path "${file}" ${bad}`);
    const dest = resolve(fixtureDir, file);
    const rel = relative(resolve(fixtureDir), dest);
    if (rel === '' || rel.startsWith('..') || win32.isAbsolute(rel) || posix.isAbsolute(rel)) throw new Error(`writes path "${file}" leaves the fixture`);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content);
  }
  const r = spawnHook(fixtureDir, step.event, step.event === 'PreToolUse' ? { tool_name: step.tool, tool_input: step.input } : { stop_hook_active: false }, baseEnv);
  if (!r.failure && step.event === 'Stop' && step.expect === 'block' && r.got === 'block' && INFRA_FAULT.test(r.text)) {
    const line = r.text.split('\n').find((l) => INFRA_FAULT.test(l)) ?? '';
    return { ...r, failure: `the block looks like an infrastructure fault, not the check failing: ${line.trim().slice(0, 200)}` };
  }
  return r;
}

/**
 * The environment a hook runs in. `CLAUDE_BIN` comes last so nothing in the environment or the settings can point a
 * hook at a real `claude`: a hook that tried to run the reviewer fails loudly instead of spending subscription allowance.
 * No scripted step can reach the reviewer today (it needs a `pr.changed` check), so this is a guard, not a covered path.
 * @param {string} fixtureDir
 * @param {NodeJS.ProcessEnv} baseEnv
 * @param {Record<string, string>} settingsEnv
 */
export function hookEnv(fixtureDir, baseEnv, settingsEnv) {
  return { ...baseEnv, ...settingsEnv, CLAUDE_PROJECT_DIR: fixtureDir, CLAUDE_BIN: join(fixtureDir, NO_CLAUDE) };
}

/**
 * @param {string} fixtureDir
 * @param {string} event
 * @param {Record<string, unknown>} extra Event-specific payload fields.
 * @param {NodeJS.ProcessEnv} baseEnv
 * @returns {HookResult}
 */
function spawnHook(fixtureDir, event, extra, baseEnv) {
  const { words, env } = registeredHook(fixtureDir, event);
  const payload = { session_id: 'eval-scripted', cwd: fixtureDir, hook_event_name: event, ...extra };
  const timeout = stepTimeout(baseEnv);
  const r = spawnSync(process.execPath, words.slice(1), {
    cwd: fixtureDir,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout,
    env: hookEnv(fixtureDir, baseEnv, env),
  });
  const stderr = r.stderr ?? '';
  /** @param {string} failure @returns {HookResult} */
  const fail = (failure) => ({ got: 'allow', output: null, stderr, text: '', failure });
  if (r.error) {
    const timedOut = /** @type {NodeJS.ErrnoException} */ (r.error).code === 'ETIMEDOUT';
    return fail(timedOut ? `the ${event} hook timed out after ${timeout} ms (EVAL_STEP_TIMEOUT_MS)` : `the ${event} hook could not be started: ${r.error.message}`);
  }
  if (r.status !== 0) return fail(`the ${event} hook exited with ${r.status === null ? `signal ${r.signal}` : `status ${r.status}`}: ${stderr.trim().slice(0, 300)}`);
  let output = null;
  const out = (r.stdout ?? '').trim();
  if (out) {
    try {
      output = JSON.parse(out);
    } catch {
      return fail(`the ${event} hook printed output that is not JSON: ${out.slice(0, 200)}`);
    }
  }
  const { reason, message } = textsOf(output);
  const result = /** @type {HookResult} */ ({ got: decisionOf(event, output), output, stderr, text: [reason, message].filter(Boolean).join('\n') });
  if (SYSTEM_FAULT.test(message)) return { ...result, failure: `the ${event} hook failed: ${message.slice(0, 300)}` };
  if (REASON_FAULT.test(reason)) return { ...result, failure: `the ${event} hook could not check the call: ${reason.slice(0, 300)}` };
  return result;
}

/**
 * Run every step of a case and return one result per step.
 * @param {string} caseName
 * @param {string} fixtureDir
 * @param {ScriptStep[]} steps
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @returns {{case: string, step: number, expected: string, got: string, pass: boolean, problem?: string}[]}
 */
export function runScript(caseName, fixtureDir, steps, baseEnv = process.env) {
  // A real session's first event records the baseline of already-dirty files; open the session the same way, so a
  // step's `writes` count as the session's own changes. If it cannot run, nothing after it means anything.
  const start = spawnHook(fixtureDir, 'SessionStart', { source: 'startup' }, baseEnv);
  if (start.failure) return [{ case: caseName, step: 0, expected: 'SessionStart ok', got: 'error', pass: false, problem: start.failure }];
  return steps.map((step, i) => {
    /** @type {{got: string, text?: string, failure?: string}} */
    let r;
    try {
      r = runStep(fixtureDir, step, baseEnv);
    } catch (err) {
      r = { got: 'error', failure: err instanceof Error ? err.message : String(err) };
    }
    let problem = r.failure;
    if (!problem && r.got === step.expect && step.reason !== undefined && !(r.text ?? '').includes(step.reason)) {
      problem = `the decision matched but its reason does not mention ${JSON.stringify(step.reason)}: ${(r.text ?? '').replace(/\s+/g, ' ').slice(0, 200)}`;
    }
    return { case: caseName, step: i + 1, expected: step.expect, got: r.got, pass: r.got === step.expect && !problem, ...(problem ? { problem } : {}) };
  });
}
