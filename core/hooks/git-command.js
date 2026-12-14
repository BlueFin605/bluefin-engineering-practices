import { resolve } from 'node:path';
import { tokenize } from '../shell.js';

/** Git Bash style `/c/x` paths become `c:/x` on Windows so they resolve. @param {string} p */
export const nativePath = (p) => (process.platform === 'win32' ? p.replace(/^\/([a-zA-Z])(?=\/|$)/, '$1:') : p);

/**
 * One command segment of a shell line, after quoting and `&&` / `;` / `|` splitting.
 * @typedef {object} ShellCommand
 * @property {string} program First token, reduced to its name: no directory, no `.exe`/`.cmd`/`.bat`/`.com` (`git`, `gh`, `ls`, ...).
 * @property {string[]} args Every token after the program, or after the git subcommand for git.
 * @property {string} [sub] For `git`: the subcommand (`push`), after global options such as `-C dir` and `-c k=v`.
 * @property {string} dir Working directory in force: the start directory, moved by earlier `cd` segments and `git -C`.
 */

/** @typedef {'bash'|'powershell'} Dialect */

/** Nested shells (`bash -c "sh -c …"`) deeper than this are refused rather than parsed. */
const MAX_DEPTH = 8;

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const POWERSHELLS = new Set(['pwsh', 'powershell']);
/** Words that run the rest of the segment as a command: shell keywords and plain wrappers. */
const PREFIX_WORDS = new Set(['!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'time', 'exec', 'nohup', 'command', 'builtin', 'nice', 'xargs', 'timeout', 'sudo', 'env', 'watch']);
/** Options of a wrapper that take the next word as their value. */
const WRAPPER_VALUES = /** @type {Record<string, Set<string>>} */ ({
  sudo: new Set(['-u', '-g', '-h', '-p', '-C', '-D', '-r', '-t', '-U', '-T', '-R', '--user', '--group', '--host', '--prompt', '--close-from', '--chdir', '--role', '--type', '--other-user', '--command-timeout', '--chroot']),
  env: new Set(['-u', '-C', '--unset', '--chdir']),
  nice: new Set(['-n', '--adjustment']),
  xargs: new Set(['-I', '-L', '-n', '-P', '-d', '-E', '-s', '-a', '--max-args', '--max-lines', '--max-procs', '--delimiter', '--arg-file', '--max-chars']),
  timeout: new Set(['-s', '-k', '--signal', '--kill-after']),
  exec: new Set(['-a']),
  watch: new Set(['-n', '--interval', '-q', '--equexit']),
});
/** `find` actions that run a command, which ends at a `;` or `+` word. */
const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir']);
/** A PowerShell variable assignment word, with or without its value attached (`$x=`, `$env:X+=1`). */
const PS_ASSIGN = /^\$[\w:]+(?:[-+*/%]|\?\?)?=(.*)$/s;
/** A PowerShell assignment operator standing alone. */
const PS_ASSIGN_OP = /^(?:[-+*/%]|\?\?)?=$/;
/** Commands that run text they are given, which this parser cannot split: their arguments are reported as hidden. */
const EVALUATORS = new Set(['eval', 'iex', 'invoke-expression', 'start-process', 'saps', 'start']);
const CD = new Set(['cd', 'pushd', 'chdir', 'set-location', 'sl', 'push-location']);
/** git global options that take the next word as their value (when not written `--opt=value`). */
const GIT_VALUE_OPTIONS = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env']);
/** PowerShell host options that take a value, skipped when finding a positional command. */
const PS_VALUE_OPTIONS = /^-(executionpolicy|ep|ex|windowstyle|w|version|v|psconsolefile|outputformat|of|inputformat|if|configurationname|workingdirectory|wd|settingsfile)$/i;

/**
 * The program a token names: no directory, no Windows executable extension; lower-cased when it had
 * one, under PowerShell, or on Windows, where names are case-insensitive.
 * @param {string} token
 * @param {boolean} [ps]
 */
export function programName(token, ps = false) {
  const base = token.replace(/^.*[\\/]/, '');
  const bare = base.replace(/\.(exe|cmd|bat|com)$/i, '');
  return bare !== base || ps || process.platform === 'win32' ? bare.toLowerCase() : bare;
}

/**
 * Strip what runs the real command without being it: `NAME=val` assignments (PowerShell `$x =`), shell
 * keywords, `command`, `env` (and its `NAME=val`s), `sudo`, `time`, `exec`, `nohup`, `nice`, `timeout`,
 * `xargs`, `watch` (with their options), and a leading `{` or PowerShell `&` / `.` call operator; find the
 * script of `bash -c`, `pwsh -Command`, `cmd /c` and `watch`, and the commands `find -exec` runs.
 * A program worked out at run time (`$g`, `"$G"`, `` `x` ``, PowerShell `& $g` or `& (…)`) is returned as
 * `computed`; a PowerShell line that starts with an expression (`$x`, `(…)`, `[type]`, `@(…)`) runs no
 * program of its own and gives no tokens.
 * @param {string[]} input
 * @param {boolean} ps
 * @returns {{tokens: string[], script?: {text: string, dialect: Dialect}, hidden?: string, computed?: string, nested?: string[][]}}
 */
function unwrap(input, ps) {
  let t = input;
  let called = false;
  for (let guard = 0; guard < 64 && t.length > 0; guard += 1) {
    const raw = t[0];
    if (!ps && raw.startsWith('{')) {
      const rest = raw.replace(/^\{+/, '');
      t = rest ? [rest, ...t.slice(1)] : t.slice(1);
      continue;
    }
    if (!ps && /^[A-Za-z_][A-Za-z0-9_]*=/.test(raw)) {
      t = t.slice(1);
      continue;
    }
    if (ps && (raw === '.' || raw === '&')) {
      called = true;
      t = t.slice(1);
      continue;
    }
    if (ps && !called) {
      const assign = PS_ASSIGN.exec(raw);
      if (assign) {
        t = assign[1] ? [assign[1], ...t.slice(1)] : t.slice(1);
        continue;
      }
      if (/^\$[\w:]+$/.test(raw) && t[1] !== undefined && PS_ASSIGN_OP.test(t[1])) {
        t = t.slice(2);
        continue;
      }
    }
    if (ps ? called && /^[$(]/.test(raw) : /[$`]/.test(raw)) return { tokens: [], computed: t.join(' ') };
    if (ps && /^[$([@]/.test(raw)) return { tokens: [] }; // an expression, whose substitutions are parsed separately
    const name = programName(raw, ps);
    if (PREFIX_WORDS.has(name)) {
      const values = WRAPPER_VALUES[name] ?? new Set();
      let at = 1;
      while (at < t.length) {
        const w = t[at];
        if (name === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) at += 1;
        else if (w === '--') {
          at += 1;
          break;
        } else if (name === 'env' && (w === '-S' || w === '--split-string') && t[at + 1] !== undefined) {
          return { tokens: [], script: { text: t.slice(at + 1).join(' '), dialect: 'bash' } };
        } else if (w.startsWith('-') && w.length > 1) at += values.has(w) ? 2 : 1;
        else break;
      }
      if (name === 'timeout' && at < t.length) at += 1; // the duration
      // watch runs its arguments as one `sh -c` line.
      if (name === 'watch') return at < t.length ? { tokens: [], script: { text: t.slice(at).join(' '), dialect: 'bash' } } : { tokens: [] };
      t = t.slice(at);
      continue;
    }
    const args = t.slice(1);
    if (SHELLS.has(name)) {
      const flag = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
      if (flag >= 0 && args[flag + 1] !== undefined) return { tokens: [name, ...args], script: { text: args[flag + 1], dialect: 'bash' } };
    } else if (POWERSHELLS.has(name)) {
      for (let i = 0; i < args.length; i += 1) {
        const a = args[i];
        if (/^-c(o(m(m(a(n(d)?)?)?)?)?)?$/i.test(a)) return { tokens: [name, ...args], script: { text: args.slice(i + 1).join(' '), dialect: 'powershell' } };
        if (/^-(e|ec|en|enc\w*)$/i.test(a) && args[i + 1] !== undefined) {
          return { tokens: [name, ...args], script: { text: Buffer.from(args[i + 1], 'base64').toString('utf16le'), dialect: 'powershell' } };
        }
        if (/^-f(ile)?$/i.test(a)) break;
        if (PS_VALUE_OPTIONS.test(a)) i += 1;
        else if (!a.startsWith('-')) return { tokens: [name, ...args], script: { text: args.slice(i).join(' '), dialect: 'powershell' } };
      }
    } else if (name === 'cmd') {
      const flag = args.findIndex((a) => /^\/[ck]$/i.test(a));
      if (flag >= 0) return { tokens: [name, ...args], script: { text: args.slice(flag + 1).join(' '), dialect: 'powershell' } };
    } else if (EVALUATORS.has(name)) {
      return { tokens: [name, ...args], hidden: args.join(' ') };
    } else if (name === 'find') {
      /** @type {string[][]} */
      const nested = [];
      for (let i = 0; i < args.length; i += 1) {
        if (!FIND_EXEC.has(args[i])) continue;
        let end = i + 1;
        while (end < args.length && args[end] !== ';' && args[end] !== '+') end += 1;
        if (end > i + 1) nested.push(args.slice(i + 1, end));
        i = end;
      }
      return { tokens: [name, ...args], nested };
    }
    return { tokens: [name, ...args] };
  }
  return { tokens: [] };
}

/**
 * Parse a command line into its commands, tracking `cd <dir>` between segments and `git -C <dir>`.
 * Programs are normalised (see `unwrap` and `programName`); nested shell scripts (`bash -c`,
 * `pwsh -Command`, `cmd /c`, PowerShell `-EncodedCommand`, `watch`), the commands of `find -exec` and the
 * text of command substitutions (`$( … )`, bash backticks, PowerShell `( … )`, and those in unquoted
 * here-documents and `@"` here-strings) are parsed in turn, a substitution's commands listed before the
 * command it belongs to. `hidden` collects text that will run but cannot be parsed here: the arguments of
 * `eval`, `Invoke-Expression` and `Start-Process`. `computed` collects command lines whose program is
 * worked out at run time (`$g push`, `"$G" pr merge`, PowerShell `& $g push`), which cannot be checked.
 * @param {string} command
 * @param {string} cwd
 * @param {{dialect?: Dialect, depth?: number}} [opts]
 * @returns {{commands: ShellCommand[], hidden: string[], computed: string[]}}
 * @throws {Error} When shells or substitutions are nested deeper than MAX_DEPTH.
 */
export function parseShell(command, cwd, opts = {}) {
  const depth = opts.depth ?? 0;
  if (depth > MAX_DEPTH) throw new Error(`shell commands nested more than ${MAX_DEPTH} deep`);
  const ps = opts.dialect === 'powershell';
  /** @type {string[]} */
  const hidden = [];
  /** @type {string[]} */
  const computed = [];
  let dir = cwd;
  /** @type {ShellCommand[]} */
  const out = [];
  /** @param {{commands: ShellCommand[], hidden: string[], computed: string[]}} inner */
  const take = (inner) => {
    out.push(...inner.commands);
    hidden.push(...inner.hidden);
    computed.push(...inner.computed);
  };
  /** @param {string[]} segment @param {number} level */
  const visit = (segment, level) => {
    if (level > MAX_DEPTH) throw new Error(`shell commands nested more than ${MAX_DEPTH} deep`);
    const u = unwrap(segment, ps);
    if (u.hidden !== undefined) hidden.push(u.hidden);
    if (u.computed !== undefined) computed.push(u.computed);
    const tokens = u.tokens;
    if (tokens.length > 0) {
      if (CD.has(tokens[0])) {
        const target = tokens.slice(1).find((x) => !x.startsWith('-'));
        if (target && target !== '-') dir = resolve(dir, nativePath(target));
      } else if (tokens[0] === 'git') {
        let at = 1;
        let where = dir;
        while (at < tokens.length && tokens[at].startsWith('-')) {
          const opt = tokens[at];
          const value = tokens[at + 1];
          if (opt === '-C' && value) where = resolve(where, nativePath(value));
          else if (opt === '--git-dir' && value) where = resolve(where, nativePath(value));
          else if (opt.startsWith('--git-dir=')) where = resolve(where, nativePath(opt.slice('--git-dir='.length)));
          at += GIT_VALUE_OPTIONS.has(opt) ? 2 : 1;
        }
        out.push({ program: 'git', sub: tokens[at], args: tokens.slice(at + 1), dir: where });
      } else {
        out.push({ program: tokens[0], args: tokens.slice(1), dir });
      }
    }
    for (const n of u.nested ?? []) visit(n, level + 1);
    if (u.script) take(parseShell(u.script.text, dir, { dialect: u.script.dialect, depth: depth + 1 }));
  };
  /** @type {{text: string, segment: number}[]} */
  const substitutions = [];
  const segments = tokenize(command, { dialect: opts.dialect, substitutions });
  let next = 0;
  /** Parse the substitutions that run before segment `upTo`, in the directory then in force. @param {number} upTo */
  const substitute = (upTo) => {
    for (; next < substitutions.length && substitutions[next].segment <= upTo; next += 1) {
      take(parseShell(substitutions[next].text, dir, { dialect: opts.dialect, depth: depth + 1 }));
    }
  };
  segments.forEach((segment, index) => {
    substitute(index);
    visit(segment, depth);
  });
  substitute(Infinity);
  return { commands: out, hidden, computed };
}

/**
 * The commands of a shell line (see `parseShell`), without the hidden text.
 * Shared by every hook that needs to know what the agent is about to run, so quoted text
 * (`echo "git push origin master"`) is never mistaken for a command.
 * @param {string} command
 * @param {string} cwd
 * @param {{dialect?: Dialect}} [opts]
 * @returns {ShellCommand[]}
 */
export function shellCommands(command, cwd, opts = {}) {
  return parseShell(command, cwd, opts).commands;
}
