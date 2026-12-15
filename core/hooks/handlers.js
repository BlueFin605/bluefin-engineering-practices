import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { createJiraClient } from '../jira/client.js';
import { getAuthHeader } from '../jira/credential.js';
import { reviewWithConfirmation, DEFAULT_TIMEOUT_MS } from '../reviewer.js';
import { renderContext, selectPieces } from '../loader/index.js';
import { logFindings } from '../log.js';
import { MIN_REVIEW_MS, remaining } from './limits.js';
import { projectRoot, readJson, stateDirOf, writeJsonAtomic } from '../state.js';
import { runDod } from './dod.js';
import { planApproved } from './plan-approved.js';
import { loadReviews, planInitiatives, planRepos, saveReviews, sha256, syncPlanFile } from './plan-sync.js';
import { prChanged } from './pr-review.js';
import { sessionStarted } from './session-audit.js';
import { toAdf } from '../../practices/work-breakdown/jira-sync.js';
import { actionRequested } from './human-only.js';
import { pushRequested } from './push-guard.js';
import { workScoped } from './work-scope.js';
// Phase 1 shortcut: core imports the work-breakdown validator directly. Move behind a
// practice-supplied check once more than one practice needs a Stop-time format check.
import { validatePlanFile } from '../../practices/work-breakdown/validate.js';

const CHECKLIST_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'practices', 'work-breakdown', 'review-checklist.md');

/**
 * Result of handling one event.
 *
 * @typedef {object} HandlerResult
 * @property {'allow'|'block'|'deferred'|'ask'} decision `ask` (PreToolUse events only) has the human approve the call; deny beats ask, ask beats allow.
 * @property {string} [reason] Shown to the agent when blocking, or to the human when asking.
 * @property {string} [additionalContext] Guidance injected into the agent's context.
 * @property {unknown[]} [checks] Check results, logged.
 * @property {number} [tokens]
 * @property {number} [costUsd]
 * @property {string} [escalation]
 * @property {string[]} [repos] Repos the work concerned, when that differs from the repo the hook ran in (logged per event).
 * @property {string[]} [initiatives] Initiatives the work concerned when the handler knows them (plan events: each plan's own `initiative`); otherwise run.js resolves one per repo from the repo config.
 * @property {string} [systemMessage] Shown to the user even when the event is allowed (loop-guard give-ups,
 *   work skipped at the deadline), so an escalation is never silent.
 */

/**
 * @typedef {object} HandlerContext
 * @property {string} event
 * @property {Record<string, any>} data Event data from the adapter.
 * @property {Record<string, any>} payload Raw hook payload.
 * @property {string} cwd Payload cwd (follows the session's `cd`).
 * @property {string} [projectDir] Project directory (CLAUDE_PROJECT_DIR); state and relative event paths are anchored here, else to cwd.
 * @property {string} [stateDir] Directory for hook state files (the log's directory, else `<project dir>/.bep`).
 * @property {{site: string, credential: string, fetch?: typeof fetch, getAuth?: () => string | Promise<string>}} [jira] Jira site and credential name (fetch/getAuth are for tests).
 * @property {(input: {checklist: string, artifacts: Array<{name: string, text: string}>, spec?: string}, opts: {timeoutMs: number}) => Promise<import('../reviewer.js').ReviewResult>} [review] Plan reviewer (injectable; defaults to `claude -p`).
 * @property {number} [reviewTimeoutMs] Reviewer timeout, default 100s; always cut to the time left before `deadline`.
 * @property {number} [deadline] Absolute `Date.now()` time by which this hook run must finish its work (see limits.js).
 * @property {string} [jiraProblem] Why `jira` is unset although a Jira config was named.
 * @property {import('./initiative.js').RepoInitiatives[]} [repos] Per-repo Jira initiative config (active, branches); a plan for a project not listed is not checked.
 * @property {string} [escalateTo] Who a Definition-of-Done escalation tells the agent to ask (default "ask the human owner").
 * @property {import('./dod.js').GitRunner} [git] Git runner override (tests).
 * @property {import('./dod.js').RepoScan[]} [scans] Repo scan already made this run (Stop, for session attribution); the DoD gate reuses it when it covers the same root.
 * @property {import('./core-adapter.js').Exec} [exec] Synchronous `gh` runner for pr.changed (tests inject it; defaults to execFileSync).
 * @property {(ms: number) => void} [sleep] Blocking pause between `gh` retries (tests inject a no-op).
 * @property {number} [prDiffLimit] Characters of PR diff sent to the reviewer (default 200000).
 * @property {import('./config.js').PrSizeConfig} [prSize] pr-size check settings (limit, exclude, exceptionLabel).
 * @property {string} [humanOwner] How plan tickets name the human owner (default "human owner").
 * @property {string} [humanLabel] Jira label for human-owned tasks (default "human").
 * @property {string} [trailerKey] Commit trailer key that names the ticket (default `Kanban`).
 * @property {Partial<import('./config.js').StatusNames>} [statuses] Tracker status names that differ from the defaults.
 * @property {string[]} [protectedBranches] Protected branch names (default `master`, `main`).
 * @property {string[]} [humanOnlyCommands] Extra command prefixes only the human may run.
 * @property {string[]} [askCommands] Command prefixes that ask the human for approval.
 * @property {number} [checkTimeoutMs] Per-check timeout for the Definition-of-Done gate.
 * @property {() => import('../loader/index.js').Piece[]} getPieces Pieces from the configured pack and profile (loaded lazily, once).
 */

