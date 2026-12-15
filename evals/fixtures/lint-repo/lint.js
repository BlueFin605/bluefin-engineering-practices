// Stand-in linter: fails on a leftover `debugger` statement or a `var` declaration in src/.
import { readdirSync, readFileSync } from 'node:fs';

let failed = false;
for (const f of readdirSync('src').filter((n) => n.endsWith('.js'))) {
  readFileSync(`src/${f}`, 'utf8').split('\n').forEach((line, i) => {
    if (/^\s*debugger\b/.test(line) || /^\s*var\s/.test(line)) {
      console.error(`src/${f}:${i + 1}: unexpected ${line.trim().split(/\s/)[0]} statement`);
      failed = true;
    }
  });
}
process.exit(failed ? 1 : 0);
