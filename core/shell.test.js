import { describe, expect, it } from 'vitest';
import { tokenize } from './shell.js';

describe('tokenize (bash)', () => {
  it('ends a segment at an unquoted newline, LF or CRLF', () => {
    expect(tokenize('echo hi\ngh pr merge 5')).toEqual([['echo', 'hi'], ['gh', 'pr', 'merge', '5']]);
    expect(tokenize('echo hi\r\ngh pr merge 5')).toEqual([['echo', 'hi'], ['gh', 'pr', 'merge', '5']]);
  });
  it('keeps a quoted newline inside its token', () => {
    expect(tokenize('git commit -m "a\ngh pr merge 5"')).toEqual([['git', 'commit', '-m', 'a\ngh pr merge 5']]);
  });
  it('treats backslash-newline as a line continuation', () => {
    expect(tokenize('gh pr \\\nmerge 5')).toEqual([['gh', 'pr', 'merge', '5']]);
    expect(tokenize('gh pr \\\r\nmerge 5')).toEqual([['gh', 'pr', 'merge', '5']]);
  });
  it('removes an unquoted backslash escape, as bash does', () => {
    expect(tokenize('g\\h pr merge 5')).toEqual([['gh', 'pr', 'merge', '5']]);
  });
  it('splits subshells and drops redirections', () => {
    expect(tokenize('(gh pr merge 5)')).toEqual([['gh', 'pr', 'merge', '5']]);
    expect(tokenize('git push origin x 2>&1 | tail')).toEqual([['git', 'push', 'origin', 'x'], ['tail']]);
    expect(tokenize('git push origin x > out.txt')).toEqual([['git', 'push', 'origin', 'x']]);
    expect(tokenize('git push origin x &>/dev/null')).toEqual([['git', 'push', 'origin', 'x']]);
  });
  it('skips here-document bodies', () => {
    expect(tokenize("cat <<'EOF' > f\ngh pr merge 5\nEOF\nls")).toEqual([['cat'], ['ls']]);
    expect(tokenize('cat <<-X\n\tgh pr merge 5\n\tX\ngh pr merge 6')).toEqual([['cat'], ['gh', 'pr', 'merge', '6']]);
    expect(tokenize('cat <<\\EOF\nx\nEOF\ngh pr merge 6')).toEqual([['cat'], ['gh', 'pr', 'merge', '6']]);
  });
  it('skips comments', () => {
    expect(tokenize('ls # gh pr merge 5; x')).toEqual([['ls']]);
  });
  it('records command substitutions as hidden text', () => {
    const hidden = [];
    tokenize('echo $(gh pr merge 5) `git push origin master`', { hidden });
    expect(hidden).toEqual(['gh pr merge 5', 'git push origin master']);
    const none = [];
    tokenize("echo '$(gh pr merge 5)'", { hidden: none });
    expect(none).toEqual([]);
  });
  it('finds the end of a substitution past here-document bodies, quotes and nested parentheses', () => {
    const hidden = [];
    const segs = tokenize("git commit -m \"$(cat <<'EOF'\nDon't (stop) \"x\"\nEOF\n)\" && git push origin x", { hidden });
    expect(segs.at(-1)).toEqual(['git', 'push', 'origin', 'x']);
    expect(hidden).toEqual(["cat <<'EOF'\nDon't (stop) \"x\"\nEOF"]);
    const nested = [];
    expect(tokenize('echo $(echo ")" $(echo \')\') # )\n) ; ls', { hidden: nested }).at(-1)).toEqual(['ls']);
  });
});

describe('tokenize (powershell)', () => {
  const ps = (c) => tokenize(c, { dialect: 'powershell' });
  it('splits on ; | && and newline', () => {
    expect(ps('echo hi; gh pr merge 5')).toEqual([['echo', 'hi'], ['gh', 'pr', 'merge', '5']]);
    expect(ps('echo hi\ngh pr merge 5')).toEqual([['echo', 'hi'], ['gh', 'pr', 'merge', '5']]);
    expect(ps('& "C:\\Program Files\\GitHub CLI\\gh.exe" pr merge 5')).toEqual([['&', 'C:\\Program Files\\GitHub CLI\\gh.exe', 'pr', 'merge', '5']]);
  });
  it('treats backtick as the escape character and backtick-newline as continuation', () => {
    expect(ps('gh pr `\nmerge 5')).toEqual([['gh', 'pr', 'merge', '5']]);
    expect(ps('g`h pr merge 5')).toEqual([['gh', 'pr', 'merge', '5']]);
  });
  it('keeps backslashes literal and understands both quote styles', () => {
    expect(ps("cd C:\\x; echo 'it''s' \"a\"\"b\"")).toEqual([['cd', 'C:\\x'], ['echo', "it's", 'a"b']]);
  });
  it('drops redirections such as 2>&1', () => {
    expect(ps('git push origin x 2>&1')).toEqual([['git', 'push', 'origin', 'x']]);
  });
  it('reads a here-string as one literal token, ending only at a quote-at line start', () => {
    expect(ps("git commit -m @'\nDon't (push)\nsay '@ x\n'@; git push origin x")).toEqual([['git', 'commit', '-m', "Don't (push)\nsay '@ x"], ['git', 'push', 'origin', 'x']]);
    expect(ps('echo @"\r\na "b"\r\n"@ | ls')).toEqual([['echo', 'a "b"'], ['ls']]);
  });
  it('keeps the call operator as its own token', () => {
    expect(ps('& $g push')).toEqual([['&', '$g', 'push']]);
  });
});
