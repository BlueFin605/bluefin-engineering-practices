---
id: human-only-actions
events: [action.requested]
why: "An agent that merges or deploys by itself removes the last human check before a change reaches production."
origin: BEP-102
---
Some actions belong to the human alone. The agent never runs them, whatever it has been told is allowed.

- Merging a pull request (`gh pr merge`, or the `gh api` merge route and GraphQL merge or auto-merge mutations) is the human's call, after review.
- Starting a deploy or any workflow run, or re-running one (`gh workflow run`, `gh run rerun`, `gh api .../dispatches`), is the human's call.
- A project can list more commands that only the human runs, with the `humanOnlyCommands` config key.
- Delegated agents (subagents) never switch branches and never push; the lead agent does that.
- Never run commands against production or shared real-data environments without the human owner; raise a task for them instead.
- When work reaches one of these, stop short of it. Raise a task for the human owner naming the action and the pull request or ref, and carry on with other work.

This rule is enforced in code by a PreToolUse check that denies the command; this piece only tells the agent what to expect.
