---
id: branch-rule
events: [task.closing]
why: "Commits made on a protected branch skip review and are hard to undo once pushed."
origin: BEP-22
---
Work is committed on a feature branch, never on a protected branch.

- The protected branches come from the config key `protectedBranches` (default `master` and `main`). Do not commit to them. Create a feature branch first.
- Before committing in a submodule or nested repository, check which branch it is on; such repositories are often left on the default branch.
- The push guard denies a `git push` that targets a protected branch. Push the feature branch and open a pull request.
- The Definition-of-Done gate blocks when a touched repository has commits on a protected branch that are not on origin. Move them to a feature branch (for example `git branch feature/x`, then reset the protected branch to origin) and stop again.
- Uncommitted changes on a protected branch are not blocked, but commit them on a branch.

This rule is enforced in code by the gate and the push guard; this piece only tells the agent what to expect.
