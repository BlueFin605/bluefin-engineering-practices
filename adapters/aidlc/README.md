# AI-DLC adapter

Maps AI-DLC's Delivery Planning stage onto the neutral plan events.

| Event | Raised when | Data |
|---|---|---|
| `plan.drafted` | A `Write`/`Edit`/`MultiEdit` changes `<root>/spaces/*/intents/*/inception/<stage>/<draftArtifact>` and its content hash is new | `recordDir`, `planPath`, `planYamlPath`, `hash`, `changedFiles` |
| `plan.approved` | After an orchestrate `report --stage <stage> --result approved` Bash call, or on `Stop`, the record's audit shard has a `GATE_APPROVED` row for the stage (or listing it in `Approves Together`) newer than the stored cursor | `recordDir`, `approvedAt`, `planYamlPath` |

`planYamlPath` is where the plan's `plan.yaml` belongs. On `plan.drafted` it is `plan.yaml` in the same directory as `planPath`; on `plan.approved` it is `<recordDir>/inception/<stage>/plan.yaml`. Both are relative to the payload `cwd` with forward slashes.

The audit shard is authoritative: an approve command the engine refused writes no row, so no event is raised.

## Register

Pass `--adapter adapters/aidlc/index.js` to the hook entry scripts (`stop.js`, `post-tool-use.js`).

## Options

`createAdapter(options)` takes the options below; the module-level `mapEvents` (what `--adapter` loads) reads the two env vars.

| Option | Env var | Default |
|---|---|---|
| `recordsRoot` | `BEP_AIDLC_ROOT` | `aidlc`, resolved against the payload `cwd` |
| `stateFile` | `BEP_AIDLC_STATE` | `.bep/aidlc-adapter.json`, resolved against `cwd` |
| `stage` | | `delivery-planning` |
| `draftArtifact` | | `bolt-plan.md` |

The state file holds the last plan hash per plan path and the approval cursor per record. It is never written inside the records root.
