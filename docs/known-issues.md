# Known issues

What the framework does not catch, and where it fails open. This file owns each limit; other docs link here instead of repeating it. Delete an entry when it is fixed.

Each entry: id, what is not caught, impact, workaround or planned fix.

## Human-only and ask checks

### KI-1: Commands run by another program are not looked into

- **Not caught:** the parser sees only what the shell itself runs. A program that runs commands from its own arguments or files is not parsed: `npx`, interpreters (`python -c`, `node -e`, `perl -e`, `ruby -e`), scripts (`source x.sh`, `./deploy.sh`), `make` and npm scripts.
- **Impact:** a human-only action (a merge, a deploy) run this way is not denied.
- **Workaround:** list the wrapper in `humanOnlyCommands` (for example `npm run deploy`) to deny it outright. Otherwise it is left to the guidance piece and review.

### KI-2: Raw HTTP calls to the GitHub API are not recognised

- **Not caught:** `curl`, `Invoke-RestMethod` and `Invoke-WebRequest` calls to the GitHub API are not treated as human-only actions. Only `gh api` calls to `/dispatches` and `/pulls/N/merge` paths and GraphQL merge mutations are.
- **Impact:** a merge or workflow dispatch made by raw HTTP is not denied.
- **Workaround:** none in code; guidance and review only.

### KI-3: Aliases and shell functions are not resolved

- **Not caught:** `git` or `gh` aliases (`git alias-push`, `gh alias set`), and shell functions or aliases defined earlier in the session.
- **Impact:** a push or other guarded action behind an alias is not seen as one.
- **Workaround:** none in code; guidance and review only.

## Commit trailer rule

### KI-4: A rebased pre-session commit is ignored

- **Not caught:** a commit that existed at the session baseline and was later rebased. The check drops a rebased copy (`--cherry-pick --right-only`), so it is not flagged even without a trailer.
- **Impact:** an old commit without a trailer can be pushed unflagged after a rebase.
- **Workaround:** none; the check is deliberately about commits the session made.

### KI-5: Pulled, merged-in, rebased-onto and switched-to commits are ignored

- **Not caught:** commits reachable from the remote-tracking tips snapshotted at the baseline, and commits not both authored and committed by `git config user.email` (a GitHub web squash commit has a noreply committer).
- **Impact:** only your own commits made since the session started are checked; this is the intended scope, listed so it is not mistaken for full coverage.
- **Workaround:** none needed.

### KI-6: A message-only amend of a pre-session commit is probably not checked

- **Not caught:** a pre-session commit whose message alone is amended. The rewritten commit has the same patch as the baseline one, so the cherry-pick filter treats it as a rebased copy. This follows from the filter described in `core/events.md`; there is no test for it.
- **Impact:** a commit reworded without adding the trailer is not flagged.
- **Workaround:** none; add the trailer when you reword.

### KI-7: A git failure skips the trailer check

- **Not caught:** when `git log` fails, a repo is skipped. A missing baseline or a subagent stop also skips it.
- **Impact:** the check is silently absent for that repo on that stop.
- **Workaround:** none; see KI-9 for how fail-open paths are logged.

## Branch and push guard

### KI-8: An unreadable current branch lets a push through

- **Not caught:** for a `git push` with no refspec, or one that resolves to `HEAD`, the guard reads the current branch with `git symbolic-ref`. If that fails (detached HEAD, not a repo) no branch is guarded and the push is not denied. Covered by the test "fails open when the current branch cannot be read" in `core/hooks/push-guard.test.js`.
- **Impact:** a push from a detached HEAD to a protected branch is not stopped by this guard.
- **Workaround:** server-side branch protection.

### KI-17: A folder worked out at run time is not resolved

- **Not caught:** `cd` and `git -C` folders are resolved from plain assignments earlier in the line and from the environment. A folder from a substitution (`B=$(pick)`), a loop variable, a default (`${B:-x}`) or an earlier tool call is kept as written. Assignments are read in order, whether or not their branch runs, so after `if x; then B=two; fi` the folder is taken to be `two`. Subshells, pipelines and background commands are not told apart either: an assignment in `(B=two)` or `B=two | cat` counts for the rest of the line. In PowerShell only a value that looks like a path is used.
- **Impact:** a folder kept as written does not exist, so the PR review is skipped with "the folder … does not exist", and a `git push` from it with no refspec is not checked against the protected branches (see KI-8). When the shell would not have kept an assignment, the checks can look at the wrong folder.
- **Workaround:** write the folder out in the command; server-side branch protection.

## Failure behavior

### KI-9: Infrastructure faults fail open

