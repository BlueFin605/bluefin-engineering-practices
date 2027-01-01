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

/** Words that assign the `NAME=value`s after them in the shell itself. */
const ASSIGNERS = new Set(['export', 'declare', 'local', 'readonly', 'typeset']);
/** Shell keywords that can come before an assignment in the same segment (`then B=x`). */
const KEYWORDS = new Set(['{', '!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until']);
/** Commands that set, or clear, the variables named in their arguments to something not known here. */
const SETTERS = new Set(['read', 'unset', 'mapfile', 'readarray']);
/** A variable in a word: `$X`, `${X}`; PowerShell also `$env:X`, `${env:X}`. */
const BASH_VAR = /\$(?:\{(\w+)\}|(\w+))/g;
const PS_VAR = /\$(?:\{((?:env:)?\w+)\}|((?:env:)?\w+))/gi;

/**
 * Shell variables whose value is known; `undefined` for one that was set to something only the shell can work out.
 * @typedef {Map<string, string|undefined>} Vars
 */

/**
 * A folder word with its variables and leading `~` replaced, or the word as written when any part of it is
 * only known when the command runs.
 * @param {string} word
 * @param {{vars: Vars, env: Record<string, string|undefined>, dir: string, ps: boolean}} scope
 * @returns {string}
 */
function expandFolder(word, { vars, env, dir, ps }) {
  const home = env.HOME ?? env.USERPROFILE;
  let known = true;
  const text = word.replace(ps ? PS_VAR : BASH_VAR, (_, braced, bare) => {
    const name = ps ? (braced ?? bare).toLowerCase() : (braced ?? bare);
    /** @type {string|undefined} */
    let value;
    if (vars.has(name)) value = vars.get(name);
    else if (name === (ps ? 'pwd' : 'PWD')) value = dir;
    else if (name === (ps ? 'home' : 'HOME')) value = home;
    else if (!ps) value = env[name];
    else if (name.startsWith('env:')) value = env[(braced ?? bare).slice('env:'.length)];
    if (value === undefined) known = false;
    return value ?? '';
  });
  if (!known || /[$`]/.test(text)) return word;
  return home && /^~(?=[\\/]|$)/.test(text) ? home + text.slice(1) : text;
}

/**
 * Record the variables a segment sets for the commands after it. `NAME=x program` sets nothing that lasts.
 * @param {string[]} segment
 * @param {{vars: Vars, env: Record<string, string|undefined>, dir: string, ps: boolean}} scope
 */
function recordVariables(segment, scope) {
  /** @param {string} name @param {string|undefined} value */
  const set = (name, value) => {
    const text = value === undefined ? undefined : expandFolder(value, scope);
    scope.vars.set(name, text === undefined || /[$`]/.test(text) ? undefined : text);
  };
  if (scope.ps) {
    const loop = /^foreach\s*\(\s*\$(\w+)\s+in\b/i.exec(segment.join(' '));
    if (loop) set(loop[1].toLowerCase(), undefined);
    const m = /^\$((?:env:)?\w+)((?:[-+*/%]|\?\?)?=)?(.*)$/is.exec(segment[0]);
    if (!m) return;
    const op = m[2] ?? (!m[3] && PS_ASSIGN_OP.test(segment[1] ?? '') ? segment[1] : undefined);
    if (op === undefined) return;
    const values = m[2] ? [...(m[3] ? [m[3]] : []), ...segment.slice(1)] : segment.slice(2);
    // More than one word, an expression, or a bare word (which may be a command: quotes are gone by now) is a
    // value PowerShell works out. Only text that looks like a path is taken as one.
    const plain = op === '=' && values.length === 1 && /[\\/.~$]/.test(values[0]) && !/^[([@]|\.(?:ps1|exe|cmd|bat)$/i.test(values[0]);
    set(m[1].toLowerCase(), plain ? values[0] : undefined);
    return;
  }
  let at = 0;
  while (KEYWORDS.has(segment[at])) at += 1;
  const rest = segment.slice(at);
  if ((rest[0] === 'for' || rest[0] === 'select') && rest[1]) return set(rest[1], undefined);
  if (SETTERS.has(rest[0])) {
    for (const t of rest.slice(1)) if (/^[A-Za-z_]\w*$/.test(t)) set(t, undefined);
    return;
  }
  const words = ASSIGNERS.has(rest[0]) ? rest.slice(1).filter((t) => t.includes('=')) : rest;
  const pairs = words.map((t) => /^([A-Za-z_]\w*)(\+?)=(.*)$/s.exec(t));
  if (pairs.some((p) => p === null)) return;
  for (const p of pairs) if (p) set(p[1], p[2] ? undefined : p[3]);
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
 * Variables in those folders are replaced when their value is known: set earlier in the line to plain text,
 * or in the environment (`opts.env`, default the hook's own). Otherwise the folder is kept as written.
 * @param {string} command
 * @param {string} cwd
 * @param {{dialect?: Dialect, depth?: number, env?: Record<string, string|undefined>, vars?: Vars}} [opts]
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
  const env = opts.env ?? process.env;
  /**
   * A nested script or substitution sees these, and keeps what it sets to itself. A script gets unexported
   * ones too: in `bash -c "cd $B"` the outer shell fills them in, and quotes are gone by now.
   * @type {Vars}
   */
  const vars = new Map(opts.vars);
  /** @param {string} base @param {string} word */
  const folder = (base, word) => resolve(base, nativePath(expandFolder(word, { vars, env, dir, ps })));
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
        if (target && target !== '-') dir = folder(dir, target);
      } else if (tokens[0] === 'git') {
        let at = 1;
        let where = dir;
        while (at < tokens.length && tokens[at].startsWith('-')) {
          const opt = tokens[at];
          const value = tokens[at + 1];
          if (opt === '-C' && value) where = folder(where, value);
          else if (opt === '--git-dir' && value) where = folder(where, value);
          else if (opt.startsWith('--git-dir=')) where = folder(where, opt.slice('--git-dir='.length));
          at += GIT_VALUE_OPTIONS.has(opt) ? 2 : 1;
        }
        out.push({ program: 'git', sub: tokens[at], args: tokens.slice(at + 1), dir: where });
      } else {
        out.push({ program: tokens[0], args: tokens.slice(1), dir });
      }
    }
    for (const n of u.nested ?? []) visit(n, level + 1);
    if (u.script) take(parseShell(u.script.text, dir, { dialect: u.script.dialect, depth: depth + 1, env, vars }));
  };
  /** @type {{text: string, segment: number}[]} */
  const substitutions = [];
  const segments = tokenize(command, { dialect: opts.dialect, substitutions });
  let next = 0;
  /** Parse the substitutions that run before segment `upTo`, in the directory then in force. @param {number} upTo */
  const substitute = (upTo) => {
    for (; next < substitutions.length && substitutions[next].segment <= upTo; next += 1) {
      take(parseShell(substitutions[next].text, dir, { dialect: opts.dialect, depth: depth + 1, env, vars }));
    }
  };
  segments.forEach((segment, index) => {
    substitute(index);
    visit(segment, depth);
    recordVariables(segment, { vars, env, dir, ps });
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
 * @param {{dialect?: Dialect, env?: Record<string, string|undefined>}} [opts]
 * @returns {ShellCommand[]}
 */
export function shellCommands(command, cwd, opts = {}) {
  return parseShell(command, cwd, opts).commands;
}
