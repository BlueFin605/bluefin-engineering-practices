#!/usr/bin/env node
// Claude Code SubagentStop hook entry. Usage:
//   node subagent-stop.js [--pack <dir>] [--profile <dir>] [--log <file>] [--adapter <module>]
// or set BEP_CONFIG to a JSON file with the same keys. See cli.js.
// Reviewer sessions (BEP_REVIEWER=1) must never be gated: exit before loading anything.
if (process.env.BEP_REVIEWER !== '1') {
  const { main } = await import('./cli.js');
  await main('SubagentStop', process.argv.slice(2));
}
