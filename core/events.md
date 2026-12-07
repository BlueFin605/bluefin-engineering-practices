# Events (phase 1)

Neutral events raised by the hook entry scripts. Practice pieces subscribe to these by name in their `events:` frontmatter.

| Event | Meaning |
|---|---|
| `plan.drafted` | A work plan has been written or changed and needs its format check, sync and review. |
| `plan.approved` | A human approved the plan; its tickets can move to `Ready`. |
| `task.closing` | The agent is trying to end its turn; the Definition-of-Done gate runs. |
| `pr.changed` | A pull request was opened or its branch was pushed; checks and code review re-run. |

Hook types map to events through adapters: each exports `mapEvents(hookType, payload)` returning `[{event, data}]`. The built-in core adapter maps `Stop` to `task.closing`; project adapters are added with `--adapter <module>`.

The default `plan.drafted` handler injects the matching pieces (the work-breakdown practice) and records the expected `plan.yaml` (`data.planYamlPath`, else beside `data.planPath`) as pending in `pending-plans.json` in the log's directory (else `<project dir>/.bep`), keyed by absolute path.

Hook state and relative event paths are anchored to the project directory: `CLAUDE_PROJECT_DIR` when set, else the payload `cwd`. A `cd` into a submodule therefore does not move state or narrow the Definition-of-Done scan. State files are written atomically (`core/state.js`). `task.closing` then blocks while a pending `plan.yaml` is missing or fails `practices/work-breakdown/plan.schema.json`; after 3 consecutive blocks, a `stop_hook_active` stop is allowed with an escalation logged.

Data shapes from the AI-DLC adapter (`adapters/aidlc`): `plan.drafted {recordDir, planPath, planYamlPath, hash, changedFiles}`, `plan.approved {recordDir, approvedAt, planYamlPath}`.

The default `plan.approved` handler reads `plan.yaml` (`data.planYamlPath`, else `<recordDir>/inception/delivery-planning/plan.yaml`) and moves its Jira tickets to `Ready` (dean tasks without `after` to `Waiting for Action`, dean tasks with `after` untouched). It needs the `jira` hook config (`--jira-config <json file>` with `--jira-config-path`, default `practices.jira`, or a `jira` key in `BEP_CONFIG`). Failures and missing config are logged as an escalation and never block.

## pr.changed

The built-in core adapter raises `pr.changed {repoDir, pr, url}` on a `PostToolUse` Bash call that runs `gh pr create` (the PR URL is read from the tool output, else `gh pr view`), or `git push` (not `--delete`, `--dry-run`, tags-only) where `gh pr view --json number,url,state` finds an **open** PR for the branch. Compound commands are split on `&&`, `||`, `;`, `|`; the repo is the cwd plus any `cd <dir>` or `git -C <dir>`. A `gh` failure emits nothing.

The default `pr.changed` handler:

1. Lists the PR's files (`gh pr diff --name-only`) and re-runs the `task.closing` checks for them (cached in `dod-pr.json`). A failure blocks and no review runs.
2. Runs the `pr.changed` pieces that carry a `check`. A failure blocks.
3. Sends the PR diff (`gh pr diff`, truncated to `prDiffLimit` characters, default 200000, BEP_CONFIG key `prDiffLimit`) to the reviewer with `practices/definition-of-done/code-review-checklist.md` plus the text-only `pr.changed` pieces as checklist items.
4. Posts one `gh pr comment` grouped by must-fix / should-fix / note (a comment failure is an escalation). A must-fix, or an unavailable reviewer, blocks. `PostToolUse` has no real "block": the `{decision: 'block', reason}` response is shown to the model as feedback.

Results are remembered per PR in `pr-reviews.json`: an unchanged diff after a pass skips the reviewer; after a failure it re-blocks with the stored findings without calling the reviewer. Three identical blocks with `stop_hook_active` allow with an escalation. The plan reviewer re-blocks an unchanged failed plan the same way (`reviews.json`).
