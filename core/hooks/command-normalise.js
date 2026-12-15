/**
 * Normalise a parsed command's tokens before they are matched against `humanOnlyCommands` and
 * `askCommands`, so the same action in another spelling is not missed. `variants` returns every reading of
 * the tokens worth matching; a prefix matching any one of them counts.
 *
 * - `npx [flags] <tool> ...` and `npm exec [flags] [--] <tool> ...` read as `<tool> ...` (a `@version`
 *   suffix on the tool is dropped).
 * - `pwsh` / `powershell` with `-File <path>` read as `<script basename> <args after the script>`, whatever
 *   other host flags (`-NoProfile`, `-ExecutionPolicy Bypass`) come before. The original tokens stay a
 *   variant, so a configured `pwsh -File x.ps1` prefix still matches.
 * - `aws` and `cdk` lose their option words (`--profile p`, `--region r`, `--recursive`, `--exclude=x`)
 *   wherever they stand, so `aws --profile p cloudformation deploy` reads `aws cloudformation deploy` and
 *   `aws s3 --recursive rm` reads `aws s3 rm`. Options that take a value are skipped with their value.
 *
 * A prefix should use the bare program name (`deploy-infra.ps1`), not `./deploy-infra.ps1`: programs
 * already arrive without their directory.
 */

/** Options of `npx` that take the next word as their value. */
const NPX_VALUE = new Set(['-p', '--package', '-c', '--call', '--node-arg', '-n', '--workspace', '-w', '--registry', '--userconfig', '--cache', '--prefix']);
/** PowerShell host options that take a value. */
const PS_VALUE = /^-(executionpolicy|ep|ex|windowstyle|w|version|v|psconsolefile|outputformat|of|inputformat|if|configurationname|workingdirectory|wd|settingsfile|custompipename)$/i;
/** Options of `aws` that take the next word as their value (when not written `--opt=value`). */
const AWS_VALUE = new Set([
  '--profile', '--region', '--output', '--query', '--endpoint-url', '--ca-bundle', '--color', '--cli-read-timeout', '--cli-connect-timeout',
  '--cli-binary-format', '--cli-input-json', '--cli-input-yaml', '--cli-auto-prompt', '--exclude', '--include', '--acl', '--storage-class',
  '--sse', '--sse-kms-key-id', '--sse-c', '--sse-c-key', '--sse-c-copy-source', '--sse-c-copy-source-key', '--metadata', '--metadata-directive',
  '--content-type', '--content-encoding', '--content-language', '--content-disposition', '--cache-control', '--expires', '--grants',
  '--source-region', '--page-size', '--request-payer', '--website-redirect', '--expected-size', '--follow-symlinks', '--checksum-algorithm',
]);
/** Options of `cdk` that take the next word as their value (when not written `--opt=value`). */
const CDK_VALUE = new Set([
  '--profile', '-a', '--app', '-c', '--context', '-o', '--output', '-r', '--role-arn', '-p', '--plugin', '--toolkit-stack-name', '--build',
  '--proxy', '--ca-bundle-path', '--notices', '--lookups', '-e', '--exclusively', '-O', '--outputs-file', '--parameters', '--require-approval',
  '--change-set-name', '--concurrency', '--progress', '--rollback', '--hotswap', '-m', '--method', '--asset-parallelism', '-j', '--json-path',
  '--ec2creds', '--version-reporting', '--path-metadata', '--asset-metadata', '--staging', '--trace', '--strict',
]);
const VALUE_OPTIONS = /** @type {Record<string, Set<string>>} */ ({ aws: AWS_VALUE, cdk: CDK_VALUE });
/** Options that are plain switches although they sit in a value set above: none; kept for clarity. */

/**
 * @param {string[]} tokens
 * @returns {string[]}
 */
function unwrapRunner(tokens) {
  let t = tokens;
  for (let guard = 0; guard < 8 && t.length > 0; guard += 1) {
    const exec = t[0] === 'npm' && (t[1] === 'exec' || t[1] === 'x');
    if (t[0] !== 'npx' && !exec) break;
    let at = exec ? 2 : 1;
    while (at < t.length) {
      const w = t[at];
      if (w === '--') {
        at += 1;
        break;
      }
      if (!w.startsWith('-') || w === '-') break;
      at += !w.includes('=') && NPX_VALUE.has(w) ? 2 : 1;
    }
    if (at >= t.length) return t;
    const tool = t[at].startsWith('@') ? t[at] : t[at].replace(/@[^@/]*$/, '');
    t = [tool, ...t.slice(at + 1)];
  }
  return t;
}

/**
 * The script a `pwsh -File` call runs, as a bare name, with the words after it.
 * @param {string[]} tokens
 * @param {string[][]} prefixes To read a path whose separators a Bash line already ate.
 * @returns {string[]|undefined}
 */
function powershellFile(tokens, prefixes) {
  if (tokens[0] !== 'pwsh' && tokens[0] !== 'powershell') return undefined;
  for (let i = 1; i < tokens.length; i += 1) {
    const a = tokens[i];
    if (/^-f(i(le?)?)?$/i.test(a) && tokens[i + 1] !== undefined) {
      const path = tokens[i + 1];
      const base = path.replace(/^.*[\\/]/, '');
      // `-File dir\x.ps1` typed on a Bash line reaches here as `dirx.ps1`: a script name the prefix ends is that script.
      const named = prefixes.map((p) => p[0]).find((w) => w !== undefined && w !== base && base.toLowerCase().endsWith(w.toLowerCase()) && /\.\w+$/.test(w));
      return [named ?? base, ...tokens.slice(i + 2)];
    }
    if (PS_VALUE.test(a)) i += 1;
    else if (!a.startsWith('-')) return undefined;
  }
  return undefined;
}

/**
 * @param {string[]} tokens
 * @returns {string[]}
 */
function withoutOptions(tokens) {
  const program = tokens[0];
  const values = VALUE_OPTIONS[program];
  if (!values) return tokens;
  const out = [program];
  for (let i = 1; i < tokens.length; i += 1) {
    const w = tokens[i];
    if (w === '--') {
      out.push(...tokens.slice(i + 1));
      break;
    }
    if (!w.startsWith('-') || w === '-') out.push(w);
    else if (!w.includes('=') && values.has(w)) i += 1;
  }
  return out;
}

/**
 * Every reading of a parsed command worth matching.
 * @param {string[]} raw Program first, then its arguments.
 * @param {string[][]} prefixes The configured prefixes (only their first words are used).
 * @returns {string[][]}
 */
export function variants(raw, prefixes = []) {
  const base = unwrapRunner(raw);
  /** @type {string[][]} */
  const out = [withoutOptions(base)];
  const script = powershellFile(base, prefixes);
  if (script) out.push(script);
  if (base !== raw && !out.some((o) => o.join('\0') === raw.join('\0'))) out.push(raw);
  return out;
}
