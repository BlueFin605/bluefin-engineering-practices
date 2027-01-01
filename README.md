# bluefin-engineering-practices

AI-focused engineering practices, plus the hooks and adapters that load and enforce them. A *practice* is a small markdown file (guidance for the agent, optionally with a shell check). Claude Code hooks turn what the agent is doing into neutral events, pick the practices that apply, inject their guidance, run their checks, and block the agent from finishing while they fail.

## What you get

- **Definition-of-Done gate.** On `Stop`, the files the session edited select the matching practices and their fast checks (lint, typecheck) run; the agent cannot end its turn while one fails. Dirty files from other sessions or unrelated packages are ignored (a session with neither tracked edits nor a baseline, such as one started before the hook was installed, is gated on every changed file). A branch rule blocks commits on `master`/`main` that are not on origin. A trailer rule blocks commits the session made without a `Kanban: <PROJECT>-<n>` trailer: commits reachable from HEAD but not from the session's starting HEAD or any remote-tracking ref, and authored since the session began, so commits arriving by pull, merge of origin, rebase onto upstream or a branch switch are not blamed on the session (merge commits exempt; key from `trailerKey`). The slow checks (unit tests) run later, on the pull request.
- **Work-breakdown practice.** The agent writes a machine-readable `plan.yaml` (epic, stories, tasks). The format is validated, synced to Jira, and reviewed by an LLM reviewer.
- **Pull-request review.** After `gh pr create` or a push to an open PR, the PR's checks re-run (the lint and typecheck checks again, plus the unit tests and the PR size check) and the diff is reviewed against a checklist; the reviewer is told the repository's visibility (public, private, or unknown, treated as public) so public-only rules apply correctly; the verdict is posted as one PR comment.
- **Human-only actions.** A `PreToolUse` check denies `gh pr merge`, `gh workflow run`, `gh run rerun`, `gh api` calls to a `/dispatches` or `/pulls/N/merge` path, `gh api graphql` merge and auto-merge mutations, and any extra commands listed in config `humanOnlyCommands`. The denial names `humanOwner` (else "a human") and tells the agent to raise a human task. Bash and PowerShell command lines are parsed, wrappers such as `env`, `sudo` and `bash -c` are seen through, the commands inside `$( … )` and backticks are checked too, a command whose program is a variable is denied, and a `gh` or `git push` hidden in `eval` is denied; so `echo "gh pr merge"` and `gh pr view` are allowed.
- **Event log.** Every event appends one JSONL line; `core/log-summary.js` turns the log into a report. Each line also carries `contextChars` (characters of practice text the event injected) when it injected any. A block or escalation line also carries a short `reason` (first 300 characters), and a reviewer check lists up to 5 must-fix findings (`mustFixFindings`, messages cut to 200 characters, with the `itemId` when the reviewer gave one; a `confirmation` object appears when a single-item failure was re-run). Each line's `repo` is the repo the event was about (a worktree resolves to its main repo); an event that concerned several repos also carries a `repos` array and counts once in each under "By repo". Each line also carries the `initiative` the event belonged to (a plan event's own; otherwise the repo's branch-mapped or active initiative from `--repo-config-dir`), with an `initiatives` array when there is more than one; it is omitted when unknown.

## Requirements

- Node.js 20 or later.
- `git`; `gh` for the pull-request features.
- `claude` on the PATH (or `CLAUDE_BIN`) for the reviewer.

## Install

```sh
git clone <this repo> bluefin-engineering-practices
cd bluefin-engineering-practices
npm ci
```

