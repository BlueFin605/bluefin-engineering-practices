import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

/** Escalations listed in the Markdown report; the rest are counted only. */
const ESCALATION_CAP = 20;
/** Untagged blocks listed in the Markdown report; the rest are counted only (the JSON lists them all). */
const UNTAGGED_CAP = 50;

const USAGE = 'usage: node core/log-summary.js --log <file> [--since <ISO date>] [--initiative <label>] [--repo <name>] [--json]';

/**
 * One event-log line as written by core/log.js. Optional fields are checked before use:
 * later tickets add `costUsd` and `initiative`, and older lines lack them.
 *
 * @typedef {object} Entry
 * @property {string} ts
 * @property {string} event
 * @property {string} [repo]
 * @property {string[]} [repos] Every repo the event concerned; when present it replaces `repo`.
 * @property {'allow'|'block'|'deferred'|'ask'} [decision]
 * @property {number} [durationMs]
 * @property {number} [tokens]
 * @property {number} [costUsd]
 * @property {string} [initiative]
 * @property {string[]} [initiatives] Every initiative the event concerned; when present it replaces `initiative`.
 * @property {string} [escalation]
 * @property {string} [reason] Why the event blocked (or the escalation text), first 300 characters.
 */

/**
 * A false-positive tag line as written by core/log-tag.js. `ts` is the timestamp of the block it classifies, not
 * of the tag; later tag lines for the same `ts` win. A tag applies to every block whose `ts` is that instant.
 *
 * @typedef {object} Tag
 * @property {'tag'} type
 * @property {string} ts
 * @property {'fp'|'tp'} verdict False positive or true positive.
 * @property {string} [note]
 */

/**
 * Totals over a group of lines. Numeric fields are null when no line in the group
 * carries the value; they render as `-`.
 *
 * @typedef {object} Aggregate
 * @property {string} key Event name, repo or initiative (`-` when absent).
 * @property {number} count
 * @property {number} blocks
 * @property {number} falsePositives Blocks tagged `fp`.
 * @property {number} truePositives Blocks tagged `tp`.
 * @property {number} untaggedBlocks Blocks with no tag.
 * @property {number} deferred Lines whose decision was `deferred`.
 * @property {number} asks Lines whose decision was `ask`.
 * @property {number} blockRate Fraction from 0 to 1.
 * @property {number} escalations
 * @property {number|null} meanMs Mean of `durationMs`.
 * @property {number|null} medianMs Median of `durationMs`.
 * @property {number|null} p90Ms 90th percentile of `durationMs` (nearest rank).
 * @property {number|null} maxMs Largest `durationMs`.
 * @property {number} over30s Lines whose `durationMs` is over 30 000 ms.
 * @property {number|null} tokens Sum of `tokens`.
 * @property {number|null} costUsd Sum of `costUsd`.
 */

/**
 * @typedef {object} Escalation
 * @property {string} ts
 * @property {string} event
 * @property {string} text The line's `escalation` value.
 */

/**
 * @typedef {object} UntaggedBlock
 * @property {string} ts Copy this into `core/log-tag.js --ts`.
 * @property {string} event
 * @property {string} repo
 * @property {string} reason Logged reason (empty for lines written before reasons were logged).
 */

/**
 * @typedef {object} Summary
 * @property {number} total Valid events counted after the `since` filter.
 * @property {number} skipped Non-blank lines that are not a usable event: malformed JSON,
 *   not a JSON object, or without a string `event` and a parseable `ts`.
 * @property {number} filtered Valid events dropped because they are before `since`.
 * @property {string|null} since The `since` value as given, or null.
 * @property {string|null} initiative The `initiative` filter as given, or null.
 * @property {string|null} repo The `repo` filter as given, or null.
 * @property {{first: string, last: string}|null} period Earliest and latest `ts` kept.
 * @property {Aggregate} all Totals over every kept event.
 * @property {Aggregate[]} byEvent Sorted by count, then name.
 * @property {Aggregate[]} byRepo Sorted by count, then name.
 * @property {Aggregate[]|null} byInitiative Null when no kept line has an initiative.
 * @property {Escalation[]} escalations Oldest first.
 * @property {UntaggedBlock[]} untagged Kept blocks with no tag, oldest first (every one, whatever the report caps).
 * @property {number} tags Valid tag lines in the whole log (not narrowed by `since`, `initiative` or `repo`).
 * @property {number} unmatchedTags Valid tag lines whose `ts` matches no kept block.
 */

