---
id: unit-tests
events: [pr.changed]
paths: ["**/*.{ts,js}"]
ignore: ["**/evals/fixtures/**"]
check: npm test
why: "Untested changes ship regressions that review alone does not catch."
origin: BEP-22
---
Changed code is covered by tests, and the suite passes before the pull request is reviewed. This runs when a pull request is opened or pushed (`pr.changed`), not at the end of every turn: the turn-end gate runs lint and typecheck only.

- Add or update tests for every behaviour change; a bug fix gets a regression test.
- Run the suite for each package you touched and fix failures rather than skipping tests.
- Cover the happy path and at least two error or edge cases for each unit.
- Tests must be able to fail: no assertions that always pass.
