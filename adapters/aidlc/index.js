import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import picomatch from 'picomatch';
import { tokenize } from '../../core/shell.js';
import { readJson, writeJsonAtomic } from '../../core/state.js';

/**
 * AI-DLC adapter: maps AI-DLC's Delivery Planning draft and approval onto the
 * neutral `plan.drafted` / `plan.approved` events. Load with `--adapter adapters/aidlc/index.js`.
 *
 * @typedef {object} AidlcOptions
 * @property {string} [projectDir] Directory the records root, the state file and the event paths are anchored to
 *   (CLAUDE_PROJECT_DIR). Default: the `projectDir` the hook runner passes, else the payload cwd.
 * @property {string} [recordsRoot] AI-DLC workspace root, resolved against the project dir. Default `aidlc`.
 * @property {string} [stateFile] Adapter state file, resolved against the project dir. Default `.bep/aidlc-adapter.json`.
 * @property {string} [stage] Stage whose draft and approval are tracked. Default `delivery-planning`.
 * @property {string} [draftArtifact] File name of the draft inside the stage directory. Default `bolt-plan.md`.
 * @property {() => number} [now] Clock (tests).
 *
 * @typedef {{event: string, data: Record<string, any>}} AdapterEvent
 * @typedef {{plans: Record<string, string>, approvals: Record<string, string>}} AdapterState
 */

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit']);
/** With no cursor, an approve command still emits an approval this recent. */
const RECENT_MS = 10 * 60 * 1000;
const IS_WIN = process.platform === 'win32';

/** @param {string} p */
const slash = (p) => p.replace(/\\/g, '/').replace(/\/+$/, '');

/**
 * @param {string} p
 * @param {string} prefix
 * @returns {boolean} True when `p` is strictly below `prefix` (case-insensitive on Windows).
 */
function isUnder(p, prefix) {
  const a = IS_WIN ? p.toLowerCase() : p;
  const b = IS_WIN ? prefix.toLowerCase() : prefix;
  return a.startsWith(`${b}/`);
}

/**
 * Value of `--name value` or `--name=value` in a token list.
 * @param {string[]} tokens
 * @param {string} name
 * @returns {string|undefined}
 */
function flagValue(tokens, name) {
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i] === `--${name}`) return tokens[i + 1];
    if (tokens[i].startsWith(`--${name}=`)) return tokens[i].slice(name.length + 3);
  }
  return undefined;
}

/**
 * Is any segment of `command` an AI-DLC orchestrate `report` for `stage` with `--result approved`?
 * @param {string} command
 * @param {string} stage
 * @returns {boolean}
 */
export function isApproveCommand(command, stage) {
  return tokenize(command).some(
    (t) =>
      t.includes('report') &&
      t.some((x) => /aidlc/i.test(x)) &&
      (t.includes('orchestrate') || t.some((x) => /aidlc-orchestrate/i.test(x))) &&
      flagValue(t, 'stage') === stage &&
      flagValue(t, 'result') === 'approved',
  );
}

/**
 * Parse an audit shard into blocks of `**Key**: value` fields (blocks start at `## ` headings).
 * @param {string} text
 * @returns {Array<Record<string, string>>}
 */
