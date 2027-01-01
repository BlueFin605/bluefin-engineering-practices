# bluefin-engineering-practices

Practices as markdown pieces, plus the Claude Code hooks that load and enforce them. Node.js (ESM, `>=20`), vitest, eslint. Setup and options are in [README.md](README.md); event semantics are in [core/events.md](core/events.md).

## Layers

```mermaid
flowchart LR
    CC["Claude Code hook<br/>SessionStart / PreToolUse / PostToolUse<br/>SubagentStart / SubagentStop / Stop"] --> CLI["hooks/cli.js<br/>config + stdin"]
    CLI --> RUN["hooks/run.js<br/>runHook"]
    RUN --> AD["adapters<br/>payload to events"]
    AD --> H["handlers<br/>one per event"]
    H --> L["loader<br/>pieces"]
    H --> G["gates<br/>run checks"]
    H --> R["reviewer<br/>claude -p"]
    H --> J["jira client"]
    RUN --> LOG["log.jsonl"]
```

| Path | Role |
|---|---|
| `core/context-size.js` | Generic context-size measurer: tokens (API count, else chars / 4) for files, globs, `@` import chains and skill descriptions, grouped. |
| `core/hooks/stop.js`, `post-tool-use.js`, `pre-tool-use.js` (plus the session and subagent scripts below) | Entry scripts. Exit at once when `BEP_REVIEWER=1`, so the reviewer's own session is never gated or logged. |
| `core/hooks/cli.js`, `config.js` | Read stdin and options (CLI plus `BEP_CONFIG`); any error fails open with a `systemMessage` (on `PreToolUse` it asks instead) and exit is always 0. A bad `--jira-config` only disables Jira, reported once. `config.js` also validates `statuses` (`backlog`, `ready`, `waitingForHuman`) and `protectedBranches`: bad values are ignored with a warning shown once, and the defaults apply. It also validates `trailerKey` and exports `trailerKey(config)` (default `Kanban`). It exports `statusNames(config)` and `protectedBranches(config)`, the single source for the tracker status names and the protected branch list that every rule reads. |
| `core/gates/local-folders.js` | The `tidy-after-merge` piece's check: surveys the main folder, its linked worktrees and its initialised submodules with git, and prints what merged pull requests left behind. Reports only. |
| `core/gates/pr-size.js` | The `pr-size` piece's check (`node {core}/gates/pr-size.js`; `{core}` expands to this `core/` directory in a piece's `check`, and `runChecks` takes an `env` option). Counts added + deleted lines (`git diff --numstat`) from the merge base with the PR's base branch (`gh pr view --json baseRefName`, else the remote default branch) to HEAD, skipping binary files and the `prSize.exclude` globs. Over `prSize.limit` it fails, listing the 5 largest files; the `prSize.exceptionLabel` PR label (read with `gh pr view --json labels`; a `gh` failure means no exception) lets it pass. No base branch found passes. Settings arrive as `BEP_PR`, `BEP_PR_SIZE_LIMIT`, `BEP_PR_SIZE_EXCLUDE`, `BEP_PR_SIZE_LABEL`. |
| `core/hooks/run.js` | `runHook`: map events, dispatch, log, merge results, build the response. On `PreToolUse` a handler or adapter error returns `ask` (the guard could not check the call) instead of allowing. Shows config and piece-loading warnings once each (marker files in the state dir). Without `CLAUDE_PROJECT_DIR` the project root is `findProjectRoot(cwd)` (`core/state.js`): the outermost repository, climbing out of submodules. |
| `core/hooks/guidance.js` | Delivers piece text on events whose handler only runs checks: `session.started`, `task.closing`, `action.requested` and `push.requested` pieces at `SessionStart`, text-only pieces in a deny or block reason, and other handled events' text pieces as `PostToolUse` context. Capped and deduplicated by id. See `core/events.md`. |
| `core/hooks/core-adapter.js` | Built-in adapter: `SessionStart` to `session.started`; `Stop` to `task.closing`; `gh pr create` / `git push` to `pr.changed`; `PreToolUse` `git push` to `push.requested`, and every `PreToolUse` Bash or PowerShell command to `action.requested` (a line that cannot be parsed still raises it, with `parseError`). |
| `core/hooks/push-guard.js` | `push.requested`: resolves the branch being pushed and denies a push to, or deletion of, a protected branch, and a push when its PR has merged and none is open. The protected-branch check (globs, `--all`, `--mirror`, run-time targets) fails closed; the merged-PR check asks the human when `gh` fails or its output is unreadable. |
| `core/hooks/command-normalise.js` | `variants(tokens, prefixes)`: the readings of a parsed command that `human-only.js` matches prefixes against (see `core/events.md`, `askCommands`). |
| `core/hooks/human-only.js` | `action.requested`: denies `gh pr merge`, `gh workflow run`, `gh run rerun`, `gh api` to a `/dispatches` or `/pulls/N/merge` path, `gh api graphql` merge mutations, and the config `humanOnlyCommands` prefixes (matched on the parsed, unwrapped command's leading words, so quoted text is an argument and never matches); checks the commands inside substitutions; denies a command whose program is a variable (`computed`) and a `gh` or `git push` hidden in `eval`; fails closed. The reason names `humanOwner` (else "a human") and says to raise a human task. `config.js` validates the key and exports `humanOnlyCommands(config)`. It also returns `ask` for a command matching the config `askCommands` prefixes (same shape and matching as `humanOnlyCommands`, no defaults) once no human-only rule matched (and for `eval` / `Invoke-Expression` text that contains an ask prefix); both lists match the normal form from `core/hooks/command-normalise.js` (`npx`/`npm exec` unwrapped, `pwsh -File` reduced to the script's basename, `aws`/`cdk` options skipped); `run.js` maps `ask` to `permissionDecision: 'ask'`, and merges results deny over ask over allow. |
| `core/hooks/git-command.js` | `parseShell(command, cwd, {dialect})` / `shellCommands`: parses a Bash or PowerShell line (via `core/shell.js` `tokenize`) into `{program, sub, args, dir}` commands, normalising program names, seeing through wrappers (`env`, `sudo`, `bash -c`, `pwsh -Command`, `watch`, `find -exec`, ...), parsing the commands inside substitutions and tracking `cd` and `git -C`; reports `hidden` text (`eval`, `Invoke-Expression`) it cannot split and `computed` commands whose program is a variable. Shared by hooks that must know what the agent is about to run. |
| `core/hooks/handlers.js` | Default handler per event (`plan.drafted`, `task.closing`; others delegate below). The plan review posts its verdict on the Epic (findings as `[item] message`); the created comment id is logged as a `plan-comment` check, and a failed post is returned as a `systemMessage` on both the Stop and `plan.written` paths. |
| `core/hooks/dod.js` | Definition-of-Done gate: change detection, session scoping, per-package cache, branch rule, loop guard. |
| `core/hooks/agents.js`, `subagent-start.js`, `subagent-stop.js` | Running-subagent registry (`agents.json`) and the `SubagentStart`/`SubagentStop` entry scripts. |
| `core/hooks/session-start.js`, `session-audit.js` | `SessionStart` entry script and the `session.started` handler: per-repo audit (at most once per 24 h, `repo-audit.json`) and the `every: session` checks, never blocks; `auditAdvisory` feeds the `pr.changed` comment. |
| `core/hooks/session-files.js` | Per-session list of files edited (`session-files.json`): `sessionFiles(ctx)` is what the gate reads. The baseline also stores each repo's HEAD (`takeHeads`, `sessionHeads`), its remote-tracking tips (`takeRemotes`, `sessionRemotes`) and the session start time (`started`) for the commit trailer check. |
| `core/hooks/plan-approved.js` | `plan.approved`: moves plan tickets to `Ready`; runs the sync itself when the plan has no keys. |
| `core/hooks/plan-sync.js` | Shared Jira sync step (`syncPlanFile`) and `reviews.json` state (`syncedHash`), used by the plan review and `plan.approved`. |
| `core/hooks/pr-review.js` | `pr.changed`: re-run checks, review the diff (even when a check failed), post one comment. |
| `core/hooks/limits.js` | Default timeouts and deadline helper. |
| `core/loader/` | Parses pieces and selects them by event and changed paths. |
| `core/gates/` | Runs piece checks with per-check timeout and the run deadline. |
| `core/reviewer.js` | One `claude -p` run per review, structured output. |
| `core/jira/` | Small Jira REST client and credential lookup. |
| `core/state.js` | Atomic JSON state files (temp file plus rename), since hooks may run in parallel. |
| `core/log.js`, `log-summary.js`, `log-tag.js` | JSONL event log, its Markdown report, and the CLI that tags a logged block as a false or true positive (appends a `tag` line; the report joins tags to blocks by `ts`). |
| `adapters/aidlc/` | Optional adapter for the AI-DLC workflow (see its README). |
| `practices/` | The pieces: `definition-of-done/`, `work-breakdown/` (plus validator, schema, Jira sync). |

