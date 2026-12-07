/**
 * Split a shell command into segments of tokens. Splits on `&&`, `||`, `;`, `|`
 * outside quotes; understands single and double quotes. Backslashes are literal.
 * @param {string} command
 * @returns {string[][]}
 */
export function tokenize(command) {
  /** @type {string[][]} */
  const segments = [];
  /** @type {string[]} */
  let tokens = [];
  let cur = '';
  let inToken = false;
  /** @type {string|null} */
  let quote = null;
  const endToken = () => {
    if (inToken) tokens.push(cur);
    cur = '';
    inToken = false;
  };
  const endSegment = () => {
    endToken();
    if (tokens.length) segments.push(tokens);
    tokens = [];
  };
  for (let i = 0; i < command.length; i += 1) {
    const c = command[i];
    if (quote) {
      if (c === quote) quote = null;
      else cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      inToken = true;
    } else if (c === '&' || c === '|' || c === ';') {
      endSegment();
      if ((c === '&' || c === '|') && command[i + 1] === c) i += 1;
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