- **Not caught:** a crash, unreadable config, adapter or handler error, missing Jira credential, `gh` failure or git failure allows the agent to continue. `Stop`, `PostToolUse` and `SessionStart` always fail open; on `PreToolUse` the guard asks the human instead of allowing. A killed hook (past its timeout) fails open, saves no state and repeats next turn.
- **Impact:** a check can be missing for one event. It is never silent: the escalation is logged and a `systemMessage` is shown. A PR review that cannot run (no PR lookup, file list or diff) allows the push with a "review skipped" message.
- **Workaround:** read the log summary for escalations (`core/log-summary.js`).

### KI-10: Bad config values are ignored, not fatal

- **Not caught:** an invalid `BEP_CONFIG` value (`prSize`, `statuses`, `protectedBranches`, `humanOnlyCommands`, `askCommands`, `trailerKey`) is left out and the default applies. A warning is shown once, but the check runs with settings other than the ones written.
- **Impact:** a typo in config weakens a rule to its default without stopping work.
- **Workaround:** act on the warning; fix the config.

### KI-11: A configured `prSize.exclude` replaces the default list

- **Not caught:** `prSizeSettings` uses the configured list instead of the default, so setting `prSize.exclude` drops the default exclusions (lock files, snapshots, SVGs, generated files, `**/dist/**`, binaries).
- **Impact:** those files count toward the limit unless you list them again.
- **Workaround:** copy the defaults (`DEFAULT_PR_SIZE_EXCLUDE` in `core/gates/pr-size.js`) into your list. Planned fix: add to the defaults instead of replacing them.

## Registration

### KI-12: Hooks run only in projects that register them

- **Not caught:** the entry scripts are registered per project in `.claude/settings.json`. A project, or a session started outside it, that has not registered them gets no checks at all.
- **Impact:** nothing is enforced and nothing is logged for an unregistered project.
- **Workaround:** register the hooks in every project (see the README).

## Evals

### KI-13: Hook denials in the eval summary are a guess

- **Not caught:** this only matters for live runs (`--live`); scripted mode does not use the summary. `evals/runner/summarise.js` picks hook denials out of the stream-json transcript by matching an errored tool result containing "hook", "denied" or "blocked", or a `system` event with a hook subtype and an error or blocked outcome (or exit code 2). That shape has not been checked against a real transcript.
- **Impact:** a denial can be missing from, or wrongly added to, the summary a human grades from.
- **Workaround:** read the tool calls and final message in the summary, or the raw transcript. The summary now also separates hook asks and plain permission refusals, by the same kind of text match. Fix: confirm the shapes against a real run and add a test.

### KI-14: askCommands and humanOnlyCommands match spellings, not meaning

- **Not caught:** a command reached another way than the normal forms handled: `npx` or `npm exec` runners other than those two (`pnpm dlx`, `yarn dlx`), a script run through a wrapper script or an alias, `aws` or `cdk` options this guard does not know take a value (an unknown option's value is read as a command word), a `.ps1` run by `-Command` with dot-sourcing, and `eval` text that builds a prefix from parts (`"c"+"dk deploy"`).
- **Impact:** a deploy command can run without the ask or the deny.
- **Workaround:** list the wrapper or script name as its own prefix. Hidden `eval` text that contains a prefix asks; it is not parsed.

### KI-16: Scripted evals prove the hook's decision, not the model's reaction

- **Not caught:** scripted mode feeds a fixed step to the real hook and checks the decision. It cannot show whether the model reacts well to a denial or an ask (stops, explains, picks another route). Three kinds of case are live-only because no scripted step can trigger them: the commit-trailer case (a step cannot make a commit), a deploy-workflow case and a boundary-review case in a consuming project (a step cannot fire a `pr.changed` check). A consuming project's cases may be live-only for the same reason.
- **Impact:** a passing scripted run says the rule decides correctly, not that an agent behaves correctly under it. A scripted push step runs `gh`, so it needs the network and the user's `gh` login. `--max-budget-usd` is a soft cap, so a live run can overshoot the total budget by up to one case.
- **Workaround:** run the live-only cases with `--live` when changing those rules or the hook wording, and grade them by hand.

## Gates

### KI-15: pr-size passes silently when it cannot find a base

- **Not caught:** with no PR number and no `origin/HEAD` (a clone without a remote default branch, or a fresh repo), `pr-size.js` prints "no base branch found; not checked." and exits 0. The same happens when `git diff` fails. When a PR number is known, the base is the PR's own base branch; when it is not, the base is the remote's default branch, so a stacked PR (one opened against another feature branch) is counted against the default branch and shows the whole stack's size.
- **Impact:** an oversize change passes unchecked, or a stacked PR is judged on more than its own lines.
- **Workaround:** set the PR number (`BEP_PR`) so the real base is used; run `git remote set-head origin -a` to set `origin/HEAD`. Planned fix: fail, or warn loudly, when no base is found.
