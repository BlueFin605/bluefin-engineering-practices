---
id: trailer-rule
events: [task.closing]
why: "A commit without a ticket key cannot be traced to the work or the reason behind it."
origin: BEP-105
---
Every commit made in a session names its ticket in a trailer.

- End each commit message with a trailer line `Kanban: <PROJECT>-<n>` (for example `Kanban: BEP-105`), directly above any `Co-Authored-By` line. The key is `Kanban` unless the BEP_CONFIG `trailerKey` says otherwise.
- The Definition-of-Done gate checks the commits the session made (authored and committed by you since it began, and not already on a remote when it began) in each repository it scans, and blocks while one lacks the trailer. It lists each commit's short SHA and subject. Reword or amend the commit, then stop again. If it is not HEAD or is already pushed, reword it with `git rebase -i`, then `git push --force-with-lease` to the feature branch.
- Merge commits are exempt.

This rule is enforced in code by the gate; this piece only tells the agent what to expect.
