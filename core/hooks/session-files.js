import { resolve } from 'node:path';
import { readJson, stateDirOf, withFileLock, writeJsonAtomic } from '../state.js';

/**
 * Per-session record of the files a Claude Code session edited, kept in `<state dir>/session-files.json`
 * so the Definition-of-Done gate can limit itself to this session's own work.
 *
 * State shape: `{sessions: {[sessionId]: {updated: ms, baseline?: string[], heads?: {[repoRoot]: sha}, remotes?: {[repoRoot]: sha[]}, started?: ms, files: {[absPath]: {source, agentId?, agentType?}}}}}`.
 * `source` is `edit` (a Write/Edit/MultiEdit tool call) or `bash` (dirty at Stop but not in the
 * session's first-event snapshot, e.g. a formatter or `git mv`). Paths are absolute with forward slashes.
 *
 * Populated by `runHook`: `recordEdit` on PostToolUse, `recordSnapshot` at the session's first event,
 * `finalizeSession` on Stop. Cleared by expiry only: sessions untouched for 7 days are dropped on the next
 * write and each session keeps at most {@link MAX_FILES} files (oldest dropped first).
 *
 * @typedef {{source: 'edit'|'bash', agentId?: string, agentType?: string}} FileEntry
 * `heads` is each scanned repo's HEAD commit at the baseline, so the gate can list the commits the session made.
 * @typedef {{updated: number, baseline?: string[], heads?: Record<string, string>, remotes?: Record<string, string[]>, started?: number, files: Record<string, FileEntry>}} SessionRecord
 * @typedef {{stateDir?: string, projectDir?: string, cwd: string, payload?: Record<string, any>}} SessionCtx
 */

export const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_FILES = 2000;
const MAX_SESSIONS = 100;
const FILE_NAME = 'session-files.json';
const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit']);

const slash = (/** @type {string} */ p) => p.replace(/\\/g, '/');

/** @param {SessionCtx} ctx */
const stateFile = (ctx) => `${slash(stateDirOf(ctx))}/${FILE_NAME}`;

/** @param {SessionCtx} ctx @param {string|undefined} [sessionId] */
const sessionIdOf = (ctx, sessionId) => sessionId ?? ctx.payload?.session_id;

/** @param {string} file @param {number} now @returns {{sessions: Record<string, SessionRecord>}} */
function load(file, now) {
  const raw = readJson(file, {});
  /** @type {Record<string, SessionRecord>} */
  const sessions = {};
  const src = raw && typeof raw === 'object' && raw.sessions && typeof raw.sessions === 'object' ? raw.sessions : {};
  for (const [id, rec] of Object.entries(src)) {
    if (rec && typeof rec === 'object' && typeof (/** @type {any} */ (rec)).updated === 'number' && now - /** @type {any} */ (rec).updated <= MAX_AGE_MS) {
      sessions[id] = /** @type {SessionRecord} */ ({ ...rec, files: /** @type {any} */ (rec).files && typeof (/** @type {any} */ (rec).files) === 'object' ? /** @type {any} */ (rec).files : {} });
    }
  }
  return { sessions };
}

/**
 * Read-modify-write one session's record, pruning expired sessions and capping size.
 * @param {SessionCtx} ctx
 * @param {string} sessionId
 * @param {number} now
 * @param {(rec: SessionRecord) => void} mutate
 */
function update(ctx, sessionId, now, mutate) {
  const file = stateFile(ctx);
  withFileLock(file, () => updateLocked(file, sessionId, now, mutate));
}

/** @param {string} file @param {string} sessionId @param {number} now @param {(rec: any) => void} mutate */
function updateLocked(file, sessionId, now, mutate) {
  const state = load(file, now);
  const rec = (state.sessions[sessionId] ??= { updated: now, files: {} });
  mutate(rec);
  rec.updated = now;
  const keys = Object.keys(rec.files);
  if (keys.length > MAX_FILES) for (const k of keys.slice(0, keys.length - MAX_FILES)) delete rec.files[k];
  const ids = Object.keys(state.sessions);
  if (ids.length > MAX_SESSIONS) {
    ids.sort((a, b) => state.sessions[a].updated - state.sessions[b].updated);
    for (const id of ids.slice(0, ids.length - MAX_SESSIONS)) delete state.sessions[id];
  }
  writeJsonAtomic(file, state);
}