## Events

Eight neutral events (a subagent's stop raises `task.closing` scoped to that subagent, see [Subagents](#subagents)): `session.started`, `plan.drafted`, `plan.written`, `plan.approved`, `task.closing`, `pr.changed`, `push.requested`, `action.requested`; the AI-DLC adapter adds `work.scoped`. Adapters turn a hook payload into zero or more `{event, data}`; the core adapter always runs first, project adapters follow. An event with no registered handler just injects the matching pieces as context. Handlers can be overridden per event through `RunConfig.handlers`.

## Loader

Pieces are markdown files with YAML frontmatter (`id`, `events`, optional `paths`, `ignore`, `check`, `every`, `why`, `origin` and `source`), found recursively under each pack and profile directory. Malformed pieces fail loudly with the file name. Selection is by event, then by glob match against repo-relative changed files; a piece with no `paths` always matches, and `ignore` globs (picomatch `ignore`) remove files from both selection and the per-package file list, so deliberately failing eval fixtures never run the generic checks. `source: <path>[#<heading>]` makes the loader replace the piece's `body` with text read from a project file (a section, or the whole file minus frontmatter), followed by the piece's own text; it is resolved once in `loadPieces`, with one read per file per load, so event injection and the reviewer checklist both get it. A missing file or heading, or a path outside the project root, warns (stderr and a `systemMessage`) and keeps the own text. `why:` (one sentence: what goes wrong without the rule) and `origin:` (incident, ADR, ticket key or doc) are kept on the piece and never change its rendered text; `origin:` is not `source:`. A failing check's reason ends with `Why: <why>` when the piece has one (`whyLine` in `core/gates`, used by the gate and the DoD hook), and a piece with a `check` but no `why` warns through the same piece-warning path as a bad `source`. Pieces load lazily, once per run, so a no-change Stop costs nothing.

## Gates

`task.closing` scans the repo and its initialised submodules with a few cheap `git status` calls, fingerprints the state, and allows immediately when nothing changed. Otherwise it runs each matching piece's `check` (lint and typecheck by default, each skipped in a package without that npm script; the unit-test suites are `pr.changed` pieces, so Stop never runs `npm test`) in the nearest package directory, caches the passing diff hash (an unchanged diff is not re-checked), and blocks with the failing output tail. The branch rule blocks unpushed commits on `master`/`main`. The trailer rule blocks Stop while a commit made since the session baseline (`git log --no-merges <baseline HEAD>..HEAD`, one call per repo whose HEAD moved, from the per-repo `heads` stored with the session baseline) lacks a `<trailerKey>: <PROJECT>-<n>` trailer (`trailerKey` default `Kanban`); it lists short SHA and subject, skips merges, and fails open on a git error, a missing baseline or a subagent stop. The same checks re-run for a PR's files on `pr.changed`, followed by the `pr.changed` pieces that carry a check (unit tests).

**Session scoping.** When the session has tracked files (`sessionFiles(ctx)`, see below), the gate only considers changed files the session edited; unrelated dirty files and packages are ignored, and the branch rule only looks at repos holding a session file. With no tracked files (hook installed mid-session, no `session_id`) it falls back to every changed file. `pr.changed` never scopes: it uses the PR's full file list and its own `dod-pr.json`.

**Per-package cache.** In scoped mode a pass is cached per package and check in `.bep/dod.json` under `packages`: key `<package dir relative to the top repo>\0<piece id>` (a piece with no `paths` is the unit `.`), value the sha256 of that unit's changed-file contents plus the check. Only units whose hash changed run; passes are saved even when a sibling fails, failed or deadline-skipped units are never cached, and the map is capped at 200 entries. The cheap whole-tree fingerprint still short-circuits a repeat Stop (it also covers the session's file list). A SubagentStop gate keeps its own loop-guard and cache state in `.bep/dod-agent-<agentId>.json` (id reduced to filename-safe characters), so it never shares counters with the main agent or another subagent; the file is deleted as soon as that agent is no longer blocked (clean stop, escape, or no files). Stop's repo scan is made once in `runHook` and passed to the gate as `ctx.scans`.

