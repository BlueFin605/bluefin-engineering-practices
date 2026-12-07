#!/usr/bin/env node
// Claude Code Stop hook entry. Usage:
//   node stop.js [--pack <dir>] [--profile <dir>] [--log <file>] [--adapter <module>]
// or set BEP_CONFIG to a JSON file with the same keys. See cli.js.
// Reviewer sessions (BEP_REVIEWER=1) must never be gated: exit before loading anything.
if (process.env.BEP_REVIEWER !== '1') {
  const { main } = await import('./cli.js');
  await main('Stop', process.argv.slice(2));
}
