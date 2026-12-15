import { join, resolve } from 'node:path';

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
 * Extra packs follow the framework's own practices pack. A config file goes in as `BEP_CONFIG` through the settings
 * `env` block, which is how the hook entry scripts take config. Both are made absolute here.
 * @param {string} repoRoot The framework checkout.
 * @param {{packs?: string[], config?: string}} [extra]
 * `permissions.allow` lists Bash and PowerShell so headless mode does not refuse the calls before a hook sees them: only
 * the hooks decide. That lets the model run shell commands in the throwaway fixture dir.
 * @returns {{env?: Record<string, string>, permissions: {allow: string[]}, hooks: Record<string, unknown[]>}}
 */
export function buildSettings(repoRoot, extra = {}) {
  const packs = [join(repoRoot, 'practices'), ...(extra.packs ?? []).map((p) => resolve(p))];
  const packArgs = packs.map((p) => `--pack "${fwd(p)}"`).join(' ');
  /** @type {Record<string, unknown[]>} */
  const hooks = {};
  for (const [event, script] of Object.entries(SCRIPTS)) {
    const command = `node "${fwd(join(repoRoot, 'core', 'hooks', script))}" ${packArgs} --log "$CLAUDE_PROJECT_DIR/.bep/events.jsonl"`;
    const entry = { hooks: [{ type: 'command', command, timeout: 300 }] };
    const matcher = /** @type {Record<string, string>} */ (MATCHERS)[event];
    hooks[event] = [matcher ? { matcher, ...entry } : entry];
  }
  const permissions = { allow: ['Bash', 'PowerShell'] };
  return extra.config ? { env: { BEP_CONFIG: fwd(resolve(extra.config)) }, permissions, hooks } : { permissions, hooks };
}
