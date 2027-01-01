---
id: tidy-after-merge
events: [session.started]
every: session
check: node {core}/gates/local-folders.js
why: "Folders left on an old branch or not pulled make the next person or script use out-of-date files."
origin: BEP-180
---
Work in a linked worktree; the main folder stays on the default branch. Once a pull request is merged (confirm it; closed is not merged), the agent that opened it:

1. Fetches.
2. Removes its own worktree if clean (`git worktree remove`, never `--force`).
3. Fast-forwards the default branch in the main folder, and updates clean submodules whose pin moved.
4. Deletes its merged local branch (`git branch -d`, never `-D`); git may refuse this before step 3.

Never discard uncommitted or unpushed work, or touch a branch or worktree that another session or person made: report it. Before giving the human a command to run, check that the folder it names is up to date with the default branch.

The session-start check only reports. Commits on no remote may be another session's work in progress.
