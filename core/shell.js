/**
 * Split a command line into segments of tokens, as the shell would before running it.
 *
 * `bash` (default): splits on `&&`, `||`, `;`, `|`, `|&`, `&`, `(`, `)` and unquoted newlines; a
 * backslash escapes the next character (backslash-newline is a line continuation); single quotes are
 * literal, double quotes keep `\"` `\\` `\$` escapes; `#` at the start of a word starts a comment;
 * here-document bodies (`<<EOF` … `EOF`) are skipped, though the substitutions in an unquoted one are
 * recorded.
 *
 * `powershell`: splits on `;`, `|`, `&&`, `||`, `{`, `}` and unquoted newlines; a leading `&` (call
 * operator) is kept as its own `&` token; backtick is the escape character (backtick-newline is a
 * continuation); backslashes are literal; `''` and `""` escape a quote inside quotes; a here-string
 * (`@'` or `@"` at the end of a line, through `'@` or `"@` at the start of a line) is one literal token.
 *
 * In both, redirections (`>x`, `2>&1`, `&>x`, `*>x`) are dropped with their target, and the text of
 * a command substitution (`$( … )`, bash backticks, PowerShell `( … )`) is kept in its token and also
 * pushed to `opts.hidden` (and, with the index of the segment it belongs to, to `opts.substitutions`),
 * because it runs but is not split into segments here. The end of a substitution is found past
 * quotes, nested substitutions, comments, here-document bodies and here-strings.
 * @param {string} command
 * @param {{dialect?: 'bash'|'powershell', hidden?: string[], substitutions?: {text: string, segment: number}[]}} [opts]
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
  /** @type {HereDoc[]} */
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
  /** @param {string} text */
  const record = (text) => {
    opts.hidden?.push(text);
    opts.substitutions?.push({ text, segment: segments.length });
  };
  /** Index of the closing backtick of a bash backtick substitution opened at `i` (or `n`). @param {number} i */
  const backtickEnd = (i) => {
    let j = i + 1;
    while (j < n && command[j] !== '`') j += command[j] === '\\' ? 2 : 1;
    return Math.min(j, n);
  };
  /**
   * A PowerShell here-string opened at `i` (`@'` or `@"` followed only by blanks to the end of the line):
   * its body and the index of its closing `@`, or undefined when `i` opens none.
   * @param {number} i
   */
  const hereString = (i) => {
    const q = command[i + 1];
    const m = /^[ \t]*\r?\n/.exec(command.slice(i + 2));
    if (!m || (q !== "'" && q !== '"')) return undefined;
    const start = i + 2 + m[0].length;
    const close = command.indexOf(`\n${q}@`, start - 1);
    if (close < 0) return { start, body: command.slice(start), end: n - 1, q };
    return { start, body: close < start ? '' : command.slice(start, close).replace(/\r$/, ''), end: close + 2, q };
  };
  /**
   * The here-document named after a `<<` operator whose second `<` is at `i`, and the index of its last character.
   * @param {number} i
   * @returns {{doc: HereDoc, end: number}|undefined}
   */
  const hereDoc = (i) => {
    const m = /^(-?)[ \t]*((?:[^\s<>&|;()]|\\.)+)/.exec(command.slice(i + 1));
    if (!m) return undefined;
    const raw = m[2];
    const word = raw.replace(/\\(.)/g, '$1').replace(/['"]/g, '');
    return word ? { doc: { word, dash: m[1] === '-', expand: !/['"\\]/.test(raw) }, end: i + m[0].length } : undefined;
  };
  /**
   * Skip the bodies of `docs`, which start after the newline at `i`; returns the index of the last
   * newline consumed (or `n`). `onBody` gets each body's span, for an unquoted one to be scanned.
   * @param {number} i @param {HereDoc[]} docs @param {(start: number, end: number) => void} [onBody]
   */
  const skipBodies = (i, docs, onBody) => {
    for (const doc of docs) {
      const start = i + 1;
      let pos = start;
      for (;;) {
        const eol = command.indexOf('\n', pos);
        const line = command.slice(pos, eol < 0 ? n : eol).replace(/\r$/, '');
        i = eol < 0 ? n : eol;
        if ((doc.dash ? line.replace(/^\t+/, '') : line) === doc.word) {
          if (doc.expand) onBody?.(start, pos);
          break;
        }
        if (eol < 0) {
          if (doc.expand) onBody?.(start, n);
          break;
        }
        pos = eol + 1;
      }
    }
    return i;
  };
  /** Index of the `"` closing the double-quoted string opened at `i` (or `n`). @param {number} i */
  const dquoteEnd = (i) => {
    for (let j = i + 1; j < n; j += 1) {
      const c = command[j];
      if (c === esc) j += 1;
      else if (c === '"') {
        if (ps && command[j + 1] === '"') j += 1;
        else return j;
      } else if (c === '$' && command[j + 1] === '(') j = closing(j + 1);
      else if (!ps && c === '`') j = backtickEnd(j);
    }
    return n;
  };
  /** Index of the `)` closing the group whose `(` is at `open` (or the last index when unclosed). @param {number} open */
  const closing = (open) => {
    let depth = 0;
    /** @type {HereDoc[]} */
    const docs = [];
    for (let j = open; j < n; j += 1) {
      const c = command[j];
      if (c === esc) j += 1;
      else if (c === "'") {
        const k = command.indexOf("'", j + 1);
        j = k < 0 ? n : k; // PowerShell's '' escape is two adjacent quoted strings here, which ends the same
      } else if (c === '"') j = dquoteEnd(j);
      else if (!ps && c === '`') j = backtickEnd(j);
      else if (ps && c === '@' && hereString(j)) j = /** @type {{end: number}} */ (hereString(j)).end;
      else if (c === '#' && /[\s;&|(]/.test(command[j - 1] ?? ' ')) {
        while (j + 1 < n && command[j + 1] !== '\n') j += 1;
      } else if (!ps && c === '<' && command[j + 1] === '<' && command[j + 2] !== '<') {
        const h = hereDoc(j + 1);
        if (h) {
          docs.push(h.doc);
          j = h.end;
        } else j += 1;
      } else if (c === '\n' && docs.length > 0) j = skipBodies(j, docs.splice(0));
      else if (c === '(') depth += 1;
      else if (c === ')' && --depth === 0) return j;
    }
    return n - 1;
  };
  /** Record the substitution whose `(` is at `open`; returns the index of its `)`. @param {number} open */
  const recordSubstitution = (open) => {
    const end = closing(open);
    record(command.slice(open + 1, command[end] === ')' ? end : end + 1).trim());
    return end;
  };
  /** Keep a substitution starting at `start` whose `(` is at `open`; returns the index to resume after. @param {number} start @param {number} open */
  const substitution = (start, open) => {
    const end = recordSubstitution(open);
    cur += command.slice(start, end + 1);
    inToken = true;
    return end;
  };
  /** Keep a bash backtick substitution starting at `i`; returns the index of its closing backtick. @param {number} i */
  const backtick = (i) => {
    const j = backtickEnd(i);
    record(command.slice(i + 1, j).trim());
    cur += command.slice(i, j + 1);
    inToken = true;
    return j;
  };
  /** Record the substitutions in an expanding body (unquoted here-document, `@"` here-string) from `start` to `end`. @param {number} start @param {number} end */
  const scanBody = (start, end) => {
    for (let j = start; j < end; j += 1) {
      if (command[j] === esc) j += 1;
      else if (command[j] === '$' && command[j + 1] === '(') j = recordSubstitution(j + 1);
      else if (!ps && command[j] === '`') {
        const k = backtickEnd(j);
        record(command.slice(j + 1, k).trim());
        j = k;
      }
    }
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
    const here = ps && c === '@' ? hereString(i) : undefined;
    if (here) {
      if (here.q === '"') scanBody(here.start, here.start + here.body.length);
      cur += here.body;
      inToken = true;
      i = here.end;
    } else if (c === '"' || c === "'") {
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
      i = skipBodies(i, heredocs.splice(0), scanBody);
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
      const doc = !ps && op === '<<' ? hereDoc(i) : undefined;
      if (doc) {
        heredocs.push(doc.doc);
        i = doc.end;
      } else skipNext = true;
    } else if (c === ';' || c === '|' || c === '&' || (!ps && (c === '(' || c === ')')) || (ps && (c === '{' || c === '}' || c === ')'))) {
      if (ps && c === '&' && command[i + 1] !== '&') {
        endToken();
        if (tokens.length > 0) endSegment(); // a trailing `&` is a background job
        else tokens.push('&'); // a leading one is the call operator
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

/**
 * A pending bash here-document: its delimiter word, whether `<<-` strips leading tabs, and whether its
 * body is expanded (an unquoted delimiter), so substitutions in it run.
 * @typedef {{word: string, dash: boolean, expand: boolean}} HereDoc
 */
