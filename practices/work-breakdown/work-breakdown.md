---
id: work-breakdown
events: [plan.drafted]
---
After writing the plan, write `plan.yaml` in the same directory as the plan file you just wrote. It is the machine-readable work breakdown that gets synced to the board. The format is checked when you stop, and stopping is blocked with exact errors until it passes.

Structure: Epic, then Story, then Task.

- One epic for the whole piece of work.
- A story is one phase or deliverable. Every task belongs to a story.
- Each task must be workable from its description and listed files alone: do not rely on the plan or the conversation for context.
- Acceptance items are testable statements ("`npm test` passes", "GET /x returns 404 for an unknown id"), at least one per task.
- Anything only the human can do (push or merge, deploys, credentials or accounts, decisions, manual checks) is its own task with `owner: human`, plus `after: <title of the task it waits on>` when it waits on something. Never bury it as a step inside a `claude` task. `owner: human` means the human owner.
- Usually the last story is a release story holding those human tasks.
- A change to docs (README, SYSDOC) or to an HTTP API gets its own task.
- Leave every `key` field alone; sync fills them.

Rules checked on stop: `project` is the tracker key (capitals), `initiative` is `init-` plus lowercase words, `owner` is `claude` or `human`, `after` names another task title in this plan or an existing issue key, at least one story, every story has a task, every task has an acceptance item, and no unknown fields.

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
