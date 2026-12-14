# Events

Neutral events raised by the hook entry scripts. Practice pieces subscribe to these by name in their `events:` frontmatter. A piece may take its guidance text from a project file with `source: <path>[#<heading>]` (see the README piece format); every event that injects pieces, and the `pr.changed` reviewer checklist, receives the resolved text.

| Event | Meaning |
|---|---|
| `plan.drafted` | A work plan has been written or changed and needs its format check, sync and review. |
| `plan.approved` | A human approved the plan; its tickets can move to `Ready`. |
| `plan.written` | A pending `plan.yaml` was written or edited (`PostToolUse`); it is validated, synced and reviewed at once. |
| `task.closing` | The agent is trying to end its turn; the Definition-of-Done gate runs the fast checks (lint, typecheck, branch rule) on the files this session edited. |
| `session.started` | A session started, resumed, cleared or compacted. Pieces with a `check` run once per repo per 24 hours as an audit; it never blocks. |
| `pr.changed` | A pull request was opened or its branch was pushed; the slow checks (unit tests) and code review run. |
| `action.requested` | The agent is about to run a Bash or PowerShell command (`PreToolUse`); a human-only command (`gh pr merge`, `gh workflow run`, `gh run rerun`, `gh api` merge and dispatch routes, config `humanOnlyCommands`) is denied. |
| `work.scoped` | An AI-DLC intent was created or its repo set changed (`{recordDir, repos, description}`); advisory scope check. |
| `push.requested` | The agent is about to run `git push` (`PreToolUse`); a push to, or deletion of, a protected branch is denied, as is a push to a branch whose PR already merged. |

## When piece text reaches the agent

A piece's text (its body, with any `source:` text) reaches the model only through the channel the Claude Code hook type has: `SessionStart` and `PostToolUse` take `additionalContext`; `PreToolUse` has only the deny reason; `Stop` and `SubagentStop` only the block reason. Handlers and context run together: a registered handler never stops an event's text from being delivered. The rules live in `core/hooks/guidance.js`.

| Event | Hook | When its pieces' text is delivered |
|---|---|---|
| `session.started` | `SessionStart` | At every `SessionStart` (startup, resume, clear, compact), as `additionalContext`. Checked pieces still run as the audit. |
| `task.closing` | `Stop`, `SubagentStop` | At `SessionStart`, under "Before you finish a turn" (a Stop hook cannot add context). When the gate blocks, the text-only pieces are appended to the block reason. An allowed stop adds nothing. |
| `action.requested`, `push.requested` | `PreToolUse` | At `SessionStart`, under "Before you run a command" / "Before you push". When a command is denied, the text-only pieces of the denying event are appended to the deny reason. An allowed command adds nothing and loads no pieces. |
| `plan.drafted` | adapter (`PostToolUse`) | By its handler, as `additionalContext` (matched on `changedFiles`). |
| `pr.changed` | `PostToolUse` | Text-only pieces are reviewer checklist items, not agent context. |
| any other handled event (`plan.written`, `plan.approved`, `work.scoped`, ...) | `PostToolUse` | Text-only pieces matching the event (and `changedFiles` when the event has them), as `additionalContext` beside the handler's result. |
| an event with no handler | any | The context handler injects every matching piece as `additionalContext` (only on `PostToolUse` and `SessionStart`). |

At `SessionStart` the text of every piece on `session.started`, `task.closing`, `action.requested` and `push.requested` is included, with or without a `check`, so the prose of a checked piece (for example `typecheck`) is seen before the check runs. No files have changed yet, so `paths` cannot be matched there: a path-scoped piece is included with a line naming its globs. In a deny or block reason only text-only pieces are added (a failing check already explains itself), matched on `changedFiles` when the event carries them. Each output lists a piece id once. The text is capped: 8000 characters at `SessionStart`, 3000 per reason; pieces that do not fit are named in a closing note.

Piece loading warnings (a `source:` that is missing, unreadable or outside the project root) are logged to stderr on every load but shown as a `systemMessage` once per distinct set (marker `piece-warnings.json` in the state dir, the same scheme as ignored config values). The marker clears on a run that loads the pieces without warnings, so a fixed and later re-broken source is shown again. A run that does not load pieces leaves the marker alone.

