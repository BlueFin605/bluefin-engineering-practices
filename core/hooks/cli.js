import { parseConfig } from './config.js';
import { askUnchecked, runHook } from './run.js';
import { findProjectRoot } from '../state.js';

/** @returns {Promise<string>} */
async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Shared body of the entry scripts. Always exits 0: infrastructure faults fail open (ask, on
 * PreToolUse) and only the gates decide blocking.
 * @param {string} hookType
 * @param {string[]} argv CLI args after the script name.
 */
export async function main(hookType, argv) {
  // The plan reviewer's child claude sets BEP_REVIEWER=1; never run (or log) hooks inside it.
  if (process.env.BEP_REVIEWER === '1') {
    process.exitCode = 0;
    return;
  }
  try {
    const raw = await readStdin();
    const payload = raw.trim() ? JSON.parse(raw) : {};
    const config = parseConfig(argv, process.env, process.env.CLAUDE_PROJECT_DIR || findProjectRoot(payload.cwd || process.cwd()));
    const { output } = await runHook(hookType, payload, config);
    if (output) process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch (err) {
    if (hookType === 'PreToolUse') {
      // Ask is available here, so an unreadable config or payload asks instead of letting the call through unchecked.
      process.stderr.write(`bep: ${hookType} hook failed, asking: ${err.message}\n`);
      const reason = askUnchecked(`hook failure: ${err.message}`);
      process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: hookType, permissionDecision: 'ask', permissionDecisionReason: reason }, systemMessage: `bep: the ${hookType} hook failed (${err.message}); its checks did not run for this call.` })}\n`);
      process.exitCode = 0;
      return;
    }
    process.stderr.write(`bep: ${hookType} hook failed open: ${err.message}\n`);
    // Also tell the human: stderr alone is invisible, and every gate was off for this call.
    process.stdout.write(`${JSON.stringify({ systemMessage: `bep: the ${hookType} hook failed (${err.message}); its checks did not run for this call.` })}\n`);
  }
  process.exitCode = 0;
}
