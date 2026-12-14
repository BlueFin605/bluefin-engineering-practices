import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseShell, shellCommands } from './git-command.js';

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

describe('shellCommands program normalisation', () => {
  const programs = (command, opts) => shellCommands(command, CWD, opts).map((c) => [c.program, ...(c.sub === undefined ? [] : [c.sub]), ...c.args]);
  it.each([
    ['FOO=1 gh pr merge 5'],
    ['command gh pr merge 5'],
    ['env FOO=1 BAR=2 gh pr merge 5'],
    ['env -i gh pr merge 5'],
    ['sudo gh pr merge 5'],
    ['sudo -u bob gh pr merge 5'],
    ['time gh pr merge 5'],
    ['exec gh pr merge 5'],
    ['nohup gh pr merge 5'],
    ['/usr/bin/gh pr merge 5'],
    ['gh.exe pr merge 5'],
    ['C:/tools/GH.EXE pr merge 5'],
    ['( gh pr merge 5 )'],
    ['{ gh pr merge 5; }'],
    ['if gh pr merge 5; then echo ok; fi'],
    ['bash -c "gh pr merge 5"'],
    ['sh -lc "echo x && gh pr merge 5"'],
    ['/bin/zsh -c \'gh pr merge 5\''],
    ['pwsh -c "gh pr merge 5"'],
    ['powershell.exe -Command gh pr merge 5'],
  ])('finds gh pr merge in %s', (command) => {
    expect(programs(command)).toContainEqual(['gh', 'pr', 'merge', '5']);
  });
  it('reads PowerShell lines in the PowerShell dialect', () => {
    expect(programs('& gh.exe pr merge 5', { dialect: 'powershell' })).toEqual([['gh', 'pr', 'merge', '5']]);
    expect(programs('pwsh -NoProfile -Command "gh pr merge 5"', { dialect: 'powershell' })).toContainEqual(['gh', 'pr', 'merge', '5']);
  });
  it('decodes a PowerShell -EncodedCommand', () => {
    const enc = Buffer.from('gh pr merge 5', 'utf16le').toString('base64');
    expect(programs(`powershell -EncodedCommand ${enc}`)).toContainEqual(['gh', 'pr', 'merge', '5']);
  });
  it('skips git global options that take a value', () => {
    for (const opt of ['--git-dir x', '--work-tree x', '--namespace x', '--exec-path x', '--super-prefix x', '--git-dir=x']) {
      const [c] = shellCommands(`git ${opt} push origin master`, CWD);
      expect(c.sub).toBe('push');
      expect(c.args).toEqual(['origin', 'master']);
    }
  });
  it('reports hidden command text from substitutions, eval and variables', () => {
    expect(parseShell('echo $(gh pr merge 5)', CWD).hidden).toEqual(['gh pr merge 5']);
    expect(parseShell('eval "gh pr merge 5"', CWD).hidden).toEqual(['gh pr merge 5']);
    expect(parseShell('iex "gh pr merge 5"', CWD, { dialect: 'powershell' }).hidden).toEqual(['gh pr merge 5']);
    expect(parseShell('Invoke-Expression "gh pr merge 5"', CWD, { dialect: 'powershell' }).hidden).toEqual(['gh pr merge 5']);
    expect(parseShell('git status', CWD).hidden).toEqual([]);
  });
});
