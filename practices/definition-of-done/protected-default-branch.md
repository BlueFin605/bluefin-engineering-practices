---
id: protected-default-branch
events: [pr.changed]
why: "Without protection, an unreviewed or broken change can land on the default branch."
origin: BEP-37
---
Changes reach the default branch only through a reviewed pull request. The branch is protected by repository rules, not by habit.

- Open a pull request for every change to the default branch. The protected list comes from config `protectedBranches`; pushes to it are denied by the push guard, and commits to it are blocked at Stop.
- At least one reviewer other than the author approves before merge. Approval from the declared code owner is required, and new commits dismiss earlier approvals.
- Required status checks (build, tests, lint) pass before merge.
- The default branch cannot be force-pushed or deleted. History is append-only.
- Any bypass is explicit and narrow: an administrator may merge a pull request without waiting for review, but may never push directly to the branch.
- Ownership is declared in a `CODEOWNERS` file on the default branch, with a rule covering every path.
- Pick one merge method per repository on purpose, and disable the others. If other repositories pin this one by commit, use plain merge commits so the pinned commit stays reachable.
- Before committing in a submodule or nested repository, check which branch it is on.

Verify the repository settings rather than assuming them. A profile may add a check that reads them and reports any rule that is missing.