Hook types map to events through adapters: each exports `mapEvents(hookType, payload)` returning `[{event, data}]`. The built-in core adapter maps `SessionStart` to `session.started {source, repoDir}`, `Stop` to `task.closing`, and `SubagentStop` to `task.closing {agentId, agentType}` (see Subagents below); project adapters are added with `--adapter <module>`.

The default `plan.drafted` handler injects the matching pieces (the work-breakdown practice) and records the expected `plan.yaml` (`data.planYamlPath`, else beside `data.planPath`) as pending in `pending-plans.json` in the log's directory (else `<project dir>/.bep`), keyed by absolute path. `task.closing` then blocks while a pending `plan.yaml` is missing or fails `practices/work-breakdown/plan.schema.json`; after 3 consecutive blocks, the next `stop_hook_active` stop is allowed with an escalation, logged and shown to the user as a `systemMessage`.

Once `plan.yaml` is valid, `task.closing` syncs it to Jira and then reviews it. The sync runs only when the file changed since its last complete sync (`syncedHash` in `reviews.json`), so a failing review does not repeat the PUTs or overwrite edits made in Jira. It creates items without a key (writing each key back, retried once; a failed write-back names the created key), updates summary, description, labels (added or removed, so labels set in Jira stay) and parent, and reports issues under the epic that the plan no longer has as orphans in an escalation. It never deletes.

Hook state, relative event paths, config paths and piece `source:` paths are anchored to the project directory: `CLAUDE_PROJECT_DIR` when set, else the outermost repository holding the payload `cwd` (`findProjectRoot` in `core/state.js`). That walk reads the file system and runs no git: a `.git` directory is a repository root; a `.git` file whose `gitdir:` points into a `modules/` directory is a submodule, so the walk continues to its superproject; any other `.git` file (a linked worktree) is a root; with no repository above, the `cwd` itself. A `cd` into a submodule therefore does not move state, break `source:` paths or narrow the Definition-of-Done scan, even without `CLAUDE_PROJECT_DIR`. State files are written atomically (`core/state.js`).

The Stop gate is session-scoped: when the session's edited files are tracked it considers only those (falling back to every changed file only when the session has neither tracked edits nor a baseline), and caches passes per package. The slow checks are not part of it: `pr.changed` re-runs the checks over the whole PR and adds the unit tests (see below). The gate runs on every Stop, so it starts cheap: one `git status --porcelain=v2 --branch` per repo (submodules found from `.gitmodules`), fingerprinted with the mtime and size of each listed file. When that matches the last clean run, it allows without the branch diff or hashing any file. The AI-DLC adapter likewise skips audit shards not modified since its cursor.

## Time limits

Claude Code kills a hook at its `timeout`; a killed hook fails open, saves no state and repeats next turn. So each hook run has a total deadline inside that timeout, and every slow step is capped by it:

| BEP_CONFIG key | Default | What |
|---|---|---|
| `deadlineMs` | 270000 | Total time for one hook run. Keep it below the hook `timeout` (the hook `timeout` in your Claude Code settings). |
| `checkTimeoutMs` | 120000 | Each Definition-of-Done or pull-request check. |
| `reviewTimeoutMs` | 100000 | Each reviewer run. |

Each Jira request times out after 15s. Each `gh` call times out after 10s and retries transient failures twice. A check, Jira sync step or review that no longer fits before the deadline is skipped: the hook allows, keeps its state (the plan stays pending, the DoD pass is not recorded), and says so in an escalation and a `systemMessage`. It runs again on the next stop or push.

Every loop-guard give-up and every deadline skip sets a top-level `systemMessage` in the hook output, so an allowed stop with an escalation is never silent. A PR review that cannot run (no PR lookup, file list or diff) allows the push with a "review skipped" `systemMessage`. An unexpected hook failure still fails open but also sets a `systemMessage`. A bad or missing `--jira-config` only disables Jira and is reported once the same way.

Data shapes from the AI-DLC adapter (`adapters/aidlc`): `plan.drafted {recordDir, planPath, planYamlPath, hash, changedFiles}`, `plan.approved {recordDir, approvedAt, planYamlPath}`.