export function parseAuditBlocks(text) {
  return text
    .split(/^## /m)
    .slice(1)
    .map((block) => {
      /** @type {Record<string, string>} */
      const fields = {};
      for (const m of block.matchAll(/^\*\*([^*]+)\*\*:[ \t]*(.*)$/gm)) fields[m[1].trim()] = m[2].trim();
      return fields;
    });
}

/** @param {string} p @returns {string[]} */
function subdirs(p) {
  try {
    return readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
}

/** @param {unknown} v @returns {v is Record<string, any>} */
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * @param {AidlcOptions} [options]
 * @returns {{mapEvents: (hookType: string, payload: Record<string, any>) => AdapterEvent[]}}
 */
export function createAdapter(options = {}) {
  const recordsRoot = options.recordsRoot || 'aidlc';
  const stateFile = options.stateFile || '.bep/aidlc-adapter.json';
  const stage = options.stage || 'delivery-planning';
  const draftArtifact = options.draftArtifact || 'bolt-plan.md';
  const draftMatch = picomatch(`spaces/*/intents/*/inception/${stage}/${draftArtifact}`, { nocase: IS_WIN });

  /** @param {string} path @returns {AdapterState} */
  function loadState(path) {
    const raw = readJson(path, {});
    return {
      plans: isObject(raw?.plans) ? raw.plans : {},
      approvals: isObject(raw?.approvals) ? raw.approvals : {},
    };
  }

  /** @param {string} path @param {AdapterState} state @param {string} root */
  function saveState(path, state, root) {
    if (isUnder(slash(path), root)) return; // never write inside the AI-DLC records root
    writeJsonAtomic(path, state);
  }

  /**
   * @param {string} cwd
   * @returns {(abs: string) => string}
   */
  function relativeTo(cwd) {
    const base = slash(cwd);
    return (abs) => (isUnder(abs, base) ? abs.slice(base.length + 1) : abs);
  }

  /**
   * @param {Record<string, any>} payload
   * @param {string} cwd Project dir that event paths are relative to.
   * @param {string} root Normalised absolute records root.
   * @param {string} toolCwd The payload cwd, for a relative tool file path.
   * @returns {AdapterEvent[]}
   */
  function mapDraft(payload, cwd, root, toolCwd) {
    const filePath = payload.tool_input?.file_path;
    if (typeof filePath !== 'string' || !filePath) return [];
    const abs = slash(/^[a-zA-Z]:[\\/]|^[\\/]/.test(filePath) ? filePath : resolve(toolCwd, filePath));
    if (!isUnder(abs, root)) return [];
    const rest = abs.slice(root.length + 1);
    if (!draftMatch(rest)) return [];
    if (!existsSync(abs)) return [];
    const rel = relativeTo(cwd);
    const recordDir = rel(`${abs.slice(0, root.length)}/${rest.split('/').slice(0, 4).join('/')}`);
    const planPath = rel(abs);
    const hash = createHash('sha256').update(readFileSync(abs)).digest('hex');
    const statePath = slash(resolve(cwd, stateFile));
    const state = loadState(statePath);
    if (state.plans[planPath] === hash) return [];
    state.plans[planPath] = hash;
    saveState(statePath, state, root);
    return [{ event: 'plan.drafted', data: { recordDir, planPath, planYamlPath: rel(`${dirname(abs)}/plan.yaml`), hash, changedFiles: [planPath] } }];
  }

  /**
   * Scan every record's audit shards for approvals of the stage newer than the cursor.
   *
   * A record with no cursor (first run, deleted state, another project dir) is seeded with its
   * newest approval and emits nothing, so history is never replayed. The exception is a matching
   * approve command that just ran: then an approval from the last RECENT_MS still emits.
   * The cursor value `''` means "seen, no approval yet": any later approval emits.
   * @param {string} cwd
   * @param {string} root
   * @param {boolean} fromCommand True when an approve command for the stage just ran.
   * @returns {AdapterEvent[]}
   */
  function scanApprovals(cwd, root, fromCommand) {
    const now = options.now ? options.now() : Date.now();
    const rel = relativeTo(cwd);
    const statePath = slash(resolve(cwd, stateFile));
    const state = loadState(statePath);
    /** @type {AdapterEvent[]} */
    const events = [];
    let changed = false;
    for (const space of subdirs(`${root}/spaces`)) {
      for (const intent of subdirs(`${root}/spaces/${space}/intents`)) {
        const recordAbs = `${root}/spaces/${space}/intents/${intent}`;
        const recordDir = rel(recordAbs);
        const seeded = typeof state.approvals[recordDir] === 'string';
        const cursor = Date.parse(state.approvals[recordDir] ?? '');
        /** @type {{ts: number, raw: string}|null} */
        let newest = null;
        let files;
        try {
          files = readdirSync(`${recordAbs}/audit`).filter((f) => f.endsWith('.md'));
        } catch {
          if (!seeded) {
            state.approvals[recordDir] = '';
            changed = true;
          }
          continue;
        }
        for (const file of files) {
          let text;
          try {
            // A shard last written at or before the cursor cannot hold a newer approval: skip it
            // without reading, so a Stop does not re-parse every audit shard every turn.
            if (!Number.isNaN(cursor) && statSync(`${recordAbs}/audit/${file}`).mtimeMs <= cursor) continue;
            text = readFileSync(`${recordAbs}/audit/${file}`, 'utf8');
          } catch (err) {
            process.stderr.write(`bep: aidlc adapter could not read audit shard ${file}: ${err.message}\n`);
            continue;
          }
          for (const b of parseAuditBlocks(text)) {
            if (b.Event !== 'GATE_APPROVED') continue;
            const together = (b['Approves Together'] ?? '').split(/[\s,]+/).filter(Boolean);
            if (b.Stage !== stage && !together.includes(stage)) continue;
            const ts = Date.parse(b.Timestamp ?? '');
            if (Number.isNaN(ts) || (!Number.isNaN(cursor) && ts <= cursor)) continue;
            if (!newest || ts > newest.ts) newest = { ts, raw: b.Timestamp };
          }
        }
        if (!seeded) {
          state.approvals[recordDir] = newest?.raw ?? '';
          changed = true;
          if (!(fromCommand && newest && newest.ts >= now - RECENT_MS)) continue;
        } else if (!newest) {
          continue;
        } else {
          state.approvals[recordDir] = newest.raw;
          changed = true;
        }
        events.push({ event: 'plan.approved', data: { recordDir, approvedAt: newest.raw, planYamlPath: `${recordDir}/inception/${stage}/plan.yaml` } });
      }
    }
    if (changed) saveState(statePath, state, root);
    return events;
  }

  return {
    /**
     * @param {string} hookType `Stop` or `PostToolUse`.
     * @param {Record<string, any>} payload
     * @param {{projectDir?: string}} [opts] `projectDir` from the hook runner (used when the options set none).
     * @returns {AdapterEvent[]}
     */
    mapEvents(hookType, payload, opts = {}) {
      try {
        if (!isObject(payload)) return [];
        const toolCwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
        const cwd = options.projectDir || opts?.projectDir || toolCwd;
        const root = slash(resolve(cwd, recordsRoot));
        if (hookType === 'Stop') return scanApprovals(cwd, root, false);
        if (hookType !== 'PostToolUse') return [];
        if (WRITE_TOOLS.has(payload.tool_name)) return mapDraft(payload, cwd, root, toolCwd);
        if (payload.tool_name === 'Bash') {
          const command = payload.tool_input?.command;
          if (typeof command === 'string' && isApproveCommand(command, stage)) return scanApprovals(cwd, root, true);
        }
        return [];
      } catch (err) {
        process.stderr.write(`bep: aidlc adapter failed to map ${hookType} event: ${err.message}\n`);
        return [];
      }
    },
  };
}

/**
 * Options from the environment: `BEP_AIDLC_ROOT`, `BEP_AIDLC_STATE`, `CLAUDE_PROJECT_DIR`.
 * @param {Record<string, string|undefined>} env
 * @returns {AidlcOptions}
 */
export function optionsFromEnv(env) {
  return { recordsRoot: env.BEP_AIDLC_ROOT || undefined, stateFile: env.BEP_AIDLC_STATE || undefined, projectDir: env.CLAUDE_PROJECT_DIR || undefined };
}

/**
 * Default adapter entry point used by `--adapter`: options come from the environment.
 * @param {string} hookType
 * @param {Record<string, any>} payload
 * @param {{projectDir?: string}} [opts]
 * @returns {AdapterEvent[]}
 */
export function mapEvents(hookType, payload, opts) {
  return createAdapter(optionsFromEnv(process.env)).mapEvents(hookType, payload, opts);
}
