---
id: unit-tests
events: [task.closing]
paths: ["**/*.{ts,js}"]
check: npm test
---
Changed code is covered by tests, and the suite passes before work is called done.

- Add or update tests for every behaviour change; a bug fix gets a regression test.
- Run the suite for each package you touched and fix failures rather than skipping tests.
- Tests must be able to fail: no assertions that always pass.
