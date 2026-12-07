---
id: branch-rule
events: [task.closing]
---
Work is committed on a feature branch, never on the default branch.

- Do not commit to `master` or `main`. Create a feature branch first.
- The Definition-of-Done gate blocks when a touched repository has commits on `master` or `main` that are not on origin. Move them to a feature branch (for example `git branch feature/x`, then reset the default branch to origin) and stop again.
- Uncommitted changes on the default branch are not blocked, but commit them on a branch.

This rule is enforced in code by the gate; this piece only tells the agent what to expect.
