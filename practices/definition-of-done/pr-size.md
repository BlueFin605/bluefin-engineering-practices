---
id: pr-size
events: [pr.changed]
check: node {core}/gates/pr-size.js
why: "Oversized pull requests get skimmed, so defects slip through review."
origin: BEP-130
---
A pull request stays small enough to review. This runs when a pull request is opened or pushed (`pr.changed`): it counts the lines added and deleted since the merge base with the PR's base branch, and fails when the total is over the limit (`prSize.limit`, default 400).

- Lock files, snapshots, SVGs, generated designer and model-snapshot files, `dist/**` at any depth and binary files do not count (`prSize.exclude`).
- Over the limit, split the pull request into smaller ones.
- If it cannot be split, say why in the PR description and add the exception label (`prSize.exceptionLabel`, default `size-exception`).