/**
 * The absolute file a Write/Edit/MultiEdit PostToolUse payload changed.
 * @param {Record<string, any>} payload
 * @returns {string|undefined}
 */
export function editedPath(payload) {
  if (!EDIT_TOOLS.has(payload.tool_name)) return undefined;
  const p = payload.tool_input?.file_path;
  if (typeof p !== 'string' || !p) return undefined;
  const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
  return slash(resolve(cwd, slash(p)));
}

/**
 * Record a file edit from a PostToolUse payload under its session (with `agent_id`/`agent_type` when present).
 * @param {SessionCtx} ctx
 * @param {Record<string, any>} payload
 * @param {number} [now]
 */
export function recordEdit(ctx, payload, now = Date.now()) {
  const sessionId = payload.session_id;
  const file = editedPath(payload);
  if (typeof sessionId !== 'string' || !sessionId || !file) return;
  /** @type {FileEntry} */
  const entry = { source: 'edit' };
  if (typeof payload.agent_id === 'string' && payload.agent_id) entry.agentId = payload.agent_id;
  if (typeof payload.agent_type === 'string' && payload.agent_type) entry.agentType = payload.agent_type;
  update(ctx, sessionId, now, (rec) => {
    delete rec.files[file]; // re-insert so the newest edits are last when the cap drops the oldest
    rec.files[file] = entry;
  });
}

/**
 * Absolute dirty paths across scanned repos (the shape of dod.js `scanRepos`).
 * @param {Array<{root: string, files: string[]}>} scans
 * @returns {string[]}
 */
export function takeSnapshot(scans) {
  const out = new Set();
  for (const s of scans) for (const f of s.files) out.add(slash(resolve(s.root, slash(f))));
  return [...out].sort();
}

/**
 * HEAD commit of each scanned repo, keyed by absolute root (forward slashes). Unborn repos are left out.
 * @param {Array<{root: string, head?: string}>} scans
 * @returns {Record<string, string>}
 */
export function takeHeads(scans) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const s of scans) if (s.head) out[slash(s.root)] = s.head;
  return out;
}

/**
 * Remote-tracking ref tips of each scanned repo (one `git for-each-ref` per repo), keyed like {@link takeHeads}.
 * A repo whose call fails is left out, so the gate falls back for it.
 * @param {import('./dod.js').GitRunner} git @param {Array<{root: string, head?: string}>} scans
 * @returns {Record<string, string[]>}
 */
export function takeRemotes(git, scans) {
  /** @type {Record<string, string[]>} */
  const out = {};
  for (const s of scans) {
    if (!s.head) continue;
    try {
      out[slash(s.root)] = [...new Set(git(['for-each-ref', '--format=%(objectname)', 'refs/remotes'], s.root).split(/\r?\n/).map((l) => l.trim()).filter(Boolean))];
    } catch {
      /* fall back to --remotes for this repo */
    }
  }
  return out;
}

/** The remote-tracking tips snapshotted at the session baseline, per repo root (empty when none). @param {SessionCtx} ctx @param {string} [sessionId] @returns {Record<string, string[]>} */
export function sessionRemotes(ctx, sessionId) {
  const id = sessionIdOf(ctx, sessionId);
  const r = typeof id === 'string' && id ? load(stateFile(ctx), Date.now()).sessions[id]?.remotes : undefined;
  return r && typeof r === 'object' ? r : {};
}

/** The session's baseline HEAD per repo root (empty when none was recorded). @param {SessionCtx} ctx @param {string} [sessionId] @returns {Record<string, string>} */
export function sessionHeads(ctx, sessionId) {
  const id = sessionIdOf(ctx, sessionId);
  const heads = typeof id === 'string' && id ? load(stateFile(ctx), Date.now()).sessions[id]?.heads : undefined;
  return heads && typeof heads === 'object' ? heads : {};
}