Register the two entry scripts as Claude Code hooks in the project's `.claude/settings.json`. Use `$CLAUDE_PROJECT_DIR` so the paths work from any subdirectory. This example assumes the repo is checked out inside your project at `bluefin-engineering-practices/`; adjust the paths if not.

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node \"$CLAUDE_PROJECT_DIR/bluefin-engineering-practices/core/hooks/stop.js\" --pack \"$CLAUDE_PROJECT_DIR/bluefin-engineering-practices/practices\" --log \"$CLAUDE_PROJECT_DIR/.bep/events.jsonl\"",
            "timeout": 300
          }
        ]
      }
    ],
    "PreToolUse": [
      {
        "matcher": "Bash|PowerShell",
        "hooks": [
          {
            "type": "command",
            "command": "node \"$CLAUDE_PROJECT_DIR/bluefin-engineering-practices/core/hooks/pre-tool-use.js\" --pack \"$CLAUDE_PROJECT_DIR/bluefin-engineering-practices/practices\" --log \"$CLAUDE_PROJECT_DIR/.bep/events.jsonl\"",
            "timeout": 300
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "Bash|PowerShell|Write|Edit|MultiEdit",
        "hooks": [
          {
            "type": "command",
            "command": "node \"$CLAUDE_PROJECT_DIR/bluefin-engineering-practices/core/hooks/post-tool-use.js\" --pack \"$CLAUDE_PROJECT_DIR/bluefin-engineering-practices/practices\" --log \"$CLAUDE_PROJECT_DIR/.bep/events.jsonl\"",
            "timeout": 300
          }
        ]
      }
    ],
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node \"$CLAUDE_PROJECT_DIR/bluefin-engineering-practices/core/hooks/session-start.js\" --pack \"$CLAUDE_PROJECT_DIR/bluefin-engineering-practices/practices\" --log \"$CLAUDE_PROJECT_DIR/.bep/events.jsonl\"",
            "timeout": 300
          }
        ]
      }
    ],
    "SubagentStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node \"$CLAUDE_PROJECT_DIR/bluefin-engineering-practices/core/hooks/subagent-start.js\" --pack \"$CLAUDE_PROJECT_DIR/bluefin-engineering-practices/practices\" --log \"$CLAUDE_PROJECT_DIR/.bep/events.jsonl\"",
            "timeout": 300
          }
        ]
      }
    ],
    "SubagentStop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node \"$CLAUDE_PROJECT_DIR/bluefin-engineering-practices/core/hooks/subagent-stop.js\" --pack \"$CLAUDE_PROJECT_DIR/bluefin-engineering-practices/practices\" --log \"$CLAUDE_PROJECT_DIR/.bep/events.jsonl\"",
            "timeout": 300
          }
        ]
      }
    ]
  }
}
```

`SessionStart` is optional but recommended: with it, the guidance of the pieces on `session.started`, `task.closing`, `action.requested` and `push.requested` reaches the agent at the start of each session (without it, only deny and block reasons carry it); pieces on `session.started` with a `check` run as a repository audit (at most once per repo per 24 hours, or at every new session with `every: session`; never blocking; a failure is reported to the model to pass on) and the session's dirty-file baseline is taken before the first tool call. `SubagentStart` and `SubagentStop` are optional: with them, a failing check in files a still-running background subagent is editing does not block the main agent's Stop (it is reported and logged as `deferred`), and the subagent is gated when it stops. Without them everything behaves as before.

Keep the hook `timeout` (seconds) above `deadlineMs` (see Config), so the hook stops its own work before Claude Code would kill it.

## Config

Options go on the command line, or in a JSON file named by the `BEP_CONFIG` environment variable. Command-line values win. Relative paths resolve against the hook's working directory.

| Option | `BEP_CONFIG` key | Meaning |
|---|---|---|
| `--pack <dir>` | `pack` | Directory of practice pieces to load. Repeatable, or a comma list. |
| `--profile <dir>` | `profile` | Directory of project-specific pieces, loaded after the packs. Repeatable, or a comma list. |
| `--log <file>` | `log` | JSONL event log. Hook state files live beside it; without it, state goes in `<project dir>/.bep`. |
| `--adapter <module>` | `adapter` | Adapter module to load after the built-in one (see below). Repeatable. |
| `--jira-config <file>` | `jira` | JSON file holding the Jira block, or put a `jira` object straight in `BEP_CONFIG`. A missing or bad file only disables Jira; the problem is shown once via `systemMessage`. |
| `--jira-config-path <dotted.path>` | | Where the Jira block sits in that file. Default `practices.jira`. |
| | `humanOwner` | How plan tickets name the human owner. Default `human owner`. |
| | `humanLabel` | Jira label on tasks for the human owner. Default `human`. |
| | `statuses` | Tracker status names, an object with `backlog`, `ready` and `waitingForHuman`. Defaults `Backlog`, `Ready`, `Waiting for Action`. Missing keys keep their default. |
| | `protectedBranches` | Branches the Definition-of-Done branch rule guards: commits on them that are not on origin block. A non-empty list of names. Default `["master", "main"]`. |
| | `trailerKey` | Commit trailer key that names the ticket. Every commit the session makes needs `<trailerKey>: <PROJECT>-<n>` or Stop blocks. A git trailer key (letters, digits, hyphens). Default `Kanban`. |
| | `humanOnlyCommands` | Extra commands only the human may run, added to the built-in `gh pr merge`, `gh workflow run`, `gh run rerun`, `gh api .../dispatches`, `gh api .../pulls/N/merge` and the `gh api graphql` merge mutations. A list of strings, each the leading words of a command, such as `["npm run deploy", "terraform apply"]`; a command matches when it starts with those words. A value that is not a list of non-empty strings is ignored with a warning. |
| | `askCommands` | Commands that ask the human for approval instead of being denied or allowed. Same shape and matching as `humanOnlyCommands` (a list of leading-word strings, such as `["cdk deploy", "aws s3 rm"]`); no built-in entries. A match returns decision `ask` with the reason `<pattern> needs your approval (askCommands)`; a deny elsewhere in the command line wins. Commands are matched in normal form: `npx`/`npm exec` is dropped, `pwsh -File x/release.ps1` reads as `release.ps1` (write the prefix with the bare name), and `aws`/`cdk` options such as `--profile p` are skipped; hidden `eval`/`Invoke-Expression` text containing a prefix asks. A bad value is ignored with a warning. |
| | `escalateTo` | Who the agent is told to ask after repeated gate failures. Default: the human owner. |
| | `checkTimeoutMs` | Timeout per check. Default 120000. |
| | `reviewTimeoutMs` | Timeout for one review. Default 100000. |
| | `deadlineMs` | Total time one hook run may spend. Default 270000. |
| | `prDiffLimit` | Characters of PR diff sent to the reviewer. Default 200000. |
| | `prSize` | Settings for the pr-size check on `pr.changed`, an object: `limit` (most added + deleted lines, default 400), `exclude` (globs for files that do not count, replacing the defaults: lock files, `*.snap`, `*.svg`, `*.Designer.cs`, `*ModelSnapshot.cs`, `**/dist/**`; binary files never count) and `exceptionLabel` (PR label that allows an oversize PR, default `size-exception`). A bad value is ignored with a warning. |

A `statuses`, `protectedBranches` or `humanOnlyCommands` value of the wrong type is ignored, its default applies, and a warning is shown once via `systemMessage`.

The Jira block has two string fields:

```json
{ "site": "https://your-site.atlassian.net", "credential": "my-jira-credential" }
```

`CLAUDE_PROJECT_DIR` (set by Claude Code) anchors state files and relative event paths, so a `cd` in the session does not move them.

### Jira credentials

Looked up in this order: the environment variables `JIRA_EMAIL` and `JIRA_API_TOKEN`; then, on Windows, a generic entry in Credential Manager named by the block's `credential` field (store it with `cmdkey /generic:<name> /user:<email> /pass`). Secrets are never logged. If neither is found, Jira steps are skipped with an escalation; they never block.

## Piece format

A piece is a markdown file with YAML frontmatter. The body is the guidance injected into the agent's context.

```markdown
---
id: lint
events: [task.closing]
paths: ["**/*.{ts,js}"]
check: npm run lint
---
Changed code passes the project's linter before work is called done.
```

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | Unique id. |
| `events` | yes | Events the piece applies to. |
| `paths` | no | Globs matched against changed files. Omitted means the piece applies whatever changed. |
| `ignore` | no | Globs removed from `paths`, so matching files never select the piece or its package. The generic checks ignore `**/evals/fixtures/**`, which fail on purpose. |
| `check` | no | Shell command. Exit code 0 passes. Run in the nearest directory holding a `package.json` or `*.csproj`. |
| `every` | no | Only `session`, and only for a `check` on `session.started`: run it once in the project repo at every new session, instead of once a day per repo. |
| `why` | no | One sentence saying what goes wrong without the rule. Shown as a `Why: <why>` line at the end of the failure reason when the piece's `check` fails. A piece with a `check` but no `why` logs a warning (shown once per distinct set, like a bad `source`); text-only pieces do not need one. |
| `origin` | no | Where the rule came from: an incident, ADR, ticket key or doc (or "general practice"). Informational; the loader keeps it on the piece. Not `source`, which loads text. |
| `source` | no | `<path>[#<heading>]`: load the guidance text from a markdown file, path relative to the project root (a path outside it is refused). `#<heading>` selects the section from the first heading whose text equals it exactly (after trimming; case-sensitive; headings in fenced code blocks ignored) to the next heading of the same or higher level; without it the whole file minus its frontmatter is used. The piece's own body, if any, follows the sourced text. The project root is `CLAUDE_PROJECT_DIR`, else the outermost repository holding the hook's cwd (a submodule's superproject). A missing file or heading logs a warning, shows a `systemMessage` naming the piece and path once (again only when the set of warnings changes), and falls back to the piece's own body. |

A piece with no `check` is guidance only. Its text reaches the agent through whatever channel the hook type has:

| Pieces on | Delivered |
|---|---|
| `session.started`, `task.closing`, `action.requested`, `push.requested` | At every `SessionStart` (startup, resume, clear, compact) as context, with or without a `check`, grouped by event; a path-scoped piece names its globs. Text-only pieces are also appended to a Stop block reason (`task.closing`) or a PreToolUse deny reason (`action.requested`, `push.requested`). An allowed stop or command adds nothing. |
| `pr.changed` | As items in the reviewer's checklist. |
| any other event (`plan.drafted`, `plan.written`, `work.scoped`, ...) | As `PostToolUse` context when the event fires, matched on its changed files. |

Each output lists a piece once and is capped (8000 characters at `SessionStart`, 3000 per reason), naming any pieces left out. Details: [core/events.md](core/events.md#when-piece-text-reaches-the-agent).

## Events

| Event | Meaning |
|---|---|
| `plan.drafted` | A work plan was written or changed; its format check, sync and review follow. |
| `plan.approved` | A human approved the plan; its tickets move to `Ready`. |
| `task.closing` | The agent is trying to end its turn; the Definition-of-Done gate runs. |
| `pr.changed` | A pull request was opened or its branch was pushed; checks and review re-run. |
| `plan.written` | A pending `plan.yaml` was written or edited; it is validated, synced and reviewed at once. |
| `session.started` | A session started, resumed, cleared or compacted; pieces with a `check` run as a repository audit (at most once per repo per 24 hours, or every new session with `every: session`; never blocking). |
| `push.requested` | The agent is about to run `git push`; a push to, or deletion of, a protected branch (default `master`, `main`; config `protectedBranches`), including by glob refspec, `--all` or `--mirror`, is denied, as is a push to a branch whose PR has already merged. |
| `action.requested` | The agent is about to run a Bash or PowerShell command (`PreToolUse`); `gh pr merge`, `gh workflow run`, `gh run rerun`, `gh api` merge and dispatch routes and any config `humanOnlyCommands` are denied, naming the `humanOwner`. |
| `work.scoped` | An AI-DLC intent was created or its repos changed; advisory check that its description does not name a repo outside its scope. |

The built-in adapter maps `Stop` to `task.closing`, and a `PostToolUse` Bash or PowerShell call running `gh pr create` or `git push` on an open PR to `pr.changed`. A `PreToolUse` Bash or PowerShell call running `git push` becomes `push.requested`, which is denied when it targets a protected branch (use a feature branch and a pull request) or the branch's PR has already merged (`core/hooks/pre-tool-use.js`, registered under `PreToolUse` above). The same call also raises `action.requested` for every parsed command, which the human-only check may deny. Workflow-specific adapters, such as `adapters/aidlc` for the AI-DLC workflow, add `plan.*` events and `work.scoped`: pass `--adapter adapters/aidlc/index.js`. Full details are in [core/events.md](core/events.md).

## Failure behavior

- **Infrastructure fails open.** A crash, unreadable config, adapter error, handler error, missing Jira credential, `gh` failure or git failure is logged as an escalation and the agent is allowed to continue. An unexpected hook failure shows a `systemMessage` so it is not silent. A bad or missing Jira config only disables Jira. `gh` calls time out after 10s and retry transient failures twice. On `PreToolUse` (where ask is available) a crash, bad config, adapter or handler error, or a `gh` failure in the merged-PR push check asks the human to approve instead of allowing; the other hooks stay fail-open. The hook always exits 0. The full list of what is not caught is in [docs/known-issues.md](docs/known-issues.md).
- **The reviewer fails closed.** If the reviewer times out, cannot start, or returns something unusable, the work is blocked rather than passed. The review is retried on the next attempt.
- **A PR review that cannot run allows the push.** The agent sees a visible "review skipped" message instead of a pass.
- **Loop guards.** After 3 identical blocks while Claude Code reports `stop_hook_active`, the hook allows the stop and tells the agent to stop and ask the human owner, so a stuck agent cannot loop forever.
- **Deadline.** One run has a total budget (`deadlineMs`). Checks and reviews are not started with too little time left, and each is capped to the time remaining. Work cut short is reported to the user, not treated as a failure.

## Upgrading

Plan task `owner` values are now `claude` | `human`. A `plan.yaml` using any other value fails validation; change those tasks to `owner: human`. To keep an existing tracker label on human tasks, set `humanLabel` in `BEP_CONFIG` to that label. Tickets already created are not relabelled.

## Scripts

| Command | Runs |
|---|---|
| `npm test` | Unit tests (vitest). |
| `npm run lint` | ESLint. |
| `npm run context:size -- [--group <label>] <file or glob>...` | Counts the tokens a set of files loads into context (`--follow-imports` follows `@path` lines, `--import-root <dir>` resolves misses against a project root, `--description-only` counts skill frontmatter, `--json`). Uses the Anthropic token counting API when `ANTHROPIC_API_KEY` is set, else characters / 4; it prints which. |
| `npm run test:jira` | Integration tests against a live Jira site. Needs credentials. |
| `npm run eval -- <case\|all> [--live] [--dry-run]` | Runs an eval case: scripted and free by default; `--live` runs a real `claude -p` against a fixture repo and uses the Claude subscription allowance (not in CI). See [evals/README.md](evals/README.md). Every enforced rule gets at least one eval, and an incident becomes a rule plus an eval. |
| `npm run test:reviewer` | Reviewer tests that call a real `claude -p`. Uses tokens. |
| `node core/log-summary.js --log <file> [--since <ISO date>] [--initiative <label>] [--repo <name>] [--json]` | Markdown report (or the summary as JSON with `--json`; `--initiative` and `--repo` keep only events concerning that initiative or repo) over the event log: events, blocks, escalations, durations (mean, median, nearest-rank p90, max, count over 30 s), tokens and cost. Tag lines are not events: the report adds "False positives" and "Untagged blocks" columns (tags join to blocks by `ts`, regardless of `--since`, `--initiative` and `--repo`) and an "Untagged blocks" list with each block's `ts` and logged `reason`, so the retro knows what to classify. |
| `node core/log-tag.js --log <file> --ts <ISO ts> --verdict fp\|tp [--note "<why>"]` | Classify a logged block as a false positive (`fp`) or a true positive (`tp`) by appending a `{type:'tag', ts, verdict, note}` line; earlier lines are never rewritten. `--ts` is the block's own `ts`, as listed under "Untagged blocks" in the summary. A tag applies to every block with that exact `ts`; tagging it again appends a newer tag, which wins. Exits 2 on bad arguments, 1 when the log file does not exist. |

## Practices included

`practices/definition-of-done` (branch rule, tidying after a merge, protected default branch, human-only actions, lint, typecheck, unit tests on the PR, PR size limit, PR description rule, code-review checklist) and `practices/work-breakdown` (plan format, schema, Jira sync). See [SYSDOC.md](SYSDOC.md) for how the pieces fit together.

## License

MIT.