/**
 * @param {unknown} v
 * @returns {number|null}
 */
function finite(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/**
 * @param {unknown} v
 * @returns {string|null} The value when it is a non-blank string.
 */
function present(v) {
  return typeof v === 'string' && v.trim() !== '' ? v : null;
}

/**
 * @param {unknown} v
 * @returns {string} The value as one trimmed line.
 */
function flat(v) {
  return String(v).replace(/\s*\r?\n\s*/g, ' ').trim();
}

/**
 * @param {unknown} v
 * @returns {string} One line, with pipes escaped for a Markdown table cell.
 */
function cell(v) {
  return flat(v).replace(/\|/g, '\\|');
}

/**
 * @param {unknown} err
 * @returns {string}
 */
function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * @param {unknown} value
 * @returns {Tag|null} The value as a tag, or null when it is not a well-formed tag (wrong verdict, unparseable `ts`).
 */
function asTag(value) {
  const v = /** @type {Record<string, unknown>} */ (value);
  if (v.verdict !== 'fp' && v.verdict !== 'tp') return null;
  if (typeof v.ts !== 'string' || Number.isNaN(Date.parse(v.ts))) return null;
  return /** @type {Tag} */ (value);
}

/**
 * @param {string} line
 * @returns {{entry: Entry}|{tag: Tag|null}|null} The parsed event, a tag line (null tag when malformed), or null when
 *   the line is not usable.
 */
function parseLine(line) {
  let value;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.type === 'tag') return { tag: asTag(value) };
  if (typeof value.event !== 'string' || typeof value.ts !== 'string') return null;
  if (Number.isNaN(Date.parse(value.ts))) return null;
  return { entry: /** @type {Entry} */ (value) };
}

/**
 * @param {Entry} e
 * @returns {string[]} The repos the event concerned: `repos` when it names any, else `repo`, else `-`.
 */
function repoKeys(e) {
  const named = Array.isArray(e.repos) ? e.repos.map(present).filter((v) => v !== null) : [];
  return named.length > 0 ? named : [present(e.repo) ?? '-'];
}

/**
 * @param {Entry} e
 * @returns {string[]} The initiatives the event concerned: `initiatives` when it names any, else `initiative`, else `-`.
 */
function initiativeKeys(e) {
  const named = Array.isArray(e.initiatives) ? e.initiatives.map(present).filter((v) => v !== null) : [];
  return named.length > 0 ? named : [present(e.initiative) ?? '-'];
}

/** A duration over this many milliseconds counts as slow. */
const SLOW_MS = 30000;

/**
 * Nearest-rank percentile: the value at 1-based rank ceil(p/100 * n) of the sorted list,
 * always an actual observation (no interpolation).
 *
 * @param {number[]} sorted Ascending, non-empty.
 * @param {number} p Percentile from 1 to 100.
 * @returns {number}
 */
function nearestRank(sorted, p) {
  return sorted[Math.max(1, Math.ceil((p / 100) * sorted.length)) - 1];
}

/**
 * @param {number[]} sorted Ascending, non-empty.
 * @returns {number} Middle value, or the mean of the two middle values for an even count.
 */
