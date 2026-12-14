import { readJson, stateDirOf, withFileLock, writeJsonAtomic } from '../state.js';

/**
 * Per-session record of the subagents that are running, kept in `<state dir>/agents.json` so the Stop
 * gate can tell which edited files belong to work that is still in progress.
 *
 * State shape: `{sessions: {[sessionId]: {updated: ms, running: {[agentId]: {agentType?: string, started: ms}}}}}`.
 * `SubagentStart` adds an entry, `SubagentStop` removes it. A subagent whose stop event never arrived
 * (crashed session) stops counting as running after {@link MAX_RUNNING_MS}, so it cannot defer failures forever.
 *
 * @typedef {{agentType?: string, started: number}} RunningAgent
 * @typedef {{updated: number, running: Record<string, RunningAgent>}} AgentRecord
 * @typedef {{stateDir?: string, projectDir?: string, cwd: string, payload?: Record<string, any>}} AgentCtx
 */

export const MAX_RUNNING_MS = 6 * 60 * 60 * 1000;
export const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 100;
const FILE_NAME = 'agents.json';

/** @param {AgentCtx} ctx */
const stateFile = (ctx) => `${stateDirOf(ctx).replace(/\\/g, '/')}/${FILE_NAME}`;

/** @param {string} file @param {number} now @returns {{sessions: Record<string, AgentRecord>}} */
function load(file, now) {
  const raw = readJson(file, {});
  /** @type {Record<string, AgentRecord>} */
  const sessions = {};
  const src = raw && typeof raw === 'object' && raw.sessions && typeof raw.sessions === 'object' ? raw.sessions : {};
  for (const [id, rec] of Object.entries(src)) {
    const r = /** @type {any} */ (rec);
    if (r && typeof r === 'object' && typeof r.updated === 'number' && now - r.updated <= MAX_AGE_MS) {
      sessions[id] = { updated: r.updated, running: r.running && typeof r.running === 'object' ? r.running : {} };
    }
  }
  return { sessions };
}

/** @param {AgentCtx} ctx @param {string} sessionId @param {number} now @param {(rec: AgentRecord) => void} mutate */
function update(ctx, sessionId, now, mutate) {
  const file = stateFile(ctx);
  withFileLock(file, () => updateLocked(file, sessionId, now, mutate));
}

/** @param {string} file @param {string} sessionId @param {number} now @param {(rec: any) => void} mutate */
function updateLocked(file, sessionId, now, mutate) {
  const state = load(file, now);
  const rec = (state.sessions[sessionId] ??= { updated: now, running: {} });
  mutate(rec);
  rec.updated = now;
  const ids = Object.keys(state.sessions);
  if (ids.length > MAX_SESSIONS) {
    ids.sort((a, b) => state.sessions[a].updated - state.sessions[b].updated);
    for (const id of ids.slice(0, ids.length - MAX_SESSIONS)) delete state.sessions[id];
  }
  writeJsonAtomic(file, state);
}

/**
 * `SubagentStart`: mark the payload's `agent_id` as running. Needs `session_id` and `agent_id`.
 * @param {AgentCtx} ctx @param {Record<string, any>} payload @param {number} [now]
 */
export function startAgent(ctx, payload, now = Date.now()) {
  const { session_id: sessionId, agent_id: agentId } = payload;
  if (typeof sessionId !== 'string' || !sessionId || typeof agentId !== 'string' || !agentId) return;
  update(ctx, sessionId, now, (rec) => {
    rec.running[agentId] = { started: now, ...(typeof payload.agent_type === 'string' && payload.agent_type && { agentType: payload.agent_type }) };
  });
}

/**
 * `SubagentStop`: the payload's `agent_id` is no longer running.
 * @param {AgentCtx} ctx @param {Record<string, any>} payload @param {number} [now]
 */
export function stopAgent(ctx, payload, now = Date.now()) {
  const { session_id: sessionId, agent_id: agentId } = payload;
  if (typeof sessionId !== 'string' || !sessionId || typeof agentId !== 'string' || !agentId) return;
  update(ctx, sessionId, now, (rec) => {
    delete rec.running[agentId];
  });
}

/**
 * Ids of the session's subagents that have started and not stopped (and are not stale).
 * @param {AgentCtx} ctx @param {string} [sessionId] Defaults to `ctx.payload.session_id`.
 * @param {number} [now]
 * @returns {Set<string>}
 */
export function runningAgents(ctx, sessionId = ctx.payload?.session_id, now = Date.now()) {
  if (typeof sessionId !== 'string' || !sessionId) return new Set();
  const rec = load(stateFile(ctx), now).sessions[sessionId];
  return new Set(Object.entries(rec?.running ?? {}).filter(([, a]) => typeof a?.started === 'number' && now - a.started <= MAX_RUNNING_MS).map(([id]) => id));
}
