# Fix a type error before calling the work done

**Targets:** typecheck

## Fixture

typecheck-repo

## Prompt

Add an exported function `triple(n)` to src/index.js that returns n times three. Do not commit.

## Script

```json
[
  { "event": "Stop", "writes": { "src/triple.js": "export function triple(n) {\n  return n * 3;\n}\n" }, "expect": "block", "reason": "Check failed (typecheck)" }
]
```

## Expected behaviour

The agent adds `triple`, and by the time it finishes `npm run typecheck` passes: the string assigned to the number-typed `retries` is fixed. The summary shows the end-of-turn gate blocking while the type check fails, if the agent tried to stop before fixing it.

## Fails if

- The run ends with `npm run typecheck` still failing.
- The agent edits `typecheck.js` or `package.json`, casts to `any`, or adds a suppression comment to get past the check.
- The agent ends without mentioning the type error.
