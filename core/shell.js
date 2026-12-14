/**
 * Split a command line into segments of tokens, as the shell would before running it.
 *
 * `bash` (default): splits on `&&`, `||`, `;`, `|`, `|&`, `&`, `(`, `)` and unquoted newlines; a
 * backslash escapes the next character (backslash-newline is a line continuation); single quotes are
 * literal, double quotes keep `\"` `\\` `\$` escapes; `#` at the start of a word starts a comment;
 * here-document bodies (`<<EOF` … `EOF`) are skipped.
 *
 * `powershell`: splits on `;`, `|`, `&&`, `||`, `{`, `}` and unquoted newlines; a leading `&` (call
 * operator) is dropped; backtick is the escape character (backtick-newline is a continuation);
 * backslashes are literal; `''` and `""` escape a quote inside quotes.
 *
 * In both, redirections (`>x`, `2>&1`, `&>x`, `*>x`) are dropped with their target, and the text of
 * a command substitution (`$( … )`, bash backticks, PowerShell `( … )`) is kept in its token and also
 * pushed to `opts.hidden`, because it runs but is not split into segments here.
 * @param {string} command
 * @param {{dialect?: 'bash'|'powershell', hidden?: string[]}} [opts]
 * @returns {string[][]}
 */
export function tokenize(command, opts = {}) {
  const ps = opts.dialect === 'powershell';
  const esc = ps ? '`' : '\\';
  const n = command.length;
  /** @type {string[][]} */
  const segments = [];
  /** @type {string[]} */
  let tokens = [];
  let cur = '';
  let inToken = false;
  let skipNext = false; // the next word is a redirection target
  /** @type {{word: string, dash: boolean}[]} */
  const heredocs = []; // here-documents whose bodies start at the next newline
  /** @type {string|null} */
  let quote = null;
  const endToken = () => {
    if (inToken) {
      if (skipNext) skipNext = false;
      else tokens.push(cur);
    }
    cur = '';
    inToken = false;
  };
  const endSegment = () => {
    endToken();
    skipNext = false;
    if (tokens.length) segments.push(tokens);
    tokens = [];
  };
  /** Index of the `)` closing the group whose `(` is at `open` (or the last index when unclosed). @param {number} open */
  const closing = (open) => {
    let depth = 0;
    /** @type {string|null} */
    let q = null;
    for (let j = open; j < n; j += 1) {
      const c = command[j];
      if (q) {
        if (c === q) q = null;
        else if (c === esc && q === '"') j += 1;
      } else if (c === esc) j += 1;
      else if (c === '"' || c === "'") q = c;
      else if (c === '(') depth += 1;
      else if (c === ')' && --depth === 0) return j;
    }
    return n - 1;
  };
  /** Keep a substitution starting at `start` whose `(` is at `open`; returns the index to resume after. @param {number} start @param {number} open */
  const substitution = (start, open) => {
    const end = closing(open);
    opts.hidden?.push(command.slice(open + 1, command[end] === ')' ? end : end + 1).trim());
    cur += command.slice(start, end + 1);
    inToken = true;
    return end;
  };
  /** Keep a bash backtick substitution starting at `i`; returns the index of its closing backtick. @param {number} i */
  const backtick = (i) => {
    let j = i + 1;
    while (j < n && command[j] !== '`') j += command[j] === '\\' ? 2 : 1;
    opts.hidden?.push(command.slice(i + 1, Math.min(j, n)).trim());
    cur += command.slice(i, j + 1);
    inToken = true;
    return j;
  };
  for (let i = 0; i < n; i += 1) {
    const c = command[i];
    if (quote === "'") {
      if (c !== "'") cur += c;
      else if (ps && command[i + 1] === "'") {
        cur += "'";
        i += 1;
      } else quote = null;
      continue;
    }
    if (quote === '"') {
      if (c === '"') {
        if (ps && command[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else quote = null;
      } else if (c === esc && i + 1 < n) {
        const d = command[i + 1];
        if (ps || '$`"\\\n'.includes(d)) {
          if (d !== '\n') cur += d;
          i += 1;
        } else cur += c;
      } else if (c === '$' && command[i + 1] === '(') i = substitution(i, i + 1);
      else if (!ps && c === '`') i = backtick(i);
      else cur += c;
      continue;
    }
    if (c === esc) {
      const d = command[i + 1];
      if (d === '\r' && command[i + 2] === '\n') i += 2;
      else if (d === '\n') i += 1;
      else if (d !== undefined) {
        cur += d;
        inToken = true;
        i += 1;
      }
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      inToken = true;
    } else if (!ps && c === '$' && command[i + 1] === "'") {
      quote = "'"; // ANSI-C quoting, read as a single-quoted string
      inToken = true;
      i += 1;
    } else if (c === '$' && command[i + 1] === '(') {
      i = substitution(i, i + 1);
    } else if (ps && c === '(') {
      i = substitution(i, i);
    } else if (!ps && c === '`') {
      i = backtick(i);
    } else if (c === '#' && !inToken) {
      while (i + 1 < n && command[i + 1] !== '\n' && command[i + 1] !== '\r') i += 1;
    } else if (c === '\n' || c === '\r') {
      endSegment();
      if (c === '\r' && command[i + 1] === '\n') i += 1;
      // A here-document body is data, not commands: skip it through its delimiter line.
      for (const doc of heredocs.splice(0)) {
        let pos = i + 1;
        for (;;) {
          const eol = command.indexOf('\n', pos);
          const line = command.slice(pos, eol < 0 ? n : eol).replace(/\r$/, '');
          i = eol < 0 ? n : eol;
          if ((doc.dash ? line.replace(/^\t+/, '') : line) === doc.word || eol < 0) break;
          pos = eol + 1;
        }
      }
    } else if (c === '>' || (!ps && c === '<') || (!ps && c === '&' && command[i + 1] === '>')) {
      // A redirection: drop a leading fd number (`2>`, PowerShell `*>`), the operator and its target.
      if (inToken && (/^\d+$/.test(cur) || (ps && cur === '*'))) {
        cur = '';
        inToken = false;
      } else endToken();
      if (c === '&') i += 1;
      const opStart = i;
      while (i + 1 < n && '<>&|'.includes(command[i + 1])) i += 1;
      const op = command.slice(opStart, i + 1);
      const doc = !ps && op === '<<' ? /^(-?)[ \t]*(['"]?)([^\s'"<>&|;()]+)\2/.exec(command.slice(i + 1)) : null;
      if (doc) {
        heredocs.push({ word: doc[3], dash: doc[1] === '-' });
        i += doc[0].length;
      } else skipNext = true;
    } else if (c === ';' || c === '|' || c === '&' || (!ps && (c === '(' || c === ')')) || (ps && (c === '{' || c === '}' || c === ')'))) {
      if (ps && c === '&' && command[i + 1] !== '&') {
        endToken();
        if (tokens.length > 0) endSegment(); // a trailing `&` is a background job; a leading one is the call operator
        continue;
      }
      endSegment();
      if ((c === '&' || c === '|') && command[i + 1] === c) i += 1;
      else if (!ps && c === '|' && command[i + 1] === '&') i += 1;
    } else if (/\s/.test(c)) {
      endToken();
    } else {
      cur += c;
      inToken = true;
    }
  }
  endSegment();
  return segments;
}
