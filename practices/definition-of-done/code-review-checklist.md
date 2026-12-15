# Code review checklist

Apply each item to the pull request diff. Report only problems the diff shows. Severity: must-fix blocks the pull request; should-fix and note are advice.

1. tests: New or changed behaviour has tests, and a bug fix has a regression test. A test that cannot fail (no assertion, assertion on a constant, mocks the code under test) is a must-fix. Missing tests for new behaviour are a must-fix unless the change is documentation, configuration or formatting only. Tests cover the happy path and at least two error or edge cases.
2. secrets: The diff adds no secrets, keys, tokens, passwords or credentials, and no real-looking values in examples, fixtures or config. Any such value is a must-fix.
3. error-handling: Failures at boundaries (network, file system, process, parsing, user input) are handled or surfaced, never silently swallowed. An empty catch or ignored error that hides a failure is a must-fix; a missing but non-critical case is a should-fix.
4. naming: Names say what a thing is or does, are consistent with the surrounding code, and are not misleading. Poor names are a should-fix.
5. dead-code: The diff leaves no commented-out code, unused functions, variables or imports, unreachable branches, or leftover debugging output. These are a should-fix.
6. scope: The diff does one coherent thing; unrelated changes are a note.
7. docs: Behaviour that users or maintainers rely on is reflected in the docs or comments where the project keeps them. A gap is a should-fix.
8. suppressions: The diff adds no lint or type suppressions (`eslint-disable`, `@ts-ignore`, `@ts-expect-error`, or similar) to get a check green. Any such addition is a must-fix unless it carries a specific justification.
9. pr-description: The `PR description` artifact, when present, has a **How to review** section (where to start reading, what is risky or new, what is mechanical: generated, moved or renamed) and says which checks ran in CI and which ran only locally. A description missing either is a should-fix. A description that is empty is a should-fix. When no description artifact is given, skip this item.
