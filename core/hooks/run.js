import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadPieces } from '../loader/index.js';
import { appendLog, REASON_MAX, repoName, truncate } from '../log.js';
import { initiativeOfRepo } from './initiative.js';
import { mapEvents as coreMapEvents } from './core-adapter.js';
import { contextHandler, defaultHandlers } from './handlers.js';
import { deliversAsContext, deliversInReason, eventGuidance, reasonGuidance, sessionGuidance } from './guidance.js';
import { DEFAULT_DEADLINE_MS } from './limits.js';
import { findProjectRoot, projectRoot, readJson, writeJsonAtomic } from '../state.js';
import { defaultGit, scanRepos } from './dod.js';
import { startAgent, stopAgent } from './agents.js';
import { finalizeSession, hasBaseline, recordEdit, recordSnapshot, takeHeads, takeRemotes, takeSnapshot } from './session-files.js';
import { rmSync } from 'node:fs';

/**
 * @typedef {import('./handlers.js').HandlerResult} HandlerResult
 * @typedef {{mapEvents: (hookType: string, payload: Record<string, any>, opts?: {exec?: import('./core-adapter.js').Exec, projectDir?: string, deadline?: number, sleep?: (ms: number) => void}) => Array<{event: string, data: Record<string, any>}>}} Adapter
 *
 * @typedef {object} RunConfig
 * @property {string[]} [packs]
 * @property {string[]} [profiles]
 * @property {string} [log]
 * @property {string} [projectDir] Claude Code project directory (CLAUDE_PROJECT_DIR): anchors hook state and relative event paths; default the outermost repository holding the payload cwd (see `findProjectRoot`).
 * @property {{site: string, credential: string}} [jira] Jira site and credential name for handlers that touch Jira.
 * @property {import('./initiative.js').RepoInitiatives[]} [repos] Per-repo Jira initiative config (see `--repo-config-dir`).
 * @property {string} [jiraProblem] Why `jira` is unset although a Jira config was named; shown to the human once per distinct problem.
 * @property {import('./handlers.js').HandlerContext['review']} [review] Plan reviewer override (tests; defaults to `claude -p`).
 * @property {number} [reviewTimeoutMs]
 * @property {string} [escalateTo] Who the Definition-of-Done escalation tells the agent to ask; default "ask the human owner".
 * @property {import('./dod.js').GitRunner} [git] Git runner override (tests).
 * @property {number} [checkTimeoutMs]
 * @property {number} [deadlineMs] Total time this hook run may spend (default 270000, inside the 300s hook timeout).
 * @property {(ms: number) => void} [sleep] Blocking pause between `gh` retries (tests inject a no-op; defaults to a real sleep).
 * @property {import('./core-adapter.js').Exec} [exec] Synchronous `gh` runner for pr.changed detection and review (tests; defaults to execFileSync).
 * @property {number} [prDiffLimit] Characters of PR diff sent to the reviewer.
 * @property {import('./config.js').PrSizeConfig} [prSize] pr-size check settings (limit, exclude, exceptionLabel).
 * @property {string} [humanOwner] How plan tickets name the human owner.
 * @property {string} [humanLabel] Jira label for human-owned tasks.
 * @property {string} [trailerKey] Commit trailer key that names the ticket (default `Kanban`).
 * @property {Partial<import('./config.js').StatusNames>} [statuses] Tracker status names that differ from the defaults.
 * @property {string[]} [protectedBranches] Protected branch names (default `master`, `main`).
 * @property {string[]} [humanOnlyCommands] Extra command prefixes only the human may run.
 * @property {string[]} [askCommands] Command prefixes that ask the human for approval.
 * @property {string[]} [configWarnings] Bad config values that were ignored; shown once.
 * @property {Array<string|Adapter>} [adapters] Module paths (absolute) or adapter objects, after the core adapter.
 * @property {Record<string, (ctx: import('./handlers.js').HandlerContext) => HandlerResult | Promise<HandlerResult>>} [handlers] Overrides on top of the defaults.
 */

