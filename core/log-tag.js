import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const USAGE = 'usage: node core/log-tag.js --log <file> --ts <ISO timestamp of the block> --verdict fp|tp [--note "<why>"]';

/**
 * @param {unknown} err
 * @returns {string}
 */
function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Tag a logged block as a false positive (`fp`) or a true positive (`tp`) by appending a
 * `{type:'tag', ts, verdict, note}` line to the event log. `ts` is the block's own timestamp, as printed in the
 * summary's "Untagged blocks" list; it applies to every block with that exact instant. Earlier lines are never
 * rewritten; tagging the same `ts` again appends a newer tag, which wins.
 *
 * @param {string[]} argv Arguments after the script name.
 * @returns {number} Exit code: 0 on success, 1 when the log cannot be written, 2 on a usage error.
 */
export function main(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: { log: { type: 'string' }, ts: { type: 'string' }, verdict: { type: 'string' }, note: { type: 'string' } },
    }));
  } catch (err) {
    console.error(`${errorMessage(err)}\n${USAGE}`);
    return 2;
  }
  const { log, ts, verdict, note } = values;
  const fail = (/** @type {string} */ msg) => {
    console.error(`${msg}\n${USAGE}`);
    return 2;
  };
  if (!log) return fail('--log is required');
  if (!ts) return fail('--ts is required');
  if (Number.isNaN(Date.parse(ts)) || !/^\d{4}-\d{2}-\d{2}/.test(ts)) return fail(`--ts is not a valid ISO timestamp: "${ts}"`);
  if (verdict !== 'fp' && verdict !== 'tp') return fail(`--verdict must be fp or tp, got ${verdict === undefined ? 'nothing' : `"${verdict}"`}`);

  try {
    if (!existsSync(log) || !statSync(log).isFile()) {
      console.error(`log file not found: ${log}`);
      return 1;
    }
    // Start on a fresh line if the log ends mid-line (a torn write), so the tag is not glued to it.
    const text = readFileSync(log, 'utf8');
    const lead = text === '' || text.endsWith('\n') ? '' : '\n';
    appendFileSync(log, `${lead}${JSON.stringify({ type: 'tag', ts, verdict, note: note ?? '' })}\n`);
  } catch (err) {
    console.error(`cannot write log file ${log}: ${errorMessage(err)}`);
    return 1;
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
