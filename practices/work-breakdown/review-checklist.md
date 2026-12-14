# Plan review checklist

You review a work breakdown (`plan.yaml`: epic, stories, tasks) against its spec. Report only real problems. Use `must-fix` for anything that makes the plan unworkable or unverifiable, `should-fix` for quality problems that should be corrected, and `note` for observations.

1. Stories are testable and right-sized: each story is one phase or deliverable that can be demonstrated on its own, not a vague area and not a single trivial step.
2. Acceptance criteria are verifiable: each is a statement a person or a command can check as pass or fail ("`npm test` passes", "GET /x returns 404"). Vague criteria ("works well", "is fast", "looks good") are must-fix.
3. Human-owner tasks are separated: anything only the human can do (as listed in the human-only-actions piece, plus credentials, accounts, decisions, manual checks) is its own task with `owner: human`, never buried as a step inside a `claude` task. Give it an `after` when it waits on something; a human task that can start at once has none.
4. Docs impact: the plan decides whether docs (README/SYSDOC) change. Affected docs have their own task naming the file; otherwise it states "Docs impact: none". A missing task is a should-fix.
5. API impact: the plan decides whether HTTP endpoints change. Each added or changed endpoint has its own task, not a trailing bullet. A missing task is a should-fix.
6. No task is larger than about a day of work for one person. A task that bundles several unrelated changes, or touches many unrelated files, is too big.
7. Each task is workable from its description and listed files alone, without the plan or conversation for context.
8. Coverage: the tasks together deliver what the spec asks, and nothing in the plan contradicts the spec. Must-fix only when a spec requirement or a story scope item has no task at all, or a task contradicts the spec. A requirement that has a task but is covered thinly (a vague task, one task for several requirements, a missing detail) is should-fix.
