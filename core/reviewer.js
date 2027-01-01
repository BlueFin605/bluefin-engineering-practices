import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';

// Plan reviewer: one `claude -p` run per review (Sonnet, no tools, minimal context).
// Invocation per spike S2 (docs/engineering-practices/findings/s2-claude-p-reviewer.md).
// Fails closed: any problem returns {ok: false, reason}, never a pass.

export const DEFAULT_TIMEOUT_MS = 100_000;

const SYSTEM_PROMPTS = {
  plan: 'You are a strict reviewer of engineering work plans. Apply the checklist to the artifacts. Output only the structured result.',
  'pull-request': 'You are a strict code reviewer of a pull request. Apply the checklist to the diff. Report only problems the diff shows. Output only the structured result.',
};

const SCHEMA = {
  type: 'object',
  properties: {
    pass: { type: 'boolean' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: ['must-fix', 'should-fix', 'note'] },
          item: { type: 'string' },
          itemId: { type: ['integer', 'null'] },
          message: { type: 'string' },
        },
        required: ['severity', 'item', 'itemId', 'message'],
      },
    },
  },
  required: ['pass', 'findings'],
};

/**
 * @typedef {{checklist: string, artifacts: Array<{name: string, text: string}>, spec?: string, kind?: 'plan'|'pull-request', repo?: RepoInfo}} ReviewInput
 * @typedef {{name: string, visibility: 'PUBLIC'|'PRIVATE'|'INTERNAL'|'unknown'}} RepoInfo
 * @typedef {{severity: 'must-fix'|'should-fix'|'note', item: string, itemId?: number|null, message: string}} Finding
 * @typedef {{ok: true, pass: boolean, findings: Finding[], usage?: object, tokens?: number, costUsd?: number, durationMs?: number}
 *   | {ok: false, reason: string}} ReviewResult
 */

/**
 * @typedef {{ran: boolean, verdict?: 'pass'|'fail'|'error', firstRunItemIds?: Array<number|null>, note?: string}} Confirmation
 */

/**
 * Number of distinct checklist items the must-fix findings were raised against. Findings
 * with the same integer `itemId` count once; a finding without one counts by itself.
 * @param {Finding[]} findings
 * @returns {number}
 */
export function distinctMustFixItems(findings) {
  const ids = new Set();
  let unnumbered = 0;
  for (const f of findings) {
    if (f.severity !== 'must-fix') continue;
    if (Number.isInteger(f.itemId)) ids.add(f.itemId);
    else unnumbered += 1;
  }
  return ids.size + unnumbered;
}

/**
 * The blocking policy, in one place: a review blocks on must-fix findings, but a failure that
 * rests on exactly one checklist item (the shape most exposed to severity drift) is confirmed
 * with one more run. The rerun must also fail for the block to stand. A rerun that passes is a
 * non-blocking pass with a note; a rerun that errors keeps the original failure (fail closed).
 * Passes and failures on two or more items are never re-run.
 * @param {ReviewInput} input
 * @param {{review?: (input: ReviewInput, opts?: any) => Promise<ReviewResult>, rerunOpts?: () => any|null} & Record<string, any>} [opts]
 *   `review` is injectable for tests; `rerunOpts` supplies the options for the second run, or null to skip it (no time left).
 * @returns {Promise<ReviewResult & {confirmation?: Confirmation}>}
 */
