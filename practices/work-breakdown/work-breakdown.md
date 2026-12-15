---
id: work-breakdown
events: [plan.drafted]
why: "Without a machine-readable breakdown the plan cannot sync to the board, and the work goes untracked."
origin: BEP-18
---
After writing the plan, write `plan.yaml` in the same directory as the plan file you just wrote. It is the machine-readable work breakdown that gets synced to the board. The format is checked when you stop, and stopping is blocked with exact errors until it passes.

Ask the human which initiative the work belongs to before you write `plan.yaml`: a new one (suggest `init-<slug>` from the epic title) or an existing one. Never reuse the nearest label yourself. Put their answer in `initiative` and add `initiativeConfirmed: true`. When the repo has Jira initiative config, a plan whose initiative is neither the repo's active initiative nor mapped to the current branch is not synced until you have asked and set `initiativeConfirmed: true`.

Structure: Epic, then Story, then Task.

- One epic for the whole piece of work.
- A story is one phase or deliverable. Every task belongs to a story.
- Each task must be workable from its description and listed files alone: do not rely on the plan or the conversation for context.
- Acceptance items are testable statements ("`npm test` passes", "GET /x returns 404 for an unknown id"), at least one per task.
- Anything only the human can do (see the human-only-actions piece, plus credentials or accounts, decisions, manual checks) is its own task with `owner: human`, plus `after: <title of the task it waits on>` when it waits on something. Never bury it as a step inside a `claude` task. `owner: human` means the human owner.
- Usually the last story is a release story holding those human tasks.
- Docs impact: the plan decides whether docs (README, SYSDOC) change. If so, a task names each file and the change; if not, say "Docs impact: none". No generic "update docs" placeholder.
- API impact: the plan decides whether HTTP endpoints are added or changed. If so, each gets its own task naming the API test cases; never a trailing bullet inside another task.
- Leave every `key` field alone; sync fills them.

Rules checked on stop: `project` is the tracker key (capitals), `initiative` is `init-` plus lowercase words, `initiativeConfirmed` (optional) is `true` once the human chose it, `owner` is `claude` or `human`, `after` names another task title in this plan or an existing issue key, at least one story, every story has a task, every task has an acceptance item, and no unknown fields.

Example:

```yaml
project: ABC
initiative: init-example
spec: docs/specs/example.md
epic:
  title: Add widget export
  description: Users can export widgets as CSV.
stories:
  - title: Export endpoint
    scope: Backend export of widgets as CSV.
    tasks:
      - title: Implement GET /widgets/export
        description: Stream all widgets as CSV from the existing repository.
        files: [src/widgets/export.ts, src/widgets/export.test.ts]
        acceptance:
          - GET /widgets/export returns text/csv with a header row
          - npm test passes
        owner: claude
      - title: Document the export endpoint
        description: Add the endpoint to the API section of the README.
        files: [README.md]
        acceptance:
          - README lists GET /widgets/export with an example response
        owner: claude
        after: Implement GET /widgets/export
  - title: Release
    scope: Ship and verify.
    tasks:
      - title: Merge and deploy
        description: Review, merge and deploy the change.
        files: []
        acceptance:
          - Change is live in production
        owner: human
        after: Document the export endpoint
```
