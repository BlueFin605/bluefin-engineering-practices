# Events (phase 1)

Neutral events raised by the hook entry scripts. Practice pieces subscribe to these by name in their `events:` frontmatter.

| Event | Meaning |
|---|---|
| `plan.drafted` | A work plan has been written or changed and needs its format check, sync and review. |
| `plan.approved` | A human approved the plan; its tickets can move to `Ready`. |
| `task.closing` | The agent is trying to end its turn; the Definition-of-Done gate runs. |
| `pr.changed` | A pull request was opened or its branch was pushed; checks and code review re-run. |

Hook types map to events through adapters: each exports `mapEvents(hookType, payload)` returning `[{event, data}]`. The built-in core adapter maps `Stop` to `task.closing`; project adapters are added with `--adapter <module>`.

The default `plan.drafted` handler injects the matching pieces (the work-breakdown practice) and records the expected `plan.yaml` (`data.planYamlPath`, else beside `data.planPath`) as pending in `pending-plans.json` in the log's directory (else `<cwd>/.bep`). `task.closing` then blocks while a pending `plan.yaml` is missing or fails `practices/work-breakdown/plan.schema.json`; after 3 consecutive blocks, a `stop_hook_active` stop is allowed with an escalation logged.

Data shapes from the AI-DLC adapter (`adapters/aidlc`): `plan.drafted {recordDir, planPath, planYamlPath, hash, changedFiles}`, `plan.approved {recordDir, approvedAt, planYamlPath}`.

The default `plan.approved` handler reads `plan.yaml` (`data.planYamlPath`, else `<recordDir>/inception/delivery-planning/plan.yaml`) and moves its Jira tickets to `Ready` (dean tasks without `after` to `Waiting for Action`, dean tasks with `after` untouched). It needs the `jira` hook config (`--jira-config <json file>` with `--jira-config-path`, default `practices.jira`, or a `jira` key in `BEP_CONFIG`). Failures and missing config are logged as an escalation and never block.
