---
id: lint
events: [task.closing]
paths: ["**/*.{ts,js}"]
ignore: ["**/evals/fixtures/**"]
check: npm run lint
why: "Lint errors left in place fail the pull request in CI and cost a review round trip."
origin: BEP-22
---
Changed code passes the project's linter before work is called done. Lint is the fast check that runs at the end of every turn (`task.closing`); the unit-test suite runs later, on the pull request (`pr.changed`).

- Fix lint errors at the cause; do not blanket-disable rules.
- Never add `eslint-disable` (or a similar suppression comment or config override) to get green.
- Run the lint script of each package you touched.
