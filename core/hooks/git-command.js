import { resolve } from 'node:path';
import { tokenize } from '../shell.js';

/** Git Bash style `/c/x` paths become `c:/x` on Windows so they resolve. @param {string} p */
export const nativePath = (p) => (process.platform === 'win32' ? p.replace(/^\/([a-zA-Z])(?=\/|$)/, '$1:') : p);

/**
 * One command segment of a shell line, after quoting and `&&` / `;` / `|` splitting.
 * @typedef {object} ShellCommand
 * @property {string} program First token (`git`, `gh`, `ls`, ...).
 * @property {string[]} args Every token after the program, or after the git subcommand for git.
 * @property {string} [sub] For `git`: the subcommand (`push`), after global options such as `-C dir` and `-c k=v`.
 * @property {string} dir Working directory in force: the start directory, moved by earlier `cd` segments and `git -C`.
 */

/**
 * Parse a shell line into its commands, tracking `cd <dir>` between segments and `git -C <dir>`.
 * Shared by every hook that needs to know what the agent is about to run, so quoted text
 * (`echo "git push origin master"`) is never mistaken for a command.
 * @param {string} command
 * @param {string} cwd
 * @returns {ShellCommand[]}
 */
export function shellCommands(command, cwd) {
  let dir = cwd;
  /** @type {ShellCommand[]} */
  const out = [];
  for (const tokens of tokenize(command)) {
    if (tokens[0] === 'cd' && tokens[1] && tokens[1] !== '-') {
      dir = resolve(dir, nativePath(tokens[1]));
    } else if (tokens[0] === 'git') {
      let at = 1;
      let where = dir;
      while (at < tokens.length && tokens[at].startsWith('-')) {
        if (tokens[at] === '-C' && tokens[at + 1]) {
          where = resolve(where, nativePath(tokens[at + 1]));
          at += 2;
        } else if (tokens[at] === '-c') {
          at += 2;
        } else {
          at += 1;
        }
      }
      out.push({ program: 'git', sub: tokens[at], args: tokens.slice(at + 1), dir: where });
    } else {
      out.push({ program: tokens[0], args: tokens.slice(1), dir });
    }
  }
  return out;
}
