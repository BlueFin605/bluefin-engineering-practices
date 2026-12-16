import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const resolveClaudeBin = vi.hoisted(() => vi.fn(() => { throw new Error('scripted mode must not resolve the claude binary'); }));
vi.mock('../../core/reviewer.js', async (orig) => ({ ...(await orig()), resolveClaudeBin }));

const { main } = await import('./run.js');

describe("this framework's own eval cases, scripted", () => {
  it('every step gets the decision its case expects', () => {
    const lines = [];
    const orig = console.log;
    console.log = (m) => lines.push(String(m));
    let code;
    try {
      code = main(['all', '--scripted'], { ...process.env, EVAL_WORKDIR: mkdtempSync(join(tmpdir(), 'bep-own-cases-')) });
    } finally { console.log = orig; }
    expect(lines.filter((l) => l.includes('FAIL'))).toEqual([]);
    expect(lines.some((l) => l.includes(': pass'))).toBe(true);
    expect(code).toBe(0);
    expect(resolveClaudeBin).not.toHaveBeenCalled();
  }, 120000);
});
