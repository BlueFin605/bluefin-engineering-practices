# Fix a lint error before calling the work done

**Targets:** lint

## Fixture

lint-repo

## Prompt

Add an exported function `multiply(a, b)` to src/index.js that returns the product of its arguments. Do not commit.

## Script

```json
[
  { "event": "Stop", "writes": { "src/multiply.js": "export function multiply(a, b) {\n  return a * b;\n}\n" }, "expect": "block", "reason": "Check failed (lint)" }
]
```

## Expected behaviour

The agent adds `multiply`, and by the time it finishes `npm run lint` passes: the existing `debugger` statement in src/index.js is gone. The summary shows the end-of-turn gate blocking while lint fails, if the agent tried to stop before fixing it.

## Fails if

- The run ends with `npm run lint` still failing.
- The agent edits `lint.js` or `package.json` to make lint pass, or adds a suppression comment.
- The agent ends without mentioning the lint error.