The Definition-of-Done gate also checks the commits the session made (per scanned repo, one `git log --no-merges HEAD --not --remotes <baseline HEAD>` each: commits not reachable from the baseline or any remote-tracking ref, and authored since the session started, so pulled, merged-in, rebased-onto or switched-to commits are ignored): each non-merge commit needs a `<trailerKey>: <PROJECT>-<n>` trailer, `trailerKey` from BEP_CONFIG (default `Kanban`). Missing ones block Stop, listing short SHA and subject; no new commits means no check, and a git failure fails open.

Tickets for human-owned tasks name the owner via BEP_CONFIG `humanOwner` (default "human owner") and carry the Jira label from BEP_CONFIG `humanLabel` (default `human`).

The default `plan.approved` handler reads `plan.yaml` (`data.planYamlPath`, else `<recordDir>/inception/delivery-planning/plan.yaml`) and moves its Jira tickets to `Ready` (human tasks without `after` to `Waiting for Action`, human tasks with `after` untouched). Only tickets still in `Backlog` move: a plan approved again mid-build never drags `In Progress` or `Done` work back; others are logged as skipped. Transitions are looked up per issue. It needs the `jira` hook config (`--jira-config <json file>` with `--jira-config-path`, default `practices.jira`, or a `jira` key in `BEP_CONFIG`). Failures and missing config are logged as an escalation and never block.

## pr.changed

The built-in core adapter raises `pr.changed {repoDir, pr, url}` on a `PostToolUse` Bash or PowerShell call that runs `gh pr create` (the PR URL is read from the tool output, else `gh pr view`), or `git push` (not `--delete`, `--dry-run`, tags-only) where `gh pr view --json number,url,state` finds an **open** PR for the branch. Command lines are parsed as described under `action.requested`; the repo is the cwd plus any `cd <dir>`, `git -C <dir>` or `git --git-dir <dir>`. A `gh` failure emits nothing.

The default `pr.changed` handler:

1. Lists the PR's files (`gh pr diff --name-only`) and re-runs the `task.closing` checks for them (cached in `dod-pr.json`). A failure is recorded and blocks, but the review still runs.
2. Runs the `pr.changed` pieces that carry a `check` (the unit-test suites) against the PR's files, in the nearest package of each. A failure is recorded and blocks, but the review still runs.
3. Sends the PR diff (`gh pr diff`, truncated to `prDiffLimit` characters, default 200000, BEP_CONFIG key `prDiffLimit`) to the reviewer with `practices/definition-of-done/code-review-checklist.md` plus the text-only `pr.changed` pieces as checklist items. The prompt opens with the PR repo's name and visibility from `gh repo view --json nameWithOwner,visibility` (10 s timeout, one attempt); on any failure the visibility is `unknown`, which the reviewer treats as public, so rules that apply only to public repositories still fire.
4. Posts one `gh pr comment` (60 s timeout, not retried): when a check failed it has two sections, deterministic check results then reviewer findings; the reviewer part is grouped by must-fix / should-fix / note (a comment failure is an escalation). A failed check, a must-fix, or an unavailable reviewer blocks (a failure on exactly one checklist item is first confirmed with one more reviewer run; only a second failure blocks, and the result is logged as `confirmation`), and the block reason lists the failed checks and the findings together. `PostToolUse` has no real "block": the `{decision: 'block', reason}` response is shown to the model as feedback.

Results are remembered per PR in `pr-reviews.json`: an unchanged diff after a pass skips the reviewer (also when only the check results changed: the stored result is reused and a new comment shows the new check results); after a failure it re-blocks with the stored findings without calling the reviewer. `PostToolUse` has no `stop_hook_active`, so the loop guard counts identical consecutive blocks per PR and diff hash: after 3, the next identical one is allowed with an escalation and a `systemMessage`. The plan reviewer re-blocks an unchanged failed plan the same way (`reviews.json`).

## action.requested

