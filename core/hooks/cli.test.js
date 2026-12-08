import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const stop = join(dirname(fileURLToPath(import.meta.url)), 'stop.js');
const cli = join(dirname(fileURLToPath(import.meta.url)), 'cli.js');

describe('BEP_REVIEWER early exit', () => {
  it('main() exits 0 silently without reading stdin or loading config', () => {
    const code = `import(${JSON.stringify(pathToFileURL(cli).href)}).then((m) => m.main('Stop', ['--bogus']))`;
    const r = spawnSync(process.execPath, ['-e', code], { env: { ...process.env, BEP_REVIEWER: '1' }, input: 'not json', encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('');
  });

  it('stop.js exits 0 silently inside a reviewer session', () => {
    const r = spawnSync(process.execPath, [stop], { env: { ...process.env, BEP_REVIEWER: '1' }, input: 'not json', encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout + r.stderr).toBe('');
  });
});
