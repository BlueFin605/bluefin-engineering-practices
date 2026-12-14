// Pure aggregation for the reviewer variance measurement (see variance.js).
import { distinctMustFixItems } from '../../core/reviewer.js';

/**
 * @typedef {import('../../core/reviewer.js').ReviewResult} ReviewResult
 * @typedef {{min: number, median: number, max: number}} Spread
 * @typedef {{severity: string, item: string, runs: number}} FlippingFinding
 * @typedef {{
 *   runs: number, okRuns: number, failedRuns: Array<{reason: string, count: number}>,
 *   passCount: number, failCount: number, agreementRate: number|null,
 *   mustFix: Spread|null, findingCount: Spread|null,
 *   tokens: {total: number, mean: number}, cost: {total: number, mean: number},
 *   flipping: FlippingFinding[], mustFixPartial: boolean,
 *   mustFixItems: Array<{item: string, runs: number}>, confirmTriggers: number, itemIdFill: {filled: number, total: number}
 * }} CaseStats
 */

/**
 * Normalise a checklist item label so trivially different wordings match across runs.
 * @param {string} item
 * @returns {string}
 */
export function normaliseItem(item) {
  return String(item).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * Identity of a finding across runs: the checklist number when the reviewer gave one, else the
 * normalised label. Numbered and unlabelled findings never collide.
 * @param {{item: string, itemId?: number|null}} x
 * @returns {string}
 */
export function findingKey(x) {
  return Number.isInteger(x.itemId) ? `#${x.itemId}` : `~${normaliseItem(x.item)}`;
}

/**
 * @param {number[]} xs
 * @returns {Spread|null}
 */
function spread(xs) {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  const median = s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  return { min: s[0], median, max: s[s.length - 1] };
}

const sum = (xs) => xs.reduce((a, b) => a + b, 0);

/**
 * Aggregate per-run results for one case.
 * @param {ReviewResult[]} results
 * @returns {CaseStats}
 */
export function aggregate(results) {
  const oks = results.filter((r) => r.ok);
  const failedByReason = new Map();
  for (const r of results) {
    if (!r.ok) failedByReason.set(r.reason, (failedByReason.get(r.reason) ?? 0) + 1);
  }
  const passCount = oks.filter((r) => r.pass).length;
  const failCount = oks.length - passCount;

  // Findings keyed by severity + checklist number (or normalised label), counted at most once per run.
  const seen = new Map();
  for (const r of oks) {
    const inRun = new Map();
    for (const x of r.findings) {
      const k = `${x.severity}|${findingKey(x)}`;
      if (!inRun.has(k)) inRun.set(k, x);
    }
    for (const [k, x] of inRun) {
      const cur = seen.get(k) ?? { severity: x.severity, item: x.item, runs: 0 };
      cur.runs += 1;
      seen.set(k, cur);
    }
  }
  const flipping = [...seen.values()].filter((x) => x.runs < oks.length);

  // Must-fix checklist items and how many runs raised each.
  const mustFixRuns = new Map();
  for (const r of oks) {
    for (const k of new Set(r.findings.filter((x) => x.severity === 'must-fix').map(findingKey))) mustFixRuns.set(k, (mustFixRuns.get(k) ?? 0) + 1);
  }
  const allFindings = oks.flatMap((r) => r.findings);
  const tokens = sum(results.map((r) => (r.ok && r.tokens) || 0));
  const cost = sum(results.map((r) => (r.ok && r.costUsd) || 0));
  return {
    runs: results.length,
    okRuns: oks.length,
    failedRuns: [...failedByReason].map(([reason, count]) => ({ reason, count })),
    passCount,
    failCount,
    agreementRate: oks.length ? Math.max(passCount, failCount) / oks.length : null,
    mustFix: spread(oks.map((r) => r.findings.filter((x) => x.severity === 'must-fix').length)),
    findingCount: spread(oks.map((r) => r.findings.length)),
    tokens: { total: tokens, mean: oks.length ? tokens / oks.length : 0 },
    cost: { total: cost, mean: oks.length ? cost / oks.length : 0 },
    flipping,
    mustFixPartial: flipping.some((x) => x.severity === 'must-fix'),
    mustFixItems: [...mustFixRuns].map(([k, runs]) => ({ item: k.replace(/^[#~]/, ''), runs })),
    // Runs the blocking policy would re-run: a failure resting on exactly one distinct must-fix item.
    confirmTriggers: oks.filter((r) => distinctMustFixItems(r.findings) === 1).length,
    itemIdFill: { filled: allFindings.filter((x) => Number.isInteger(x.itemId)).length, total: allFindings.length },
  };
}

/** @param {Spread|null} s */
const spreadText = (s) => (s ? `${s.min} / ${s.median} / ${s.max}` : 'n/a');

/**
 * Markdown table, one row per case.
 * @param {Array<{name: string, stats: CaseStats}>} rows
 * @returns {string}
 */
export function formatTable(rows) {
  const head = ['Case', 'OK/runs', 'Agreement', 'Pass/Fail', 'Must-fix min/med/max', 'Findings min/med/max', 'Flipping', 'Would confirm', 'itemId filled', 'Mean cost'];
  const lines = [`| ${head.join(' | ')} |`, `|${head.map(() => ' --- ').join('|')}|`];
  for (const { name, stats: s } of rows) {
    const cells = [
      name,
      `${s.okRuns}/${s.runs}`,
      s.agreementRate === null ? 'n/a' : `${Math.round(s.agreementRate * 100)}%`,
      `${s.passCount}/${s.failCount}`,
      spreadText(s.mustFix),
      spreadText(s.findingCount),
      String(s.flipping.length),
      String(s.confirmTriggers),
      `${s.itemIdFill.filled}/${s.itemIdFill.total}`,
      `$${s.cost.mean.toFixed(3)}`,
    ];
    lines.push(`| ${cells.join(' | ')} |`);
  }
  return lines.join('\n');
}
