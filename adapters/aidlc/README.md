# AI-DLC adapter

Maps AI-DLC's Delivery Planning stage onto the neutral plan events.

| Event | Raised when | Data |
|---|---|---|
| `plan.drafted` | A `Write`/`Edit`/`MultiEdit` changes `<root>/spaces/*/intents/*/inception/<stage>/<draftArtifact>` and its content hash is new | `recordDir`, `planPath`, `planYamlPath`, `hash`, `changedFiles` |
| `plan.approved` | After an orchestrate `report --stage <stage> --result approved` Bash call, or on `Stop`, the record's audit shard has a `GATE_APPROVED` row for the stage (or listing it in `Approves Together`) newer than the stored cursor | `recordDir`, `approvedAt`, `planYamlPath` |
| `work.scoped` | After an `aidlc intent create`, `set-repos`, `add-repo` or `remove-repo` Bash call, the record's `repos` in `intents.json` differ from the stored cursor (a record not seen before emits only if its `project-description.json` is under 10 minutes old) | `recordDir`, `repos`, `description` |

`planYamlPath` is where the plan's `plan.yaml` belongs. On `plan.drafted` it is `plan.yaml` in the same directory as `planPath`; on `plan.approved` it is `<recordDir>/inception/<stage>/plan.yaml`. Both are relative to the project directory (see `projectDir` below) with forward slashes.

The audit shard is authoritative: an approve command the engine refused writes no row, so no event is raised.

A record with no cursor (first run, deleted state file, another project directory) is seeded with its newest approval and raises nothing, so old approvals are never replayed. The one exception: right after a matching approve command, an approval from the last 10 minutes is still raised.

## Register

Pass `--adapter adapters/aidlc/index.js` to the hook entry scripts (`stop.js`, `post-tool-use.js`).

## Options

`createAdapter(options)` takes the options below; the module-level `mapEvents` (what `--adapter` loads) reads the env vars.

The project directory anchors the records root, the state file and event paths, so a `cd` into a submodule does not move them. It is `projectDir`, else the `projectDir` the hook runner passes (`CLAUDE_PROJECT_DIR`), else the payload `cwd`.

| Option | Env var | Default |
|---|---|---|
| `projectDir` | `CLAUDE_PROJECT_DIR` | the runner's project dir, else the payload `cwd` |
| `recordsRoot` | `BEP_AIDLC_ROOT` | `aidlc`, resolved against the project dir |
| `stateFile` | `BEP_AIDLC_STATE` | `.bep/aidlc-adapter.json`, resolved against the project dir |
| `stage` | | `delivery-planning` |
| `draftArtifact` | | `bolt-plan.md` |

The state file holds the last plan hash per plan path and the approval cursor per record. It is never written inside the records root, and is replaced atomically (temp file and rename).
