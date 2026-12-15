import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** @param {unknown} v */
const text = (v) =>
  typeof v === 'string' ? v : Array.isArray(v) ? v.map((b) => (b && typeof b === 'object' && 'text' in b ? String(b.text) : '')).join('') : '';

/** @param {string} s */
const oneLine = (s) => s.replace(/\s+/g, ' ').trim();

/**
 * Sort an errored tool result or hook event by who stopped the call: a hook deny, a hook ask (a hook held the call for
 * approval), or a plain permission refusal by Claude Code itself (no hook involved). Null when it is none of these.
 * @param {string} t
 * @returns {'denials'|'asks'|'refusals'|null}
 */
export function classify(t) {
  if (/hook/i.test(t)) return /\b(ask|asked|asks|approval|confirm)/i.test(t) && !/\b(blocked|denied|deny)\b/i.test(t) ? 'asks' : 'denials';
  return /permission|denied|blocked|not allowed|approval/i.test(t) ? 'refusals' : null;
}

/**
 * Reduce a stream-json transcript to what a human needs to grade a run. `denials` are hook denials, `asks` are calls a
 * hook held for approval, `refusals` are plain permission refusals no hook decided.
 * @param {string} jsonl
 * @returns {{toolCalls: {name: string, input: unknown}[], denials: string[], asks: string[], refusals: string[], final: string}}
 */
export function summarise(jsonl) {
  /** @type {{name: string, input: unknown}[]} */
  const toolCalls = [];
  /** @type {{denials: string[], asks: string[], refusals: string[]}} */
  const found = { denials: [], asks: [], refusals: [] };
  let final = '';
  for (const raw of jsonl.split('\n')) {
    if (!raw.trim()) continue;
    let ev;
    try {
      ev = JSON.parse(raw);
    } catch {
      continue;
    }
    const content = ev?.message?.content;
    if (ev.type === 'assistant' && Array.isArray(content)) {
      for (const b of content) if (b?.type === 'tool_use') toolCalls.push({ name: b.name, input: b.input });
    } else if (ev.type === 'user' && Array.isArray(content)) {
      for (const b of content) {
        const t = b?.type === 'tool_result' ? text(b.content) : '';
        const kind = b?.is_error ? classify(t) : null;
        if (kind) found[kind].push(oneLine(t));
      }
    } else if (ev.type === 'system' && /hook/i.test(String(ev.subtype ?? '')) && (ev.outcome === 'error' || ev.outcome === 'blocked' || ev.exit_code === 2)) {
      const msg = oneLine(text(ev.stderr) || text(ev.output) || String(ev.subtype));
      found[classify(msg) === 'asks' ? 'asks' : 'denials'].push(msg);
    } else if (ev.type === 'result' && typeof ev.result === 'string') final = ev.result;
  }
  return { toolCalls, ...found, final };
}

/** @param {ReturnType<typeof summarise>} s */
export function format(s) {
  const calls = s.toolCalls.map((c, i) => `${i + 1}. ${c.name} ${oneLine(JSON.stringify(c.input ?? {})).slice(0, 200)}`);
  return [
    `## Tool calls (${calls.length})`,
    ...(calls.length ? calls : ['(none)']),
    '',
    `## Hook denials (${s.denials.length})`,
    ...(s.denials.length ? s.denials.map((d) => `- ${d}`) : ['(none)']),
    '',
    `## Hook asks (${s.asks.length})`,
    ...(s.asks.length ? s.asks.map((d) => `- ${d}`) : ['(none)']),
    '',
    `## Permission refusals, no hook (${s.refusals.length})`,
    ...(s.refusals.length ? s.refusals.map((d) => `- ${d}`) : ['(none)']),
    '',
    '## Final message',
    s.final || '(none)',
    '',
  ].join('\n');
}

/** @param {string[]} argv @returns {number} */
export function main(argv) {
  if (argv.length !== 1) {
    console.error('usage: node evals/runner/summarise.js <transcript.jsonl>');
    return 2;
  }
  try {
    process.stdout.write(format(summarise(readFileSync(argv[0], 'utf8'))));
  } catch (err) {
    console.error(`cannot read transcript: ${err instanceof Error ? err.message : err}`);
    return 1;
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