**Stop versus PR check.** Stop (`task.closing`) is the fast, per-turn gate: session-scoped, lint and typecheck only, never `npm test`. The pull-request check (`pr.changed`) is the slow one: it re-runs the `task.closing` checks over the PR's full file list, then runs the `pr.changed` pieces that carry a check (unit tests), then the review. Both record a failure and block; a failing check does not stop the review from running.

Loop guards: consecutive identical blocks are counted per concern (Definition of Done, pending plans, PR); on the third while `stop_hook_active`, the gate allows and records an escalation naming `escalateTo`.

## Session files

`runHook` keeps `<state dir>/session-files.json`, keyed by the payload `session_id`. On PostToolUse `Write`/`Edit`/`MultiEdit` it records the absolute `file_path` (with `agent_id`/`agent_type` when the payload has them). At the session's first event (`SessionStart` when that hook is registered, else the first tool call) it snapshots the dirty paths across the repo and submodules; on Stop, paths dirty now but absent from that snapshot are added as `bash` files (formatters, `git mv`). Sessions expire after 7 days and each keeps at most 2000 files. `sessionFiles(ctx)` returns the paths, `sessionFileEntries(ctx)` adds attribution. Tracking itself never affects a hook decision; the Definition-of-Done gate reads `sessionFiles(ctx)` to scope its checks (see Gates). Without a `SessionStart` hook the snapshot is taken after the first tool ran, so a Bash change made by that very first call is not attributed.