export async function reviewWithConfirmation(input, opts = {}) {
  const { review: run = review, rerunOpts, ...runOpts } = opts;
  const first = await run(input, runOpts);
  if (!first.ok) return first;
  const mustFix = first.findings.filter((f) => f.severity === 'must-fix');
  if (mustFix.length === 0 || distinctMustFixItems(first.findings) !== 1) return first;
  const second = rerunOpts ? rerunOpts() : runOpts;
  if (second === null) return { ...first, confirmation: { ran: false } };
  const again = await run(input, second);
  const firstRunItemIds = [...new Set(mustFix.map((f) => f.itemId ?? null))];
  const tokens = (first.tokens ?? 0) + (again.ok ? again.tokens ?? 0 : 0);
  const costUsd = (first.costUsd ?? 0) + (again.ok ? again.costUsd ?? 0 : 0);
  const total = { ...(tokens > 0 && { tokens }), ...(costUsd > 0 && { costUsd }) };
  if (!again.ok) return { ...first, ...total, confirmation: { ran: true, verdict: 'error', firstRunItemIds } };
  if (again.findings.some((f) => f.severity === 'must-fix')) return { ...again, ...total, confirmation: { ran: true, verdict: 'fail', firstRunItemIds } };
  const label = firstRunItemIds[0] === null ? `"${mustFix[0].item}"` : `item ${firstRunItemIds[0]}`;
  return {
    ...again,
    ...total,
    confirmation: {
      ran: true,
      verdict: 'pass',
      firstRunItemIds,
      note: `Not blocking: the first review run raised must-fix on ${label}, and the confirmation run did not.`,
    },
  };
}

/**
 * Locate the claude executable. `CLAUDE_BIN` wins. On Windows the PATH entry is usually an npm
 * `.cmd` shim, which cannot be spawned without a shell (a shell mangles --json-schema), so look
 * for a real claude.exe on PATH or beside the npm shim.
 * @param {Record<string, string|undefined>} [env]
 * @returns {string}
 */