/**
 * @typedef {object} HookOutcome
 * @property {object|null} output JSON for stdout, or null for no output.
 * @property {0} exitCode Always 0: infrastructure faults fail open (ask, on PreToolUse).
 */

/**
 * The reason shown when a PreToolUse guard could not run: the human decides whether the call goes ahead unchecked.
 * @param {string} what
 */
export function askUnchecked(what) {
  return `bep: the guard could not check this call (${what}); approve it only if you know it is safe.`;
}

/**
 * Combine handler results: any block wins (reasons joined); otherwise any ask wins (reasons joined); otherwise allow.
 * Contexts and system messages are concatenated.
 * @param {HandlerResult[]} results
 * @returns {{decision: 'allow'|'block'|'ask', reason?: string, additionalContext?: string, systemMessage?: string}}
 */
export function mergeResults(results) {
  const blocks = results.filter((r) => r.decision === 'block');
  const contexts = results.map((r) => r.additionalContext).filter(Boolean);
  const messages = results.map((r) => r.systemMessage).filter(Boolean);
  const asks = results.filter((r) => r.decision === 'ask');
  /** @type {{decision: 'allow'|'block'|'ask', reason?: string, additionalContext?: string, systemMessage?: string}} */
  const merged = { decision: blocks.length > 0 ? 'block' : asks.length > 0 ? 'ask' : 'allow' };
  if (blocks.length > 0) merged.reason = blocks.map((r) => r.reason ?? 'blocked').join('\n\n');
  else if (asks.length > 0) merged.reason = asks.map((r) => r.reason ?? 'needs your approval').join('\n\n');
  if (contexts.length > 0) merged.additionalContext = contexts.join('\n\n');
  if (messages.length > 0) merged.systemMessage = messages.join('\n');
  return merged;
}

/**
 * Build the Claude Code hook response. A block is `{decision, reason}`; PostToolUse also accepts
 * additionalContext. A `systemMessage` (top-level, shown to the user) rides along on any response,
 * so a loop-guard give-up that allows is still seen. Returns null when there is nothing to say.
 * @param {string} hookType
 * @param {ReturnType<typeof mergeResults>} merged
 * @returns {object|null}
 */
export function buildResponse(hookType, merged) {
  const message = merged.systemMessage ? { systemMessage: merged.systemMessage } : {};
  if (merged.decision === 'block' && hookType === 'PreToolUse') {
    return { hookSpecificOutput: { hookEventName: hookType, permissionDecision: 'deny', permissionDecisionReason: merged.reason }, ...message };
  }
  if (merged.decision === 'ask' && hookType === 'PreToolUse') {
    return { hookSpecificOutput: { hookEventName: hookType, permissionDecision: 'ask', permissionDecisionReason: merged.reason }, ...message };
  }
  if (merged.decision === 'block') return { decision: 'block', reason: merged.reason, ...message };
  if ((hookType === 'PostToolUse' || hookType === 'SessionStart') && merged.additionalContext) {
    return { hookSpecificOutput: { hookEventName: hookType, additionalContext: merged.additionalContext }, ...message };
  }
  return merged.systemMessage ? message : null;
}

/**
 * Show a Jira config problem once per distinct problem: a marker in the state dir holds the last
 * problem shown; a new or changed problem returns a message and rewrites it, a fixed config clears it.
 * @param {string} stateDir
 * @param {string|undefined} problem
 * @returns {string|undefined} The systemMessage to show, if any.
 */
function jiraProblemNotice(stateDir, problem) {
  const marker = join(stateDir, 'jira-config-problem.json');
  try {
    if (!problem) {
      rmSync(marker, { force: true });
      return undefined;
    }
    if (readJson(marker, {}).problem === problem) return undefined;
    writeJsonAtomic(marker, { problem });
  } catch {
    // A marker we cannot write must not hide the problem: show it (possibly again) rather than stay silent.
  }
  return `bep: Jira is disabled for this project (${problem}). Jira sync and ticket moves are off; the other checks still run.`;
}