function median(sorted) {
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * @param {string} key
 * @param {Entry[]} entries
 * @param {Map<number, 'fp'|'tp'>} verdicts Tag verdict by block time (ms since epoch).
 * @returns {Aggregate}
 */
function aggregate(key, entries, verdicts) {
  const count = entries.length;
  const blockEntries = entries.filter((e) => e.decision === 'block');
  const blocks = blockEntries.length;
  const verdictOf = (/** @type {Entry} */ e) => verdicts.get(Date.parse(e.ts));
  const falsePositives = blockEntries.filter((e) => verdictOf(e) === 'fp').length;
  const truePositives = blockEntries.filter((e) => verdictOf(e) === 'tp').length;
  const deferred = entries.filter((e) => e.decision === 'deferred').length;
  const asks = entries.filter((e) => e.decision === 'ask').length;
  const escalations = entries.filter((e) => present(e.escalation) !== null).length;
  const durations = entries.map((e) => finite(e.durationMs)).filter((v) => v !== null);
  const tokens = entries.map((e) => finite(e.tokens)).filter((v) => v !== null);
  const costs = entries.map((e) => finite(e.costUsd)).filter((v) => v !== null);
  const sorted = [...durations].sort((a, b) => a - b);
  const sum = (/** @type {number[]} */ xs) => xs.reduce((a, b) => a + b, 0);
  return {
    key,
    count,
    blocks,
    falsePositives,
    truePositives,
    untaggedBlocks: blocks - falsePositives - truePositives,
    deferred,
    asks,
    blockRate: count === 0 ? 0 : blocks / count,
    escalations,
    meanMs: durations.length === 0 ? null : sum(durations) / durations.length,
    medianMs: sorted.length === 0 ? null : median(sorted),
    p90Ms: sorted.length === 0 ? null : nearestRank(sorted, 90),
    maxMs: sorted.length === 0 ? null : sorted[sorted.length - 1],
    over30s: durations.filter((v) => v > SLOW_MS).length,
    tokens: tokens.length === 0 ? null : sum(tokens),
    costUsd: costs.length === 0 ? null : sum(costs),
  };
}

/**
 * @param {Entry[]} entries
 * @param {(e: Entry) => string|string[]} keyOf One key per entry, or several: the entry then counts in each group once.
 * @param {Map<number, 'fp'|'tp'>} verdicts
 * @returns {Aggregate[]}
 */
function groupBy(entries, keyOf, verdicts) {
  /** @type {Map<string, Entry[]>} */
  const groups = new Map();
  for (const e of entries) {
    for (const key of new Set([keyOf(e)].flat())) {
      const group = groups.get(key);
      if (group) group.push(e);
      else groups.set(key, [e]);
    }
  }
  return [...groups.entries()]
    .map(([key, group]) => aggregate(key, group, verdicts))
    .sort((a, b) => {
      if (a.count !== b.count) return b.count - a.count;
      if (a.key === b.key) return 0;
      return a.key < b.key ? -1 : 1;
    });
}

/**
 * Summarise event-log lines (JSONL, as written by core/log.js). Blank lines are ignored.
 * Lines that are not a usable event are counted in `skipped` rather than thrown. Tag lines (see core/log-tag.js) are
 * not events: they are read from the whole log, whatever the filters, and joined to blocks by `ts`; a malformed tag
 * is skipped.
 *
 * @param {Iterable<string>} lines Raw JSONL lines.
 * @param {{since?: string, initiative?: string, repo?: string}} [options] `since`: keep only events whose `ts` is at
 *   or after this ISO date or timestamp. `initiative` and `repo`: keep only events that concern that initiative or repo
 *   (an event naming several matches any of them).
 * @returns {Summary}
 * @throws {RangeError} When `since` is not a parseable date.
 */
export function summarize(lines, { since, initiative, repo } = {}) {
  const sinceText = since ?? null;
  const sinceMs = sinceText === null ? null : Date.parse(sinceText);
  if (sinceMs !== null && Number.isNaN(sinceMs)) throw new RangeError(`invalid --since date: "${sinceText}"`);

  let skipped = 0;
  let filtered = 0;
  /** @type {Entry[]} */
  const entries = [];
  /** @type {Map<number, 'fp'|'tp'>} */
  const verdicts = new Map();
  let tags = 0;
  for (const line of lines) {
    if (line.trim() === '') continue;
    const parsed = parseLine(line);
    if (parsed === null) {
      skipped += 1;
      continue;
    }
    if ('tag' in parsed) {
      if (parsed.tag === null) skipped += 1;
      else {
        tags += 1;
        verdicts.set(Date.parse(parsed.tag.ts), parsed.tag.verdict); // a later tag for the same ts wins
      }
      continue;
    }
    const entry = parsed.entry;
    if (sinceMs !== null && Date.parse(entry.ts) < sinceMs) filtered += 1;
    else if (initiative !== undefined && !initiativeKeys(entry).includes(initiative)) continue;
    else if (repo !== undefined && !repoKeys(entry).includes(repo)) continue;
    else entries.push(entry);
  }

  const byTime = [...entries].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  const hasInitiatives = entries.some((e) => !initiativeKeys(e).includes('-') || initiativeKeys(e).length > 1);

  return {
    total: entries.length,
    skipped,
    filtered,
    since: sinceText,
    initiative: initiative ?? null,
    repo: repo ?? null,
    period: byTime.length === 0 ? null : { first: byTime[0].ts, last: byTime[byTime.length - 1].ts },
    all: aggregate('All events', entries, verdicts),
    byEvent: groupBy(entries, (e) => e.event, verdicts),
    byRepo: groupBy(entries, repoKeys, verdicts),
    byInitiative: hasInitiatives ? groupBy(entries, initiativeKeys, verdicts) : null,
    escalations: byTime
      .filter((e) => present(e.escalation) !== null)
      .map((e) => ({ ts: e.ts, event: e.event, text: String(e.escalation) })),
    untagged: byTime
      .filter((e) => e.decision === 'block' && !verdicts.has(Date.parse(e.ts)))
      .map((e) => ({ ts: e.ts, event: e.event, repo: repoKeys(e)[0], reason: present(e.reason) ?? '' })),
    tags,
    unmatchedTags: [...verdicts.keys()].filter((ms) => !entries.some((e) => e.decision === 'block' && Date.parse(e.ts) === ms)).length,
  };
}

/**
 * @param {Aggregate} a
 * @returns {string}
 */
function metricCells(a) {
  const mean = a.meanMs === null ? '-' : String(Math.round(a.meanMs));
  const ms = (/** @type {number|null} */ v) => (v === null ? '-' : String(Math.round(v)));
  const tokens = a.tokens === null ? '-' : String(Math.round(a.tokens));
  const cost = a.costUsd === null ? '-' : `$${a.costUsd.toFixed(4)}`;
  return `${a.count} | ${a.blocks} | ${Math.round(a.blockRate * 100)}% | ${a.falsePositives} | ${a.untaggedBlocks} | ${a.escalations} | ${mean} | ${ms(a.medianMs)} | ${ms(a.p90Ms)} | ${ms(a.maxMs)} | ${a.over30s} | ${tokens} | ${cost}`;
}

/**
 * @param {string} title
 * @param {string} label Header of the first column.
 * @param {Aggregate[]} rows
 * @param {Aggregate} [total] Appended as a bold total row when given.
 * @returns {string[]}
 */
function section(title, label, rows, total) {
  const lines = [
    `## ${title}`,
    '',
    `| ${label} | Count | Blocks | Block rate | False positives | Untagged blocks | Escalations | Mean ms | Median ms | P90 ms | Max ms | Over 30s | Tokens | Cost |`,
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...rows.map((a) => `| ${cell(a.key)} | ${metricCells(a)} |`),
  ];
  if (total) lines.push(`| **Total** | ${metricCells(total)} |`);
  return [...lines, ''];
}

/**
 * Markdown report for pasting into a retrospective.
 *
 * @param {Summary} summary
 * @returns {string}
 */
export function toMarkdown(summary) {
  const out = ['# Event log summary', ''];
  out.push(`- Period: ${summary.period ? `${summary.period.first} to ${summary.period.last}` : '-'}`);
  out.push(`- Events: ${summary.total}`);
  out.push(`- Skipped (malformed): ${summary.skipped}`);
  if (summary.since !== null) out.push(`- Since: ${cell(summary.since)} (${summary.filtered} earlier events excluded)`);
  if (summary.initiative !== null) out.push(`- Initiative: ${cell(summary.initiative)}`);
  if (summary.repo !== null) out.push(`- Repo: ${cell(summary.repo)}`);
  out.push('');

  if (summary.total === 0) {
    out.push('No events in range.', '');
  } else {
    out.push(...section('By event', 'Event', summary.byEvent, summary.all));
    out.push(...section('By repo', 'Repo', summary.byRepo));
    if (summary.byInitiative) out.push(...section('By initiative', 'Initiative', summary.byInitiative));
  }

  out.push('## Untagged blocks', '');
  if (summary.untagged.length === 0) out.push('None.');
  else out.push('Classify each with `node core/log-tag.js --log <file> --ts <ts> --verdict fp|tp --note "<why>"`.', '');
  for (const b of summary.untagged.slice(0, UNTAGGED_CAP)) {
    out.push(`- ${flat(b.ts)} \`${flat(b.event)}\` (${flat(b.repo)}): ${b.reason === '' ? '(no reason logged)' : flat(b.reason)}`);
  }
  const moreUntagged = summary.untagged.length - UNTAGGED_CAP;
  if (moreUntagged > 0) out.push(`- ...and ${moreUntagged} more (see --json)`);
  if (summary.unmatchedTags > 0) out.push('', `${summary.unmatchedTags} tag(s) match no block in range.`);
  out.push('');

  out.push('## Escalations', '');
  if (summary.escalations.length === 0) out.push('None.');
  for (const e of summary.escalations.slice(0, ESCALATION_CAP)) {
    out.push(`- ${flat(e.ts)} \`${flat(e.event)}\`: ${flat(e.text)}`);
  }
  const more = summary.escalations.length - ESCALATION_CAP;
  if (more > 0) out.push(`- ...and ${more} more`);

  return `${out.join('\n')}\n`;
}

/**
 * CLI body. Prints the Markdown summary (or, with `--json`, the Summary object) to stdout.
 *
 * @param {string[]} argv Arguments after the script name.
 * @returns {number} Exit code: 0 on success, 1 when the log cannot be read, 2 on a usage error.
 */
export function main(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: { log: { type: 'string' }, since: { type: 'string' }, initiative: { type: 'string' }, repo: { type: 'string' }, json: { type: 'boolean' } },
    }));
  } catch (err) {
    console.error(`${errorMessage(err)}\n${USAGE}`);
    return 2;
  }
  if (!values.log) {
    console.error(`--log is required\n${USAGE}`);
    return 2;
  }

  let text;
  try {
    text = readFileSync(values.log, 'utf8');
  } catch (err) {
    const missing = /** @type {{code?: string}} */ (err).code === 'ENOENT';
    console.error(
      missing ? `log file not found: ${values.log}` : `cannot read log file ${values.log}: ${errorMessage(err)}`,
    );
    return 1;
  }

  let summary;
  try {
    summary = summarize(text.split(/\r?\n/), { since: values.since, initiative: values.initiative, repo: values.repo });
  } catch (err) {
    console.error(`${errorMessage(err)}\n${USAGE}`);
    return 2;
  }
  process.stdout.write(values.json ? `${JSON.stringify(summary, null, 2)}\n` : toMarkdown(summary));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