/**
 * Paths dirty now that were not dirty in the baseline.
 * @param {string[]} baseline @param {string[]} current
 * @returns {string[]}
 */
export function diffSnapshot(baseline, current) {
  const before = new Set(baseline);
  return current.filter((f) => !before.has(f));
}

/**
 * Store the session's baseline of dirty paths. Only the first call per session is kept.
 * @param {SessionCtx} ctx @param {string[]} dirty @param {number} [now]
 * @param {string} [sessionId] @param {Record<string, string>} [heads] Each repo's HEAD at this moment (see {@link takeHeads}).
 * @param {Record<string, string[]>} [remotes] Remote-tracking tips at this moment (see {@link takeRemotes}).
 */
export function recordSnapshot(ctx, dirty, now = Date.now(), sessionId, heads, remotes) {
  const id = sessionIdOf(ctx, sessionId);
  if (typeof id !== 'string' || !id) return;
  update(ctx, id, now, (rec) => {
    if (rec.baseline) return;
    rec.baseline = dirty;
    if (heads) {
      rec.heads = heads;
      if (remotes) rec.remotes = remotes;
      rec.started = now;
    }
  });
}

/** When the session's baseline was taken, in ms (undefined when none was recorded). @param {SessionCtx} ctx @param {string} [sessionId] @returns {number|undefined} */
export function sessionStart(ctx, sessionId) {
  const id = sessionIdOf(ctx, sessionId);
  const t = typeof id === 'string' && id ? load(stateFile(ctx), Date.now()).sessions[id]?.started : undefined;
  return typeof t === 'number' ? t : undefined;
}

/** Whether the session already has a baseline. @param {SessionCtx} ctx @param {string} [sessionId] */
export function hasBaseline(ctx, sessionId) {
  const id = sessionIdOf(ctx, sessionId);
  return typeof id === 'string' && Array.isArray(load(stateFile(ctx), Date.now()).sessions[id]?.baseline);
}

/**
 * On Stop: files dirty now but not in the baseline count as this session's (`source: 'bash'`).
 * No baseline, no attribution. Files already recorded as edits keep their entry.
 * @param {SessionCtx} ctx @param {string[]} dirtyNow @param {number} [now] @param {string} [sessionId]
 */
export function finalizeSession(ctx, dirtyNow, now = Date.now(), sessionId) {
  const id = sessionIdOf(ctx, sessionId);
  if (typeof id !== 'string' || !id) return;
  const baseline = load(stateFile(ctx), now).sessions[id]?.baseline;
  if (!baseline) return;
  const added = diffSnapshot(baseline, dirtyNow);
  if (added.length === 0) return;
  update(ctx, id, now, (rec) => {
    for (const f of added) rec.files[f] ??= { source: 'bash' };
  });
}

/**
 * @param {SessionRecord|undefined} rec
 * @returns {Array<{file: string} & FileEntry>}
 */
export function entriesOf(rec) {
  if (!rec) return [];
  return Object.entries(rec.files ?? {})
    .map(([file, e]) => ({ file, ...e }))
    .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

/**
 * The session's files with attribution, sorted by path.
 * @param {SessionCtx} ctx @param {string} [sessionId] Defaults to `ctx.payload.session_id`.
 * @returns {Array<{file: string} & FileEntry>}
 */
export function sessionFileEntries(ctx, sessionId) {
  const id = sessionIdOf(ctx, sessionId);
  if (typeof id !== 'string' || !id) return [];
  return entriesOf(load(stateFile(ctx), Date.now()).sessions[id]);
}

/**
 * The files this session edited (absolute, forward-slash, sorted): Write/Edit/MultiEdit calls plus,
 * once Stop has run, files that became dirty during the session through other means (Bash).
 * This is the function the DoD gate calls.
 * @param {SessionCtx} ctx @param {string} [sessionId] Defaults to `ctx.payload.session_id`.
 * @returns {string[]}
 */
export function sessionFiles(ctx, sessionId) {
  return sessionFileEntries(ctx, sessionId).map((e) => e.file);
}