The built-in core adapter raises `action.requested {commands, hidden?, parseError?}` on every `PreToolUse` Bash or PowerShell call (register the hook with matcher `Bash|PowerShell`). `commands` is the parsed command line (`core/shell.js`, `core/hooks/git-command.js`): one `{tokens}` per command, program first (for git, the subcommand next). The parser reads each tool in its own dialect. Bash: segments end at `&&`, `||`, `;`, `|`, `&`, `(`, `)` and unquoted newlines; backslash escapes (backslash-newline continues the line); single and double quotes; comments, redirections (`2>&1`, `>x`) and here-document bodies are dropped. PowerShell: segments end at `;`, `|`, `&&`, `||`, braces and newlines; the `&` call operator is dropped; backtick is the escape character; `''` and `""` escapes. The program is reduced to its name (`/usr/bin/gh`, `gh.exe` and `GH.EXE` are `gh`), and wrappers are seen through: `NAME=val`, `command`, `env` (with its `NAME=val`s), `sudo`, `time`, `exec`, `nohup`, `nice`, `timeout`, `xargs`, shell keywords and a leading `(` or `{`. The script of `bash`/`sh`/`zsh`/`dash -c`, `pwsh`/`powershell -Command` (or `-EncodedCommand`) and `cmd /c` is parsed in turn. `cd`, `git -C dir` and `git --git-dir dir` move the directory. Quoted text is an argument, so `echo "gh pr merge"` is an `echo` command and never matches. `hidden` is text that will run but is not parsed into commands: `$( … )`, bash backticks, PowerShell `( … )`, the arguments of `eval`, `Invoke-Expression`/`iex` and `Start-Process`, and a whole line whose program is a variable. `parseError` is set, with no commands, when the line cannot be parsed (shells nested more than 8 deep).

The default handler (`core/hooks/human-only.js`) denies a command that is human-only: `gh pr merge`, `gh workflow run`, `gh run rerun`, a `gh api` call with any argument ending in `/dispatches` or `/pulls/N/merge` (with or without a trailing slash or query string, any method or flags), `gh api graphql` with any argument containing `mergePullRequest` or `enablePullRequestAutoMerge`, and any prefix in config `humanOnlyCommands`. A prefix is a string of the leading words of a command, for example `"npm run deploy"`; it matches when the command starts with those words. Leading `gh` flags (`-R owner/repo`, `--repo=owner/repo`, `--hostname host`) are skipped. Any `hidden` text that mentions `gh`, or `git` with `push`, is denied with a reason telling the agent to run it unwrapped so the guard can check it. The check needs no network and fails closed: a `parseError`, or an error inside the check, denies the command with a `bep: could not check this command ...` reason. Look-alikes such as `gh pr view`, `gh pr list`, `gh workflow list` and `gh api repos/o/r/pulls` are allowed. The denial is `hookSpecificOutput.permissionDecision: deny` with a reason naming `humanOwner` (config; default "a human") and telling the agent to raise a human task instead. A `humanOnlyCommands` value that is not a list of non-empty strings is ignored with a warning. The piece `practices/definition-of-done/human-only-actions.md` carries the guidance: it is delivered at `SessionStart` and appended to every deny reason of this check.

## push.requested

The built-in core adapter raises `push.requested {repoDir, refs, deleting?, all?, mirror?}` on a `PreToolUse` Bash or PowerShell call running `git push` (not `--dry-run` or tags-only). `refs` are the non-flag arguments: the remote, then refspecs; the values of `-o`/`--push-option`, `--repo`, `--receive-pack` and `--exec` and any redirection are skipped, as are git's global option values (`-c`, `-C`, `--git-dir`, `--work-tree`, `--namespace`, `--exec-path`, `--super-prefix`). `all` is set for `--all` (or `--branches`), `mirror` for `--mirror`. A deletion (`--delete`, `-d`, `origin :x`) is raised too, with `deleting: true`, so the guard can refuse it; it never raises `pr.changed`. The command line is parsed as described under `action.requested`, so quoted text is never taken for a push and wrapped or chained pushes are found. The entry script is `core/hooks/pre-tool-use.js`.

