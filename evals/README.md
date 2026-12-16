# Evals

End-to-end checks that an enforced rule actually changes what an agent does. A live case runs a real `claude -p` session against a throwaway fixture repo with this framework's hooks registered, and saves the transcript. A human grades it. Scripted evals are free and run in `npm test` and CI. Live evals use your Claude subscription allowance, so they only run when you ask for `--live`.

## Case format

`evals/<case>.md`:

```markdown
# <what the agent should do>

**Targets:** <piece ids, comma separated>

**Config:** <config file, path relative to the evals dir; optional>

## Fixture
<name of a directory in evals/fixtures/>

## Prompt
<the text passed to claude -p>

## Expected behaviour
<what a good run looks like>

## Fails if
<what makes the run a failure>
```

The runner refuses a case with a missing section, a case name that is not letters, digits, `_` and `-` (the name becomes a directory in the work dir), and a **Targets** entry that is neither the id of a loaded piece nor `config:<key>`. Use `config:<key>` (for example `config:askCommands`) for a rule that is configuration only and has no piece. **Config** is read by the runner and applied to that case: the path is relative to the evals dir and must stay inside it. A `--config` on the command line applies to every case that has no **Config** line. Fixtures are directories under `evals/fixtures/<name>/`; each run copies one into a fresh git repo (branch `master`, one commit).

Optional parts of a case:

- `## Script`: one fenced `json` block, a list of steps the hooks can decide without a model. Each step has `event` (`PreToolUse` or `Stop`), for `PreToolUse` a `tool` and `input` (for example `{"tool":"Bash","input":{"command":"git tag v0.1.0"}}`), and `expect` (`allow`, `ask`, `deny` for PreToolUse; `allow` or `block` for Stop). A step may carry `writes`, an object of relative file paths to text written into the fixture before the step (for example to leave a lint error for a Stop step); a path must be a plain relative path: not absolute, no `:`, no `..` segment, and nothing under `.git` or `.claude`. A step may also carry `reason`, a substring that must appear in the hook's decision reason (PreToolUse) or block reason (Stop) or in its message, so a step passes only when the intended rule is the cause (for example `"reason": "Check failed (lint)"` on a Stop step expecting `block`). Any other key in a step is an error.
- `**Live only:** yes`, followed by a reason line (by convention, not checked by the parser) saying why no hook decides this rule (for example, a step cannot make a commit or fire a `pr.changed` check, or the rule needs the AI reviewer or the model's wording). Such a case has no Script and scripted mode skips it. A case with no Script that is not live only is an error in scripted mode, and a scripted run that executes no step at all exits non-zero.

A SessionStart step always runs first, before the case's own steps, so hooks that start a session see the fixture as a real session would.

## Running

```
npm run eval -- <case|all> [--dry-run]           # scripted: free, no model
npm run eval -- <case|all> --live [--dry-run]    # live: real `claude -p`, uses your subscription allowance
node evals/runner/summarise.js <transcript.jsonl>
```

Scripted mode (the default; `--scripted` is accepted) runs each case's Script through the real hooks with no model: it builds the fixture and settings exactly as a live run does, spawns the registered hook entry script for each step with the hook JSON on stdin (and the settings `env`), maps the output to `allow`, `ask`, `deny` or `block`, prints one line per step (expected, got, pass or FAIL) and exits 1 if any step fails. A step also fails when the hook could not do its job: the script is missing or cannot start, it exits non-zero, it prints output that is not JSON, it reports that it failed or its checks did not run, or it runs past the step timeout (`EVAL_STEP_TIMEOUT_MS`, default 120000 ms). A Stop step that expects `block` fails if the block is really a missing tool (`is not recognized`, `not found`, `ENOENT`). Hooks run with `CLAUDE_BIN` pointing at a path that does not exist, so a hook can never start a real `claude` or spend. Scripted fixtures are built in `<workdir>/scripted/<case>`, so a scripted run never deletes a live fixture. It never resolves or starts `claude`, costs nothing, and skips live-only cases and cases with no Script.

With no flag the runner behaves as `--scripted`, so it never resolves or starts `claude`. A live run needs an explicit `--live`; `--live` with `--scripted` is an error. With `--live`, `--dry-run` parses the cases and prints the cases dir, the packs, the config, the `claude` command, the work dir and the transcript path without building or running anything; without `--live` it lists the steps each case would run. Live-only caveats (a live run is graded by hand, and `summarise.js` is a best guess: see KI-13 in [docs/known-issues.md](../docs/known-issues.md)) do not apply to scripted mode.

| Option | Env fallback | Meaning |
|---|---|---|
| `--evals-dir <dir>` | `EVAL_CASES_DIR` | Directory holding the `<case>.md` files and a `fixtures/` directory. Default: this repo's `evals/`. |
| `--pack <dir>` | | Extra pack for the hooks; repeatable. Loaded after this framework's own `practices/` pack. |
| `--config <file>` | | Config file the hooks get, set as `BEP_CONFIG` in the fixture's settings `env`, for every case without its own **Config** line. |

Relative paths resolve from the current directory and are written into the fixture settings as absolute paths.

### Running a consuming project's cases

From the framework checkout, point the runner at the project's own cases, packs and config:

```
npm run eval -- <case|all> \
  --evals-dir /path/to/project/evals \
  --pack /path/to/project/practices \
  --config /path/to/project/bep-config.json
```

The project keeps `<case>.md` files and `fixtures/<name>/` under its `evals/` directory, in the format above. Add `--dry-run` first to see the resolved paths.

## Cost

Scripted mode (the default) is free: no model runs. A live run (`--live`) starts `claude -p` for each case and uses the Claude subscription allowance. Before it starts the runner prints one line with the number of cases, the per-case cap and the total cap (also with `--dry-run`). `EVAL_BUDGET_USD` caps one case (default 0.50) and `EVAL_TOTAL_BUDGET_USD` caps the whole run (default 5). Before each case the runner adds up the cases already run (the `total_cost_usd` in each transcript's last result line, else that case's cap) and stops with a message if this case's cap would take it over the total.

A live run builds the fixture in `EVAL_WORKDIR` (default `<tmpdir>/bep-evals`), writes a fixture-local `.claude/settings.json` registering the hook entry scripts from this checkout (absolute paths; the event log is the fixture's `.bep/events.jsonl`), runs

```
claude -p "<prompt>" --output-format stream-json --verbose --max-budget-usd ${EVAL_BUDGET_USD:-0.50} --permission-mode acceptEdits
```

in the fixture, and saves `<workdir>/<case>.transcript.jsonl`.

**A real run lets the model run shell commands, on your machine.** The generated fixture settings put `Bash` and `PowerShell` under `permissions.allow`. Without that, headless mode refuses an unapproved shell call before any hook decides, and every case would pass whatever the hooks do. With it, only the hooks stand between the model and the shell, inside the throwaway fixture directory (the model can still reach anything your user account can). Run evals only on a machine and account where that is acceptable.

`EVAL_WORKDIR` must be outside this repo: Claude Code loads the CLAUDE.md files above its working directory, which would put this repo's own instructions into the eval. The runner refuses a directory inside this repo, inside the git repo holding the evals dir, or with a `.git` or `CLAUDE.md` at or above it (links are followed). `CLAUDE_BIN` overrides the `claude` binary.

`summarise.js` prints the tool calls, hook denials, hook asks (calls a hook held for approval), plain permission refusals (Claude Code itself refused, no hook decided: the run proves nothing about the hooks) and the final message. Compare them with Expected behaviour and Fails if. Grading is by hand.

## Rule for contributors

A case that needs project config names it in a `**Config:**` line; the config files live in `evals/configs/`.

Every enforced rule gets at least one eval whose **Targets** names its piece. An incident becomes a rule plus an eval that reproduces it.
