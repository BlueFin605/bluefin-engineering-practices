import { join } from 'node:path';

const MATCHERS = {
  PreToolUse: 'Bash|PowerShell',
  PostToolUse: 'Bash|PowerShell|Write|Edit|MultiEdit',
};
const SCRIPTS = {
  Stop: 'stop.js',
  PreToolUse: 'pre-tool-use.js',
  PostToolUse: 'post-tool-use.js',
  SessionStart: 'session-start.js',
  SubagentStart: 'subagent-start.js',
  SubagentStop: 'subagent-stop.js',
};

/** @param {string} p */
const fwd = (p) => p.replace(/\\/g, '/');

/**
 * The fixture-local `.claude/settings.json`, registering this framework's hook entry scripts as the README's install
 * section does. Paths to the framework are absolute (the fixture is not inside it); the log sits in the fixture.
 * @param {string} repoRoot The framework checkout.
 * @returns {{hooks: Record<string, unknown[]>}}
 */
export function buildSettings(repoRoot) {
  const pack = fwd(join(repoRoot, 'practices'));
  /** @type {Record<string, unknown[]>} */
  const hooks = {};
  for (const [event, script] of Object.entries(SCRIPTS)) {
    const command = `node "${fwd(join(repoRoot, 'core', 'hooks', script))}" --pack "${pack}" --log "$CLAUDE_PROJECT_DIR/.bep/events.jsonl"`;
    const entry = { hooks: [{ type: 'command', command, timeout: 300 }] };
    const matcher = /** @type {Record<string, string>} */ (MATCHERS)[event];
    hooks[event] = [matcher ? { matcher, ...entry } : entry];
  }
  return { hooks };
}
