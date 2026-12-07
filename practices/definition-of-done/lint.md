---
id: lint
events: [task.closing]
paths: ["**/*.{ts,js}"]
check: npm run lint
---
Changed code passes the project's linter before work is called done.

- Fix lint errors at the cause; do not blanket-disable rules.
- Run the lint script of each package you touched.
