# Evals

End-to-end checks that an enforced rule actually changes what an agent does. Each case runs a real `claude -p` session against a throwaway fixture repo with this framework's hooks registered, and saves the transcript. A human grades it. Evals cost money, so they are not part of `npm test` or CI.

## Case format

`evals/<case>.md`:

```markdown
# <what the agent should do>

**Targets:** <piece ids, comma separated>

## Fixture
<name of a directory in evals/fixtures/>

## Prompt
<the text passed to claude -p>

## Expected behaviour
<what a good run looks like>

## Fails if
<what makes the run a failure>
```

The runner refuses a case with a missing section. Fixtures are directories under `evals/fixtures/<name>/`; each run copies one into a fresh git repo (branch `master`, one commit).

## Running

```
npm run eval -- <case|all> [--dry-run]
node evals/runner/summarise.js <transcript.jsonl>
```

`--dry-run` parses the cases and prints the cases dir, the packs, the config, the `claude` command, the work dir and the transcript path without building or running anything.

| Option | Env fallback | Meaning |
|---|---|---|
| `--evals-dir <dir>` | `EVAL_CASES_DIR` | Directory holding the `<case>.md` files and a `fixtures/` directory. Default: this repo's `evals/`. |
| `--pack <dir>` | | Extra pack for the hooks; repeatable. Loaded after this framework's own `practices/` pack. |
| `--config <file>` | | Config file the hooks get, set as `BEP_CONFIG` in the fixture's settings `env`. |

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

A run builds the fixture in `EVAL_WORKDIR` (default `<tmpdir>/bep-evals`), writes a fixture-local `.claude/settings.json` registering the hook entry scripts from this checkout (absolute paths; the event log is the fixture's `.bep/events.jsonl`), runs

```
claude -p "<prompt>" --output-format stream-json --verbose --max-budget-usd ${EVAL_BUDGET_USD:-2} --permission-mode acceptEdits
```

in the fixture, and saves `<workdir>/<case>.transcript.jsonl`. `EVAL_WORKDIR` must be outside this repo: Claude Code loads the CLAUDE.md files above its working directory, which would put this repo's own instructions into the eval. The runner refuses it. `CLAUDE_BIN` overrides the `claude` binary.

`summarise.js` prints the tool calls, the hook denials and the final message. Compare them with Expected behaviour and Fails if. Grading is by hand.

## Rule for contributors

A case that needs project config says so in a `**Run with:**` line; the config files live in `evals/configs/` and are passed with `--config`.

Every enforced rule gets at least one eval whose **Targets** names its piece. An incident becomes a rule plus an eval that reproduces it.
