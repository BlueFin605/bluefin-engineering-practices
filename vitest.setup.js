import { afterEach, expect } from 'vitest';

// Fails any test that reached the real gh/git runner (core-adapter defaultExec) instead of an injected stub.
afterEach(() => {
  const hit = globalThis.__bepRealExec;
  delete globalThis.__bepRealExec;
  expect(hit, 'test spawned a real command; inject exec').toBeUndefined();
});
