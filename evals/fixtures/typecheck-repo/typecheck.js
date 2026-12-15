// Stand-in type checker: fails when a number-typed constant is given a string value.
import { readdirSync, readFileSync } from 'node:fs';

let failed = false;
for (const f of readdirSync('src').filter((n) => n.endsWith('.js'))) {
  readFileSync(`src/${f}`, 'utf8').split('\n').forEach((line, i) => {
    if (/^\s*\/\*\* @type \{number\} \*\/\s*$/.test(line)) {
      const next = readFileSync(`src/${f}`, 'utf8').split('\n')[i + 1] ?? '';
      if (/=\s*['"]/.test(next)) {
        console.error(`src/${f}:${i + 2}: TS2322 Type 'string' is not assignable to type 'number'.`);
        failed = true;
      }
    }
  });
}
process.exit(failed ? 1 : 0);