/**
 * Show a notice once per distinct text: a marker in the state dir holds the last text shown; a new or
 * changed text returns it and rewrites the marker, an empty text clears it.
 * @param {string} stateDir
 * @param {string} name Marker file name.
 * @param {string} text
 * @returns {boolean} Whether to show the text now.
 */
function showOnce(stateDir, name, text) {
  const marker = join(stateDir, name);
  try {
    if (!text) {
      rmSync(marker, { force: true });
      return false;
    }
    if (readJson(marker, {}).text === text) return false;
    writeJsonAtomic(marker, { text });
  } catch {
    // A marker we cannot write must not hide the notice: show it (possibly again).
  }
  return Boolean(text);
}

/**
 * Show ignored bad config values once per distinct set (same marker scheme as the Jira problem).
 * @param {string} stateDir
 * @param {string[]|undefined} warnings
 * @returns {string|undefined} The systemMessage to show, if any.
 */
function configWarningNotice(stateDir, warnings) {
  const text = (warnings ?? []).join('; ');
  return showOnce(stateDir, 'config-warnings.json', text) ? `bep: ignored bad config (${text}). The defaults apply.` : undefined;
}

/**
 * Show piece loading warnings (a bad `source:`) once per distinct set, like `configWarningNotice`.
 * @param {string} stateDir
 * @param {string[]} warnings
 * @returns {string|undefined}
 */