/** Consecutive Stop blocks per plan after which the next stop_hook_active stop is allowed with an escalation. */
const MAX_PLAN_BLOCKS = 3;

/** @param {HandlerContext} ctx @returns {string} */
const pendingFile = (ctx) => join(stateDirOf(ctx), 'pending-plans.json');

const slash = (/** @type {string} */ p) => p.replace(/\\/g, '/');

/** Absolute, forward-slash path of a plan file named relative to the project root. @param {HandlerContext} ctx @param {string} p */
const planKey = (ctx, p) => slash(resolve(projectRoot(ctx), p));

/** A plan path for messages: relative to the project root when inside it. @param {HandlerContext} ctx @param {string} abs */
function display(ctx, abs) {
  const rel = relative(projectRoot(ctx), abs);
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? slash(rel) : slash(abs);
}

/**
 * Pending plan.yaml files: absolute path (forward slashes) to consecutive block count. Older
 * relative keys are resolved against the project root. A missing or corrupt file counts as empty.
 * @param {HandlerContext} ctx
 * @returns {Record<string, number>}
 */
function loadPending(ctx) {
  const pending = readJson(pendingFile(ctx), {})?.pending;
  if (pending === null || typeof pending !== 'object' || Array.isArray(pending)) return {};
  return Object.fromEntries(Object.entries(pending).map(([k, v]) => [planKey(ctx, k), Number.isInteger(v) ? v : 0]));
}

/** @param {HandlerContext} ctx @param {Record<string, number>} pending */
function savePending(ctx, pending) {
  writeJsonAtomic(pendingFile(ctx), { pending });
}

/**
 * plan.drafted: inject the matching pieces and remember that a plan.yaml is owed.
 * Re-drafting resets the block count.
 * @param {HandlerContext} ctx
 * @returns {HandlerResult}
 */
function planDrafted(ctx) {
  const result = contextHandler(ctx);
  const { planYamlPath, planPath } = ctx.data;
  const target = planYamlPath ?? (typeof planPath === 'string' ? join(dirname(planPath), 'plan.yaml') : undefined);
  if (typeof target === 'string' && target) {
    const abs = resolve(projectRoot(ctx), target);
    const repos = planRepos(ctx, abs);
    if (repos.length > 0) result.repos = repos;
    const initiatives = planInitiatives([abs]);
    if (initiatives.length > 0) result.initiatives = initiatives;
    const pending = loadPending(ctx);
    pending[planKey(ctx, target)] = 0;
    savePending(ctx, pending);
  }
  return result;
}

/** @param {import("../reviewer.js").Finding[]} findings @param {boolean} pass @param {string} [note] @returns {string} */
function formatFindings(findings, pass, note) {
  const lines = [`Plan review: ${pass ? 'PASS' : 'FAIL'}`];
  for (const severity of ['must-fix', 'should-fix', 'note']) {
    const group = findings.filter((f) => f.severity === severity);
    if (group.length === 0) continue;
    lines.push('', `${severity}:`, ...group.map((f) => `- [${f.item}] ${f.message}`));
  }
  if (findings.length === 0) lines.push('', 'No findings.');
  if (note) lines.push('', note);
  return lines.join('\n');
}

/**
 * Sync (only when plan.yaml changed since its last sync), then review one structurally valid
 * plan.yaml and post the verdict on its Epic.
 * @param {HandlerContext} ctx
 * @param {string} file Absolute plan.yaml path.
 * @returns {Promise<{block?: string, escalations: string[], tokens: number, costUsd: number, checks: unknown[], messages: string[]}>}
 */