export function resolveClaudeBin(env = process.env) {
  if (env.CLAUDE_BIN) return env.CLAUDE_BIN;
  if (process.platform !== 'win32') return 'claude';
  for (const dir of (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean)) {
    for (const candidate of [join(dir, 'claude.exe'), join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return 'claude';
}

/** @param {string} out @returns {any} */
function parseOutput(out) {
  let j = JSON.parse(out);
  if (Array.isArray(j)) j = j.find((/** @type {any} */ m) => m?.type === 'result');
  return j;
}

/**
 * Why claude exited non-zero. With `--output-format json` its own error (such as an expired login) is the
 * result on stdout; stderr, which may hold an unrelated warning, is used only when stdout has none.
 * @param {string} out @param {string} errOut @returns {string}
 */
function exitDetail(out, errOut) {
  try {
    const result = parseOutput(out)?.result;
    if (typeof result === 'string' && result.trim()) return result.trim();
  } catch {
    return errOut.trim() || out.trim(); // a plain-text crash or usage message
  }
  return errOut.trim();
}

/** @param {unknown} text @returns {any} */
function parseLooseJson(text) {
  if (typeof text !== 'string') return undefined;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  for (const candidate of [text.trim(), fenced?.[1]?.trim()]) {
    if (!candidate) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // try the next form
    }
  }
  return undefined;
}

/**
 * Validate the reviewer's verdict.
 * @param {any} v
 * @returns {{pass: boolean, findings: Finding[]}|undefined}
 */
function checkVerdict(v) {
  if (!v || typeof v !== 'object' || typeof v.pass !== 'boolean' || !Array.isArray(v.findings)) return undefined;
  for (const f of v.findings) {
    if (!f || !['must-fix', 'should-fix', 'note'].includes(f.severity) || typeof f.item !== 'string' || typeof f.message !== 'string') return undefined;
    if (f.itemId !== undefined && f.itemId !== null && !Number.isInteger(f.itemId)) return undefined;
  }
  return { pass: v.pass, findings: v.findings };
}

/**
 * Build the stdin prompt: checklist, artifacts, spec.
 * @param {ReviewInput} input
 * @returns {string}
 */
export function buildPrompt({ checklist, artifacts, spec, kind = 'plan', repo }) {
  const parts = [];
  if (repo) {
    parts.push('# Repository', `Name: ${repo.name}\nVisibility: ${repo.visibility}\nA rule that applies only to a public repository applies here only when the visibility is PUBLIC; when it is unknown, treat the repository as public.`);
  }
  parts.push('# Review checklist', checklist.trim());
  for (const a of artifacts) parts.push(`# Artifact: ${a.name}`, '```', a.text.trim(), '```');
  if (spec) parts.push('# Spec (the plan must implement this)', spec.trim());
  parts.push(kind === 'pull-request'
    ? 'Review the diff against the checklist. Report each problem as a finding with severity must-fix, should-fix or note and the checklist item it concerns: `item` is a short label and `itemId` is the number of that checklist item as an integer, or null when the finding does not belong to a numbered checklist item. Set pass to false if there is any must-fix finding.'
    : 'Review the artifacts against the checklist. Report each problem as a finding with severity must-fix, should-fix or note and the checklist item it concerns: `item` is a short label and `itemId` is the number of that checklist item as an integer, or null when the finding does not belong to a numbered checklist item. Set pass to false if there is any must-fix finding.');
  return parts.join('\n\n');
}

/**
 * Run one review. Never throws.
 * @param {ReviewInput} input
 * @param {{spawn?: typeof nodeSpawn, bin?: string, timeoutMs?: number, model?: string, env?: Record<string, string|undefined>, cwd?: string}} [opts]
 * @returns {Promise<ReviewResult>}
 */
export function review(input, opts = {}) {
  const { spawn = nodeSpawn, timeoutMs = DEFAULT_TIMEOUT_MS, model = 'sonnet' } = opts;
  const bin = opts.bin ?? resolveClaudeBin(opts.env ?? process.env);
  const args = [
    '-p', '--output-format', 'json', '--model', model, '--no-session-persistence', '--safe-mode',
    '--tools', '',
    '--json-schema', JSON.stringify(SCHEMA),
    '--system-prompt', SYSTEM_PROMPTS[input.kind ?? 'plan'] ?? SYSTEM_PROMPTS.plan,
  ];
  const prompt = buildPrompt(input);

  return new Promise((resolve) => {
    let settled = false;
    /** @type {any} */
    let child;
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    let timer;
    const done = (/** @type {ReviewResult} */ r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const unavailable = (/** @type {string} */ why) => done({ ok: false, reason: why });
    try {
      child = spawn(bin, args, { env: { ...(opts.env ?? process.env), BEP_REVIEWER: '1' }, cwd: opts.cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      return unavailable(`cannot start claude: ${err instanceof Error ? err.message : err}`);
    }
    let out = '';
    let errOut = '';
    child.stdout?.on('data', (/** @type {any} */ d) => { out += d; });
    child.stderr?.on('data', (/** @type {any} */ d) => { errOut += d; });
    child.on('error', (/** @type {Error} */ err) => unavailable(`cannot run claude: ${err.message}`));
    // A child that exits early makes the prompt write fail (EPIPE) asynchronously; without a
    // listener that error would crash the hook outside its try/catch.
    child.stdin?.on?.('error', (/** @type {Error} */ err) => unavailable(`cannot write prompt: ${err.message}`));
    timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      unavailable(`timed out after ${Math.round(timeoutMs / 1000)}s`);
    }, timeoutMs);
    child.on('close', (/** @type {number|null} */ code) => {
      if (code !== 0) {
        const detail = exitDetail(out, errOut);
        return unavailable(`claude exited with code ${code}${detail && `: ${detail.slice(0, 300)}`}`);
      }
      /** @type {any} */
      let j;
      try {
        j = parseOutput(out);
      } catch {
        return unavailable('output is not JSON');
      }
      if (!j || typeof j !== 'object') return unavailable('no result in output');
      if (j.is_error) return unavailable(`claude reported an error${typeof j.result === 'string' ? `: ${j.result.slice(0, 200)}` : ''}`);
      const verdict = checkVerdict(j.structured_output) ?? checkVerdict(parseLooseJson(j.result));
      if (!verdict) return unavailable('unparseable reviewer output');
      const u = j.usage ?? {};
      const tokens = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens']
        .reduce((n, k) => n + (Number.isFinite(u[k]) ? u[k] : 0), 0);
      done({
        ok: true,
        ...verdict,
        ...(j.usage && { usage: j.usage }),
        ...(tokens > 0 && { tokens }),
        ...(typeof j.total_cost_usd === 'number' && { costUsd: j.total_cost_usd }),
        ...(typeof j.duration_ms === 'number' && { durationMs: j.duration_ms }),
      });
    });
    try {
      child.stdin.end(prompt);
    } catch (err) {
      unavailable(`cannot write prompt: ${err instanceof Error ? err.message : err}`);
    }
  });
}