## Subagents

`SubagentStart` adds the payload's `agent_id` to `<state dir>/agents.json` (per session); `SubagentStop` runs `task.closing` with `data.agentId`, so the gate checks only the files `session-files.json` attributes to that agent, and removes it from the registry unless the gate blocked it. On the main `Stop`, files last edited by a still-running subagent are split out: the gate blocks only on the agent's own files, and runs the checks on the subagent's files without caching or blocking. A failure there yields decision `deferred` (allow plus a `systemMessage`), logged as `deferred` and counted by `log-summary.js`. Agents with no stop event after 6 hours stop counting as running. Subagent tracking never changes the hook decision on a fault; it fails open like the rest.

## Plans

`plan.drafted` injects the work-breakdown piece and records the expected `plan.yaml` as pending. On `task.closing` a pending plan blocks until it exists and validates against `plan.schema.json`. A valid plan is synced to Jira (only when it changed since its last sync), reviewed, and the verdict posted on the epic. `plan.written` (PostToolUse `Write`/`Edit`/`MultiEdit` of a pending `plan.yaml`) runs the same validate, sync and review at once, so keys exist before approval; PostToolUse cannot block, so errors and must-fix findings come back as `additionalContext`, and the plan stays pending for the Stop backstop (which skips unchanged work). Every sync (Stop, `plan.written`, `plan.approved`) first checks the initiative (`core/hooks/initiative.js`): with per-repo Jira config (`--repo-config-dir <dir>`, reading `<dir>/NAME/config.json` `jira` blocks: `repo`, `project`, `active`, `branches` as branch to initiative), a plan whose `initiative` is not the active one, not mapped to the repo's current branch, and without `initiativeConfirmed: true`, is not synced; the model is told to ask the human (suggested `init-<slug>` plus the existing ones), and `plan.approved` escalates instead. Projects with no config are unchecked. `plan.approved` later moves the tickets to `Ready`; if the plan still has no Jira keys it validates and syncs the plan itself (the shared step, so an unchanged plan is not re-synced and the AI review is not run), then moves the tickets, and escalates only when the plan is invalid (with the validation errors, no sync) or the sync fails (with the error); tasks for the human owner go to a waiting state instead (labelled `human`, or the BEP_CONFIG `humanLabel`).

## Reviewer

