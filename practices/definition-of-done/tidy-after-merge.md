---
id: tidy-after-merge
events: [session.started]
every: session
check: node {core}/gates/local-folders.js
why: "Folders left on an old branch or not pulled make the next person or script use out-of-date files."
origin: BEP-180
---
Work happens in a linked worktree, so the main folder stays on the default branch. Once a pull request is merged, the agent that opened it tidies up, in this order:

1. Fetch, and confirm from the host or from git that the pull request is merged. Closed is not merged.
2. Remove its own worktree, only when it is clean (`git worktree remove`, never `--force`). Run this from outside that worktree.
3. Delete its own merged local branch with `git branch -d`, never `-D`.
4. Fast-forward the default branch in the main folder (`git merge --ff-only`). If that folder is on another branch or has changes, leave it and say so.
5. In a parent repository, update the checkout of each submodule whose pin moved, when that checkout is clean.

- Never discard uncommitted or unpushed work. Never touch a branch or worktree that another session or person made. Report those instead.
- When the merge happens after the session has ended, the next session reports what is left; it cleans up only what the human asks for.
- A command given to the human to run names the folder to run it in, and that folder is up to date with the default branch. Check first: an old checkout runs an old script.

The check at session start only reports: the main folder off the default branch, a default branch behind origin, submodules not at their pin, merged or prunable worktrees, merged branches, and branches with commits on no remote. It fetches at most every 10 minutes, changes nothing else, and skips when it cannot run. It does not recognise squash or rebase merges, or a worktree whose branch was merged by fast-forward. A branch listed as having commits on no remote may be another session's work in progress.