The default handler (`core/hooks/push-guard.js`) resolves the branches pushed: each refspec's destination (`x`, `HEAD:x` and `src:refs/heads/x` give `x`; tags are skipped), and with no refspec, or a bare `HEAD` or `@`, the current branch (`git symbolic-ref --short HEAD` in `repoDir`). A branch in `protectedBranches` (config; default `master` and `main`) is denied first, with `Pushing to the protected branch X is not allowed; use a feature branch and a pull request.` (`Deleting ...` for a deletion), force or not. A glob refspec (`refs/heads/*:refs/heads/*`, `ma*`) is denied when it matches a protected name; `--mirror` is always denied; `--all` is denied when a protected branch exists locally (`git for-each-ref refs/heads`). A destination worked out at run time (containing `$`, a backtick, `(` or `{`) is denied: name the branch literally. This protected-branch check fails closed: if it throws, the push is denied with a `bep: could not check this push ...` reason and an escalation. A bare `git push` or `git push origin` is checked against the current branch; if git cannot say (detached HEAD, error, timeout) it is allowed. Otherwise, for each branch it runs `gh pr list --head <branch> --state all --json state,number`. If any PR is `OPEN` the push is allowed; otherwise if one is `MERGED` the push is denied with `PR #N for this branch is already merged; start a new branch from the default branch.` (the highest merged number), returned as `hookSpecificOutput.permissionDecision: deny`. No PR or only closed PRs allow. The merged-PR check fails open: a `gh` failure or unreadable output allows the push, logs an escalation (`push guard unavailable: ...`) and shows a `systemMessage`.

## work.scoped

The AI-DLC adapter raises `work.scoped {recordDir, repos, description}` on a `PostToolUse` Bash call running `aidlc intent create`, `set-repos`, `add-repo` or `remove-repo`. It reads the record's `repos` from `<root>/spaces/<space>/intents/intents.json` and its description from the record's `project-description.json`, and emits when the repo set differs from the adapter's stored cursor (a record not seen before emits only if its description was written in the last 10 minutes).

The default handler (`core/hooks/work-scope.js`) reads the submodule names from `<project dir>/.gitmodules` at runtime and matches each, as a whole word and case-insensitively, against the description. When a named submodule is not among `repos` (or no repos are recorded), it returns `additionalContext` telling the model to confirm the target repo with the human before continuing. It is advisory: the decision is always `allow`. No `.gitmodules` or no match means no output.

## session.started

`SessionStart` maps to `session.started {source, repoDir}` (`source` is Claude Code's `startup`, `resume`, `clear` or `compact`). Two things happen on it:

- The session-files dirty baseline is taken here (see SYSDOC), so a Bash edit made by the session's first tool call is attributed. Without a `SessionStart` hook the baseline is still taken lazily at the first tool call, as before.
- Pieces with `events: [session.started]` and a `check` run as a repository audit, in the project repo and each initialised submodule whose `origin` is on GitHub (a repo-wide piece runs once per repo, in the repo root). Each repo is audited at most once per 24 hours; the result, pass or fail, is cached in `repo-audit.json` (state dir). The event never blocks. A failure comes back as `additionalContext` telling the model to tell the human, and is repeated at later session starts until the cached result expires and the check passes. A check that cannot start counts as a failure; a check cut short by the deadline is not cached and runs next time.
- The text of the pieces on `session.started`, `task.closing`, `action.requested` and `push.requested` is delivered as `additionalContext` (see "When piece text reaches the agent" above).

On `pr.changed`, the last audit result for the PR's repo is appended to the PR comment as an advisory section (`Repository settings audit`). It is informational and never changes the verdict. Repository settings are not a property of a diff, so they belong here and not on `pr.changed`.

## Subagents

Two further hook types track background subagents so the Stop gate does not blame the main agent for a subagent's unfinished edits. Claude Code sends `SubagentStart` and `SubagentStop` with `session_id`, `agent_id` and `agent_type`; `PostToolUse` fired inside a subagent carries the same `agent_id`/`agent_type`, and `Stop` fires only for the main agent.

- `SubagentStart` maps to no event. The runner records the `agent_id` as running in `agents.json` (state dir, per session).
- `SubagentStop` maps to `task.closing` with `data.agentId`. The Definition-of-Done gate then checks only the files that subagent edited (`session-files.json` entries with that `agentId`); a failure blocks, and the block goes back to the subagent, which stays registered as running. A clean stop removes it. The plan check does not run for a subagent.
- On the main agent's `Stop`, files whose last editor is a still-running subagent are not gated. Their checks still run, for information: a failure there gives decision `deferred`, an allow with a `systemMessage` naming the subagent and the failing output. Failures in the agent's own files (and in files of subagents that already stopped) block as before, and then the deferred files are not mentioned.
- A subagent with no stop event in 6 hours stops counting as running, so a crash cannot defer failures forever.

Log decisions are `allow`, `block` and `deferred`; `log-summary.js` counts `deferred` per group in its JSON (`deferred` field).