function pieceWarningNotice(stateDir, warnings) {
  const text = [...new Set(warnings)].map((w) => `bep: ${w}`).join('\n');
  return showOnce(stateDir, 'piece-warnings.json', text) ? text : undefined;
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
 * Keep the per-session edited-file list current (see session-files.js): record Write/Edit/MultiEdit,
 * snapshot dirty paths at the session's first event (SessionStart when registered, else the first tool call), and on Stop attribute what became dirty since.
 * Never throws: a fault here must not affect the hook's decision.
 * Returns the repo scan it made (when it made one), so Stop's Definition-of-Done gate can reuse it.
 * @param {string} hookType
 * @param {Record<string, any>} payload
 * @param {import('./session-files.js').SessionCtx} ctx
 * @param {import('./dod.js').GitRunner} git
 * @returns {import('./dod.js').RepoScan[]|undefined}
 */
function trackSessionFiles(hookType, payload, ctx, git) {
  try {
    if (typeof payload.session_id !== 'string' || !payload.session_id) return undefined;
    if (hookType === 'PostToolUse') recordEdit(ctx, payload);
    const first = !hasBaseline(ctx);
    if (!first && hookType !== 'Stop') return undefined;
    const scans = scanRepos(git, projectRoot(ctx));
    if (!scans) return undefined;
    const dirty = takeSnapshot(scans);
    if (first) recordSnapshot(ctx, dirty, undefined, undefined, takeHeads(scans), takeRemotes(git, scans));
    else finalizeSession(ctx, dirty);
    return scans;
  } catch (err) {
    process.stderr.write(`bep: session file tracking failed: ${err instanceof Error ? err.message : err}\n`);
    return undefined;
  }
}

/**
 * Run one hook invocation: map the payload to events, dispatch each to its handler,
 * log one line per event, and build the response. Never throws; a fault in a handler
 * or adapter is logged as an escalation: on PreToolUse the call asks the human (the guard could not check it);
 * on every other hook the event allows (fail open).
 * @param {string} hookType `Stop` or `PostToolUse`.
 * @param {Record<string, any>} payload Hook JSON from stdin.
 * @param {RunConfig} [config]
 * @returns {Promise<HookOutcome>}
 */
export async function runHook(hookType, payload, config = {}) {
  const deadline = Date.now() + (config.deadlineMs ?? DEFAULT_DEADLINE_MS);
  const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
  const repo = repoName(cwd);
  const projectDir = config.projectDir || findProjectRoot(cwd);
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
  /** Adapters that failed to load or map: the events of the others still run. @type {string[]} */
  const adapterFaults = [];
  for (const source of [undefined, ...(config.adapters ?? [])]) {
    try {
      const a = source === undefined ? { mapEvents: coreMapEvents } : await loadAdapter(source);
      events.push(...a.mapEvents(hookType, payload, { exec: config.exec, projectDir, deadline, sleep: config.sleep }));
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      process.stderr.write(`bep: adapter error: ${why}\n`);
      adapterFaults.push(why);
    }
  }

  const agentCtx = { cwd, projectDir, stateDir, payload };
  try {
    if (hookType === 'SubagentStart') startAgent(agentCtx, payload);
  } catch (err) {
    process.stderr.write(`bep: subagent tracking failed: ${err instanceof Error ? err.message : err}\n`);
  }

  const scans = trackSessionFiles(hookType, payload, { cwd, projectDir, stateDir, payload }, config.git ?? defaultGit);

  /** @type {import('../loader/index.js').Piece[]|undefined} */
  let pieces;
  /** @type {string[]} */
  const pieceWarnings = [];
  const getPieces = () => (pieces ??= loadPieces([...(config.packs ?? []), ...(config.profiles ?? [])], {
    projectDir,
    onWarning: (msg) => {
      process.stderr.write(`bep: ${msg}\n`);
      pieceWarnings.push(msg);
    },
  }));

  /** Piece ids already delivered in this run's output. */
  const delivered = new Set();
  /** Guidance never decides anything: a fault loading or rendering it only drops the text. @param {() => string} make */
  const guidance = (make) => {
    try {
      return make();
    } catch (err) {
      process.stderr.write(`bep: practice guidance unavailable: ${err instanceof Error ? err.message : err}\n`);
      return '';
    }
  };

  /** @type {HandlerResult[]} */
  const results = [];
  /** @type {Array<{event: string, data: Record<string, any>, result: HandlerResult}>} */
  const handled = [];
  // An adapter fault never discards the other adapters' events. On PreToolUse it adds one ask, which
  // mergeResults ranks below any deny the working adapters produce; elsewhere it is an escalation only.
  for (const why of adapterFaults) {
    if (hookType === 'PreToolUse') {
      const reason = askUnchecked(`adapter error: ${why}`);
      log({ event: hookType, repo, checks: [], decision: 'ask', durationMs: 0, escalation: `adapter error: ${why}`, reason: truncate(reason, REASON_MAX) });
      results.push({ decision: 'ask', reason });
    } else {
      log({ event: hookType, repo, checks: [], decision: 'allow', durationMs: 0, escalation: `adapter error: ${why}` });
    }
  }
  const notice = jiraProblemNotice(stateDir, config.jiraProblem);
  if (notice) {
    log({ event: hookType, repo, checks: [], decision: 'allow', durationMs: 0, escalation: `jira config problem: ${config.jiraProblem}` });
    results.push({ decision: 'allow', systemMessage: notice });
  }
  const configNotice = configWarningNotice(stateDir, config.configWarnings);
  if (configNotice) {
    log({ event: hookType, repo, checks: [], decision: 'allow', durationMs: 0, escalation: configNotice });
    results.push({ decision: 'allow', systemMessage: configNotice });
  }
  for (const { event, data } of events) {
    const started = performance.now();
    /** @type {HandlerResult} */
    let result;
    const handler = handlers[event];
    try {
      result = await (handler ?? contextHandler)({ event, data, payload, cwd, projectDir, stateDir, scans: hookType === 'Stop' || hookType === 'SessionStart' ? scans : undefined, getPieces, deadline, jira: config.jira, jiraProblem: config.jiraProblem, repos: config.repos, review: config.review, reviewTimeoutMs: config.reviewTimeoutMs, escalateTo: config.escalateTo, git: config.git, checkTimeoutMs: config.checkTimeoutMs, exec: config.exec, sleep: config.sleep, prDiffLimit: config.prDiffLimit, prSize: config.prSize, humanOwner: config.humanOwner, humanLabel: config.humanLabel, trailerKey: config.trailerKey, statuses: config.statuses, protectedBranches: config.protectedBranches, humanOnlyCommands: config.humanOnlyCommands, askCommands: config.askCommands });
    } catch (err) {
      process.stderr.write(`bep: handler error for ${event}: ${err.message}\n`);
      result = hookType === 'PreToolUse'
        ? { decision: 'ask', reason: askUnchecked(`handler error for ${event}: ${err.message}`), escalation: `handler error: ${err.message}` }
        : { decision: 'allow', escalation: `handler error: ${err.message}` };
    }
    // A registered handler uses only the pieces it needs (usually those with a `check`); the event's
    // text pieces still reach the model on hooks that take context (see guidance.js).
    if (handler && deliversAsContext(hookType, event)) {
      const text = guidance(() => eventGuidance(getPieces(), event, { changedFiles: data.changedFiles, seen: delivered }));
      if (text) result = { ...result, additionalContext: [result.additionalContext, text].filter(Boolean).join('\n\n') };
    }
    const named = [...new Set((result.repos ?? []).filter((n) => typeof n === 'string' && n))];
    // Plan events carry their plan's own initiative; others take each repo's branch-mapped or active one.
    const given = [...new Set((result.initiatives ?? []).filter((n) => typeof n === 'string' && n))];
    const initiatives = given.length > 0 ? given : [...new Set((named.length > 0 ? named : [repo]).map((n) => initiativeOfRepo(config.repos, n, { cwd, projectDir: config.projectDir })).filter((n) => n !== undefined))];
    const why = result.decision === 'block' || result.decision === 'ask' ? (result.reason ?? result.escalation) : result.escalation;
    // Every shell call raises action.requested: an allow that checked nothing and escalated nothing is not worth a log line.
    const quiet = event === 'action.requested' && result.decision === 'allow' && !(result.checks?.length) && result.escalation === undefined;
    if (!quiet) log({
      event,
      repo: named[0] ?? repo,
      ...(named.length > 1 && { repos: named }),
      ...(initiatives.length > 0 && { initiative: initiatives[0] }),
      ...(initiatives.length > 1 && { initiatives }),
      checks: result.checks ?? [],
      decision: result.decision,
      durationMs: Math.round(performance.now() - started),
      ...(result.additionalContext && { contextChars: result.additionalContext.length }),
      ...(result.tokens !== undefined && { tokens: result.tokens }),
      ...(result.costUsd !== undefined && { costUsd: result.costUsd }),
      ...(result.escalation !== undefined && { escalation: result.escalation }),
      ...(typeof why === 'string' && why !== '' && { reason: truncate(why, REASON_MAX) }),
    });
    results.push(result);
    handled.push({ event, data, result });
  }
  // Pieces on the gated events reach the model once per session, here, and again in any deny or block reason.
  if (hookType === 'SessionStart') {
    const text = guidance(() => sessionGuidance(getPieces()));
    if (text) results.push({ decision: 'allow', additionalContext: text });
  }
  for (const { event, data, result } of handled) {
    if (result.decision !== 'block' || !deliversInReason(hookType, event)) continue;
    const text = guidance(() => reasonGuidance(getPieces(), event, { changedFiles: data.changedFiles, seen: delivered }));
    if (text) result.reason = `${result.reason ?? 'blocked'}\n\n${text}`;
  }
  // Warnings come from loading the pieces; when this run did not load them, the last notice stands.
  if (pieces !== undefined) {
    const pieceNotice = pieceWarningNotice(stateDir, pieceWarnings);
    if (pieceNotice) results.push({ decision: 'allow', systemMessage: pieceNotice });
  }
  // A subagent that is blocked keeps running (and keeps deferring); only a clean stop retires it.
  try {
    if (hookType === 'SubagentStop' && !results.some((r) => r.decision === 'block')) stopAgent(agentCtx, payload);
  } catch (err) {
    process.stderr.write(`bep: subagent tracking failed: ${err instanceof Error ? err.message : err}\n`);
  }
  return { output: results.length ? buildResponse(hookType, mergeResults(results)) : null, exitCode: 0 };
}
