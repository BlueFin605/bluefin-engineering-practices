import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { shellCommands } from './git-command.js';

const CWD = resolve('/work/repo');

describe('shellCommands', () => {
  it('splits chains and keeps quoted text inside one token', () => {
    const cmds = shellCommands('echo "git push origin master" && git status; ls', CWD);
    expect(cmds.map((c) => c.program)).toEqual(['echo', 'git', 'ls']);
    expect(cmds[0].args).toEqual(['git push origin master']);
  });
  it('finds the git subcommand past -C and -c, with the directory in force', () => {
    const [c] = shellCommands('git -c a=b -C sub push origin x', CWD);
    expect(c).toMatchObject({ program: 'git', sub: 'push', args: ['origin', 'x'], dir: resolve(CWD, 'sub') });
  });
  it('tracks cd between segments', () => {
    const cmds = shellCommands('cd other && gh pr merge 3', CWD);
    expect(cmds).toEqual([{ program: 'gh', args: ['pr', 'merge', '3'], dir: resolve(CWD, 'other') }]);
  });
});
