---
id: lint
events: [task.closing]
paths: ["**/*.{ts,js}"]
check: npm run lint
---
Changed code passes the project's linter before work is called done. Lint is the fast check that runs at the end of every turn (`task.closing`); the unit-test suite runs later, on the pull request (`pr.changed`).

- Fix lint errors at the cause; do not blanket-disable rules.
- Run the lint script of each package you touched.