`reviewer.js` spawns `claude -p` once per review: no tools, minimal context (a PR review also gets the repo's name and visibility, `unknown` when `gh repo view` fails, read as public), JSON-schema output of `{pass, findings[]}`, each finding `{severity, item, itemId, message}` with severities `must-fix`, `should-fix`, `note`; `item` is a human label and `itemId` is the checklist item's number (integer) or null when it has none. It sets `BEP_REVIEWER=1` for the child. **It fails closed**: timeout, spawn failure, a non-zero exit, an error result or malformed output all return `{ok: false, reason}`, which handlers turn into a block, never a pass. Results are stored per plan or PR by content hash: an unchanged artefact after a pass skips the reviewer; after a fail it re-blocks with the stored findings.

Blocking policy (`reviewWithConfirmation`, used by both plan and PR review): gate on the verdict and the must-fix checklist items only, never on finding counts or `item` text. A failure whose must-fix findings cover exactly one distinct `itemId` (a null `itemId` counts as its own item) is re-run once: it blocks only if the re-run also has a must-fix; a passing re-run allows with a note, and a re-run that errors keeps the original failure. Passes and failures on two or more items are not re-run. The event-log check carries `confirmation: {ran, verdict, firstRunItemIds, note}` when that path was taken.

The PR reviewer also reads the PR description (`gh pr view --json body`) as a separate artifact; checklist item 9 flags a description with no **How to review** section or no statement of what ran only locally. The `pr-description` piece (`push.requested`) tells the agent what to write.

## Work scope

`work.scoped` (raised by the AI-DLC adapter after an intent create or repo-set change) runs `core/hooks/work-scope.js`: submodule names come from `.gitmodules` at runtime, and a description naming one that is not among the intent's repos injects an advisory `additionalContext` to confirm the repo with the human. It never blocks. See `core/events.md`.

## Adapters

An adapter is an ES module exporting `mapEvents(hookType, payload, opts)` that returns `[{event, data}]`. Load with `--adapter <module>`. It may keep its own state file under the project directory. An adapter that throws is logged and the run allows.

## Log

One JSONL line per handled event: `ts`, `event`, `repo`, `checks`, `decision` (`allow`, `block`, `deferred` or `ask`), `durationMs`, and optionally `contextChars` (characters of text the event injected as context; absent when none), `tokens`, `costUsd`, `escalation`. Escalations are how every fail-open path and loop-guard give-up stay visible. A log write failure only warns. Hook state files (pending plans, review results, DoD cache) sit beside the log. Read-modify-write updates of the shared `agents.json` and `session-files.json` take a short mkdir lock (`<file>.lock`, stale after 5 s, wait capped at 2 s) so parallel subagent hooks lose no update; if the lock cannot be taken the update proceeds unlocked with a stderr note.

## Evals

`evals/` holds end-to-end cases (`evals/<case>.md`: title, `**Targets:**`, optional `**Config:**`, Fixture, Prompt, Expected behaviour, Fails if, and optionally a `## Script` section or `**Live only:**` line) and fixture repos (`evals/fixtures/`). `evals/runner/` (`case.js` parser, `workdir.js` guard that refuses a work dir inside the repo, the cases' git repo, or under a `.git` or `CLAUDE.md`, `settings.js` hook registration, `run.js` builds the fixture and runs the scripted default or, with `--live`, `claude -p`, `script.js` parses a case's `## Script` and runs each step through the registered hooks, `summarise.js` prints a transcript for hand grading) has no dependencies beyond Node. Run with `npm run eval -- <case|all>`: scripted mode (the default) replays each case's `## Script` through the real hooks with no model, costs nothing, and runs in `npm test` and CI. Cases marked `**Live only:**` have no Script and are skipped there. Only `--live` runs a real `claude -p` and uses the Claude subscription allowance, capped by `EVAL_BUDGET_USD` (0.50) per case and `EVAL_TOTAL_BUDGET_USD` (5) in total; it is never run by `npm test` or CI. Details in [evals/README.md](evals/README.md).

## Operational notes

- Fail-open for infrastructure, fail-closed for the reviewer: see README, Failure behavior. What is not caught, and every fail-open path, is listed in [docs/known-issues.md](docs/known-issues.md), which owns those limits.
- Hook state is anchored to `CLAUDE_PROJECT_DIR`; delete the state directory to reset caches and loop guards.
- `npm test` and `npm run lint` run in CI on every push and pull request. The scripted evals run inside `npm test` and are free. `test:jira`, `test:reviewer` and `eval -- --live` need live credentials or spend the subscription allowance and are not part of CI.
- Test fixtures for the AI-DLC adapter are in `test/fixtures/aidlc/`.
