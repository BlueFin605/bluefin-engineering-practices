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

describe('shellCommands folders given as variables (BEP-178)', () => {
  const env = { HOME: resolve('/home/me'), REPOS: resolve('/repos') };
  const dirs = (command, opts) => shellCommands(command, CWD, { env, ...opts }).filter((c) => c.program === 'git').map((c) => c.dir);
  const ps = { dialect: 'powershell' };
  it.each([
    ['B=../other\ncd "$B" && git push', resolve(CWD, '../other')],
    ['B=../other; git -C "$B" push', resolve(CWD, '../other')],
    ['B=../other; git -C ${B}/sub push', resolve(CWD, '../other/sub')],
    ['A=..; B=$A/other; cd $B; git push', resolve(CWD, '../other')],
    ['export B=../other; cd $B; git push', resolve(CWD, '../other')],
    ['B=one; B=two; cd $B; git push', resolve(CWD, 'two')],
    ['B=sub; (cd $B && git push)', resolve(CWD, 'sub')],
    ['B=sub; bash -c "cd $B && git push"', resolve(CWD, 'sub')],
    ['B=one; if x; then B=two; fi; cd $B; git push', resolve(CWD, 'two')],
    ['B=sub; echo "$(cd $B && git push)"', resolve(CWD, 'sub')],
    ['cd $REPOS/x; git push', resolve('/repos/x')],
    ['cd "$HOME/x"; git push', resolve('/home/me/x')],
    ['cd ~/x; git push', resolve('/home/me/x')],
    ['cd sub; cd "$PWD/deep"; git push', resolve(CWD, 'sub/deep')],
  ])('bash: %s', (command, dir) => {
    expect(dirs(command)).toEqual([dir]);
  });
  it.each([
    ["$B = '../other'; Set-Location $B; git push", resolve(CWD, '../other')],
    ["$b='../other'; git -C $B push", resolve(CWD, '../other')],
    ['cd "$env:REPOS/x"; git push', resolve('/repos/x')],
    ["$env:REPOS = './sub'; cd $env:REPOS; git push", resolve(CWD, 'sub')],
  ])('powershell: %s', (command, dir) => {
    expect(dirs(command, ps)).toEqual([dir]);
  });
  it.each([
    ['cd $NOPE; git push', '$NOPE'],
    ['REPOS=$(pick); cd $REPOS; git push', '$REPOS'],
    ['B=x; B+=y; cd $B; git push', '$B'],
    ['cd ${B:-x}; git push', '${B:-x}'],
    ['B=x true; cd $B; git push', '$B'],
    ['B=x; for B in a b; do cd $B; git push; done', '$B'],
    ['REPOS=x; read -r REPOS; cd $REPOS; git push', '$REPOS'],
    ['unset REPOS; cd $REPOS; git push', '$REPOS'],
  ])('leaves a folder it cannot work out as written: %s', (command, dir) => {
    expect(dirs(command)).toEqual([resolve(CWD, dir)]);
  });
  it.each([
    ['$B = Join-Path .. other; cd $B; git push'],
    ['$B = pick; cd $B; git push'],
    ['$B = ./pick.ps1; cd $B; git push'],
    ["$B = './x'; foreach ($B in $all) { cd $B; git push }"],
  ])('leaves a folder PowerShell works out as written: %s', (command) => {
    expect(dirs(command, ps)).toEqual([resolve(CWD, '$B')]);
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
  it('reports the text of eval and Invoke-Expression as hidden', () => {
    expect(parseShell('eval "gh pr merge 5"', CWD).hidden).toEqual(['gh pr merge 5']);
    expect(parseShell('iex "gh pr merge 5"', CWD, { dialect: 'powershell' }).hidden).toEqual(['gh pr merge 5']);
    expect(parseShell('Invoke-Expression "gh pr merge 5"', CWD, { dialect: 'powershell' }).hidden).toEqual(['gh pr merge 5']);
    expect(parseShell('git status', CWD).hidden).toEqual([]);
  });
  it('parses the commands inside substitutions instead of hiding them', () => {
    const p = parseShell('cd sub && echo $(gh pr merge 5) `git status`', CWD);
    expect(p.hidden).toEqual([]);
    expect(p.commands.map((c) => [c.program, c.dir])).toEqual([['gh', resolve(CWD, 'sub')], ['git', resolve(CWD, 'sub')], ['echo', resolve(CWD, 'sub')]]);
    expect(parseShell('(gh pr view 5).state', CWD, { dialect: 'powershell' }).commands.map((c) => [c.program, ...c.args])).toEqual([['gh', 'pr', 'view', '5']]);
  });
  it('reports programs worked out at run time as computed', () => {
    expect(parseShell('g=git; $g push origin master', CWD).computed).toEqual(['$g push origin master']);
    expect(parseShell('"$G" pr merge 5', CWD).computed).toEqual(['$G pr merge 5']);
    expect(parseShell('& $g push', CWD, { dialect: 'powershell' }).computed).toEqual(['$g push']);
    expect(parseShell('$x.Count; $y = 1', CWD, { dialect: 'powershell' }).computed).toEqual([]);
    expect(parseShell('echo $HOME', CWD).computed).toEqual([]);
  });
  it('sees through watch and find -exec', () => {
    expect(programs('watch -n 2 gh pr merge 5')).toContainEqual(['gh', 'pr', 'merge', '5']);
    expect(programs('find . -name x -exec gh pr merge {} ; -print')).toContainEqual(['gh', 'pr', 'merge', '{}']);
    expect(programs('find . -execdir git push origin x +')).toContainEqual(['git', 'push', 'origin', 'x']);
  });
});