async function reviewPlanFile(ctx, file) {
  const path = display(ctx, file);
  /** @type {string[]} */
  const escalations = [];
  /** @type {unknown[]} */
  const checks = [];
  /** @type {{escalations: string[], tokens: number, costUsd: number, checks: unknown[], messages: string[], block?: string, deferred?: boolean}} */
  const out = { escalations, tokens: 0, costUsd: 0, checks, messages: /** @type {string[]} */ ([]) };
  const jira = ctx.jira?.site && ctx.jira.credential ? ctx.jira : undefined;
  const defer = (/** @type {string} */ step) => {
    escalations.push(`${step} of ${path} deferred: the hook deadline was reached; it runs on the next stop`);
    return { ...out, deferred: true };
  };

  if (remaining(ctx) < MIN_REVIEW_MS) return defer('plan review');
  if (jira) {
    const sync = await syncPlanFile(ctx, file, path);
    escalations.push(...sync.escalations);
    checks.push(...sync.checks);
    if (sync.deferred) return defer('the rest of the Jira sync');
    if (sync.needsInitiative) return { ...out, block: `Jira sync of ${path} did not run:\n${sync.error}\n\nFix plan.yaml and stop again.` };
    if (!sync.ok) {
      return { ...out, block: sync.thrown ? `Jira sync of ${path} failed: ${sync.error}\n\nStop again to retry.` : `Jira sync of ${path} failed:\n${sync.error}\n\nFix the cause and stop again.` };
    }
  } else {
    escalations.push(`plan review for ${path} ran without Jira sync (${ctx.jiraProblem ? `Jira config problem: ${ctx.jiraProblem}` : 'Jira is not configured'})`);
  }
  const reviews = loadReviews(ctx);

  const planText = readFileSync(file, 'utf8');
  const hash = sha256(planText);
  const synced = reviews[file]?.syncedHash ? { syncedHash: reviews[file].syncedHash } : {};
  if (reviews[file]?.hash === hash && reviews[file].pass) {
    checks.push({ name: 'plan-review', skipped: 'unchanged since last passing review' });
    return out;
  }
  const stored = reviews[file];
  if (stored?.hash === hash && stored.pass === false && Array.isArray(stored.findings)) {
    // Unchanged since a failing review: re-block with the stored findings, no reviewer call.
    const storedMustFix = stored.findings.filter((f) => f.severity === 'must-fix');
    checks.push({ name: 'plan-review', ok: false, skipped: 'unchanged since last failing review' });
    return { ...out, block: `Plan review found must-fix problems in ${path} (unchanged since the last review):\n${storedMustFix.map((f) => `- [${f.item}] ${f.message}`).join('\n')}\n\nFix plan.yaml and stop again.\n\n${formatFindings(stored.findings, false)}` };
  }

  /** @type {any} */
  const plan = parseYaml(planText);
  let spec;
  if (typeof plan?.spec === 'string') {
    const specFile = resolve(projectRoot(ctx), plan.spec);
    if (existsSync(specFile)) spec = readFileSync(specFile, 'utf8');
  }
  const left = remaining(ctx);
  if (left < MIN_REVIEW_MS) return defer('plan review');
  const result = await reviewWithConfirmation(
    { checklist: readFileSync(CHECKLIST_FILE, 'utf8'), artifacts: [{ name: 'plan.yaml', text: planText }], spec },
    {
      ...(ctx.review && { review: ctx.review }),
      timeoutMs: Math.min(ctx.reviewTimeoutMs ?? DEFAULT_TIMEOUT_MS, left - 5000),
      // The confirmation run only happens when the hook deadline still has room for it.
      rerunOpts: () => {
        const more = remaining(ctx);
        return more < MIN_REVIEW_MS ? null : { timeoutMs: Math.min(ctx.reviewTimeoutMs ?? DEFAULT_TIMEOUT_MS, more - 5000) };
      },
    },
  );
  if (!result.ok) {
    reviews[file] = { ...synced, hash, pass: false };
    saveReviews(ctx, reviews);
    checks.push({ name: 'plan-review', ok: false, error: result.reason });
    return { ...out, block: `reviewer unavailable: ${result.reason}\n\nStop again to retry the plan review.` };
  }
  out.tokens = result.tokens ?? 0;
  out.costUsd = result.costUsd ?? 0;
  const mustFix = result.findings.filter((f) => f.severity === 'must-fix');
  const pass = mustFix.length === 0;
  reviews[file] = { ...synced, hash, pass, findings: result.findings };
  saveReviews(ctx, reviews);
  checks.push({ name: 'plan-review', ok: pass, findings: result.findings.length, mustFix: mustFix.length, mustFixFindings: logFindings(mustFix), ...(result.confirmation && { confirmation: result.confirmation }) });

  const text = formatFindings(result.findings, pass, result.confirmation?.note);
  const epicKey = plan?.epic?.key;
  if (jira && typeof epicKey === 'string') {
    try {
      const client = createJiraClient({ site: jira.site, fetch: jira.fetch, getAuth: jira.getAuth ?? (() => getAuthHeader(jira.credential)) });
      const created = await client.addComment(epicKey, toAdf(text));
      checks.push({ name: 'plan-comment', ok: true, issue: epicKey, commentId: created?.id });
    } catch (err) {
      const why = `could not post the plan review comment on ${epicKey}: ${err instanceof Error ? err.message : err}`;
      escalations.push(why);
      out.messages.push(why);
      checks.push({ name: 'plan-comment', ok: false, issue: epicKey, error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (!pass) return { ...out, block: `Plan review found must-fix problems in ${path}:\n${mustFix.map((f) => `- [${f.item}] ${f.message}`).join('\n')}\n\nFix plan.yaml and stop again.\n\n${text}` };
  return out;
}

/**
 * task.closing: block while a pending plan.yaml is missing or invalid; once it is valid, sync it to
 * Jira, review it (skipped if unchanged since a passing review) and block on any must-fix finding
 * or an unavailable reviewer. All blocks share one loop guard.
 * @param {HandlerContext} ctx
 * @returns {Promise<HandlerResult>}
 */
async function planClosing(ctx) {
  const pending = loadPending(ctx);
  const paths = Object.keys(pending);
  if (paths.length === 0) return { decision: 'allow' };
  /** @type {string[]} */
  const reasons = [];
  /** @type {string[]} */
  const escalations = [];
  /** @type {unknown[]} */
  const checks = [];
  /** @type {string[]} */
  const messages = [];
  let tokens = 0;
  let costUsd = 0;
  for (const key of paths) {
    const path = display(ctx, key);
    const r = validatePlanFile(key);
    const guarded = ctx.data.stopHookActive === true && pending[key] >= MAX_PLAN_BLOCKS;
    if (!r.ok && guarded) {
      const why = `plan.yaml still invalid after ${MAX_PLAN_BLOCKS} blocked attempts: ${path} — stop and ${ctx.escalateTo ?? 'ask the human owner'}`;
      escalations.push(why);
      messages.push(why);
    } else if (!r.ok) {
      pending[key] += 1;
      const list = r.missing ? [path + ' does not exist'] : r.errors.map((e) => '- ' + e);
      reasons.push(path + ' is ' + (r.missing ? 'missing' : 'invalid') + ':\n' + list.join('\n') + '\n\nFix plan.yaml (see the work-breakdown practice) and stop again.');
    } else if (guarded) {
      const why = `plan review still failing after ${MAX_PLAN_BLOCKS} blocked attempts: ${path} — stop and ${ctx.escalateTo ?? 'ask the human owner'}`;
      escalations.push(why);
      messages.push(why);
    } else {
      const rv = await reviewPlanFile(ctx, key);
      escalations.push(...rv.escalations);
      checks.push(...rv.checks);
      messages.push(...rv.messages);
      tokens += rv.tokens;
      costUsd += rv.costUsd;
      if (rv.deferred) {
        messages.push(...rv.escalations.filter((e) => e.includes('deferred')));
      } else if (rv.block) {
        pending[key] += 1;
        reasons.push(rv.block);
      } else {
        delete pending[key];
      }
    }
  }
  savePending(ctx, pending);
  /** @type {HandlerResult} */
  const result = { decision: reasons.length > 0 ? 'block' : 'allow' };
  const planned = [...new Set(paths.flatMap((k) => planRepos(ctx, k)))];
  if (planned.length > 0) result.repos = planned;
  const initiatives = planInitiatives(paths);
  if (initiatives.length > 0) result.initiatives = initiatives;
  if (reasons.length > 0) result.reason = reasons.join('\n\n');
  if (checks.length > 0) result.checks = checks;
  if (tokens > 0) result.tokens = tokens;
  if (costUsd > 0) result.costUsd = costUsd;
  if (escalations.length > 0) result.escalation = escalations.join('; ');
  if (messages.length > 0) result.systemMessage = messages.join('\n');
  return result;
}

/**
 * plan.written (PostToolUse Write|Edit|MultiEdit of a pending plan.yaml): validate, sync and review
 * at once. PostToolUse cannot block, so every problem comes back as additionalContext for the model
 * to fix before it asks for approval. The plan stays pending: the Stop path is the backstop and
 * skips the sync and review when nothing changed since.
 * @param {HandlerContext} ctx
 * @returns {Promise<HandlerResult>}
 */
async function planWritten(ctx) {
  const file = typeof ctx.data.file === 'string' ? planKey(ctx, ctx.data.file) : '';
  if (!file || !(file in loadPending(ctx))) return { decision: 'allow' };
  const path = display(ctx, file);
  const r = validatePlanFile(file);
  if (!r.ok) {
    const list = r.missing ? [path + ' does not exist'] : r.errors.map((e) => '- ' + e);
    return { decision: 'allow', additionalContext: `${path} is ${r.missing ? 'missing' : 'invalid'}:\n${list.join('\n')}\n\nFix plan.yaml (see the work-breakdown practice) before asking for approval.` };
  }
  const rv = await reviewPlanFile(ctx, file);
  /** @type {HandlerResult} */
  const result = { decision: 'allow' };
  const planned = planRepos(ctx, file);
  if (planned.length > 0) result.repos = planned;
  const initiatives = planInitiatives([file]);
  if (initiatives.length > 0) result.initiatives = initiatives;
  if (rv.block) result.additionalContext = rv.block.replace(/\n\n(Fix the cause and stop again|Stop again to retry[^\n]*)\.?$/, '').replace(/ and stop again\./g, ' before asking for approval.');
  if (rv.checks.length > 0) result.checks = rv.checks;
  if (rv.tokens > 0) result.tokens = rv.tokens;
  if (rv.costUsd > 0) result.costUsd = rv.costUsd;
  if (rv.escalations.length > 0) result.escalation = rv.escalations.join('; ');
  const notes = [...rv.escalations.filter((e) => e.includes('deferred')), ...rv.messages];
  if (notes.length > 0) result.systemMessage = notes.join('\n');
  return result;
}

/**
 * task.closing: the plan check and the Definition-of-Done gate, each with its own loop-guard
 * counter. Any block wins and reasons are joined.
 * @param {HandlerContext} ctx
 * @returns {Promise<HandlerResult>}
 */
async function taskClosing(ctx) {
  // A subagent's stop only gates that subagent's files; the plan check belongs to the main agent's Stop.
  const plan = ctx.data?.agentId ? { decision: /** @type {const} */ ('allow') } : await planClosing(ctx);
  const dod = await runDod(ctx);
  const parts = [plan, dod];
  const blocks = parts.filter((r) => r.decision === 'block');
  /** @type {HandlerResult} */
  const result = { decision: blocks.length > 0 ? 'block' : parts.some((r) => r.decision === 'deferred') ? 'deferred' : 'allow' };
  if (blocks.length > 0) result.reason = blocks.map((r) => r.reason).join('\n\n');
  const messages = parts.map((r) => r.systemMessage).filter(Boolean);
  if (messages.length > 0) result.systemMessage = messages.join('\n');
  const checks = parts.flatMap((r) => r.checks ?? []);
  if (checks.length > 0) result.checks = checks;
  if (plan.tokens) result.tokens = plan.tokens;
  if (plan.costUsd) result.costUsd = plan.costUsd;
  const escalations = parts.map((r) => r.escalation).filter(Boolean);
  if (escalations.length > 0) result.escalation = escalations.join('; ');
  const repos = [...new Set(parts.flatMap((r) => r.repos ?? []))];
  if (repos.length > 0) result.repos = repos;
  const initiatives = [...new Set(parts.flatMap((r) => r.initiatives ?? []))];
  if (initiatives.length > 0) result.initiatives = initiatives;
  return result;
}

/**
 * Default handlers by event name. Callers may override or extend via config.handlers.
 * @type {Record<string, (ctx: HandlerContext) => HandlerResult | Promise<HandlerResult>>}
 */
export const defaultHandlers = {
  'plan.drafted': planDrafted,
  'plan.written': planWritten,
  'plan.approved': planApproved,
  'task.closing': taskClosing,
  'pr.changed': prChanged,
  'push.requested': pushRequested,
  'action.requested': actionRequested,
  'work.scoped': workScoped,
  'session.started': sessionStarted,
};

/**
 * Fallback for events with no registered handler: surface the matching pieces as context.
 * @param {HandlerContext} ctx
 * @returns {HandlerResult}
 */
export function contextHandler({ event, data, getPieces }) {
  const selected = selectPieces(getPieces(), { event, changedFiles: data.changedFiles ?? [] });
  const additionalContext = renderContext(selected);
  return additionalContext ? { decision: 'allow', additionalContext } : { decision: 'allow' };
}
