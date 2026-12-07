import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadPieces } from '../loader/index.js';
import { appendLog, repoName } from '../log.js';
import { mapEvents as coreMapEvents } from './core-adapter.js';
import { contextHandler, defaultHandlers } from './handlers.js';

/**
 * @typedef {import('./handlers.js').HandlerResult} HandlerResult
 * @typedef {{mapEvents: (hookType: string, payload: Record<string, any>, opts?: {exec?: import('./core-adapter.js').Exec, projectDir?: string}) => Array<{event: string, data: Record<string, any>}>}} Adapter
 *
 * @typedef {object} RunConfig
 * @property {string[]} [packs]
 * @property {string[]} [profiles]
 * @property {string} [log]
 * @property {string} [projectDir] Claude Code project directory (CLAUDE_PROJECT_DIR): anchors hook state and relative event paths; default the payload cwd.
 * @property {{site: string, credential: string}} [jira] Jira site and credential name for handlers that touch Jira.
 * @property {import('./handlers.js').HandlerContext['review']} [review] Plan reviewer override (tests; defaults to `claude -p`).
 * @property {number} [reviewTimeoutMs]
 * @property {string} [escalateTo] Who the Definition-of-Done escalation tells the agent to ask; default "ask the human owner".
 * @property {import('./dod.js').GitRunner} [git] Git runner override (tests).
 * @property {number} [checkTimeoutMs]
 * @property {import('./core-adapter.js').Exec} [exec] Synchronous `gh` runner for pr.changed detection and review (tests; defaults to execFileSync).
 * @property {number} [prDiffLimit] Characters of PR diff sent to the reviewer.
 * @property {string} [humanOwner] How plan tickets name the human owner.
 * @property {Array<string|Adapter>} [adapters] Module paths (absolute) or adapter objects, after the core adapter.
 * @property {Record<string, (ctx: import('./handlers.js').HandlerContext) => HandlerResult | Promise<HandlerResult>>} [handlers] Overrides on top of the defaults.
 */

/**
 * @typedef {object} HookOutcome
 * @property {object|null} output JSON for stdout, or null for no output.
 * @property {0} exitCode Always 0: infrastructure faults fail open.
 */

/**
 * Combine handler results: any block wins (reasons joined), contexts concatenated.
 * @param {HandlerResult[]} results
 * @returns {{decision: 'allow'|'block', reason?: string, additionalContext?: string}}
 */
export function mergeResults(results) {
  const blocks = results.filter((r) => r.decision === 'block');
  const contexts = results.map((r) => r.additionalContext).filter(Boolean);
  /** @type {{decision: 'allow'|'block', reason?: string, additionalContext?: string}} */
  const merged = { decision: blocks.length > 0 ? 'block' : 'allow' };
  if (blocks.length > 0) merged.reason = blocks.map((r) => r.reason ?? 'blocked').join('\n\n');
  if (contexts.length > 0) merged.additionalContext = contexts.join('\n\n');
  return merged;
}

/**
 * Build the Claude Code hook response. Stop supports only a block; PostToolUse also
 * accepts additionalContext. Returns null when there is nothing to say.
 * @param {string} hookType
 * @param {ReturnType<typeof mergeResults>} merged
 * @returns {object|null}
 */
export function buildResponse(hookType, merged) {
  if (merged.decision === 'block') return { decision: 'block', reason: merged.reason };
  if (hookType === 'PostToolUse' && merged.additionalContext) {
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: merged.additionalContext } };
  }
  return null;
}

/**
 * @param {string|Adapter} a
 * @returns {Promise<Adapter>}
 */
async function loadAdapter(a) {
  if (typeof a !== 'string') return a;
  const mod = await import(pathToFileURL(a).href);
  if (typeof mod.mapEvents !== 'function') throw new Error(`adapter ${a} does not export mapEvents`);
  return mod;
}

/**
 * Run one hook invocation: map the payload to events, dispatch each to its handler,
 * log one line per event, and build the response. Never throws; a fault in a handler
 * or adapter is logged as an escalation and the event allows (fail open).
 * @param {string} hookType `Stop` or `PostToolUse`.
 * @param {Record<string, any>} payload Hook JSON from stdin.
 * @param {RunConfig} [config]
 * @returns {Promise<HookOutcome>}
 */
export async function runHook(hookType, payload, config = {}) {
  const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
  const repo = repoName(cwd);
  const projectDir = config.projectDir || cwd;
  const stateDir = config.log ? dirname(config.log) : join(projectDir, '.bep');
  const handlers = { ...defaultHandlers, ...config.handlers };
  const log = (/** @type {object} */ entry) => {
    try {
      appendLog(config.log, /** @type {any} */ (entry));
    } catch (err) {
      process.stderr.write(`bep: cannot write log: ${err.message}\n`);
    }
  };

  /** @type {Array<{event: string, data: Record<string, any>}>} */
  const events = [];
  try {
    const adapters = [{ mapEvents: coreMapEvents }, ...(await Promise.all((config.adapters ?? []).map(loadAdapter)))];
    for (const a of adapters) events.push(...a.mapEvents(hookType, payload, { exec: config.exec, projectDir }));
  } catch (err) {
    process.stderr.write(`bep: adapter error: ${err.message}\n`);
    log({ event: hookType, repo, checks: [], decision: 'allow', durationMs: 0, escalation: `adapter error: ${err.message}` });
    return { output: null, exitCode: 0 };
  }

  /** @type {import('../loader/index.js').Piece[]|undefined} */
  let pieces;
  const getPieces = () => (pieces ??= loadPieces([...(config.packs ?? []), ...(config.profiles ?? [])]));

  /** @type {HandlerResult[]} */
  const results = [];
  for (const { event, data } of events) {
    const started = performance.now();
    /** @type {HandlerResult} */
    let result;
    try {
      result = await (handlers[event] ?? contextHandler)({ event, data, payload, cwd, projectDir, stateDir, getPieces, jira: config.jira, review: config.review, reviewTimeoutMs: config.reviewTimeoutMs, escalateTo: config.escalateTo, git: config.git, checkTimeoutMs: config.checkTimeoutMs, exec: config.exec, prDiffLimit: config.prDiffLimit, humanOwner: config.humanOwner });
    } catch (err) {
      process.stderr.write(`bep: handler error for ${event}: ${err.message}\n`);
      result = { decision: 'allow', escalation: `handler error: ${err.message}` };
    }
    log({
      event,
      repo,
      checks: result.checks ?? [],
      decision: result.decision,
      durationMs: Math.round(performance.now() - started),
      ...(result.tokens !== undefined && { tokens: result.tokens }),
      ...(result.costUsd !== undefined && { costUsd: result.costUsd }),
      ...(result.escalation !== undefined && { escalation: result.escalation }),
    });
    results.push(result);
  }
  return { output: results.length ? buildResponse(hookType, mergeResults(results)) : null, exitCode: 0 };
}
