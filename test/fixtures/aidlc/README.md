# AI-DLC adapter fixtures

- `hooks/*.json`: Claude Code hook payloads. `__CWD__` is replaced with the test's temp project directory.
- `shards/<intent-dir>/*.md`: audit shards in the real block format. Tests copy each into a temp workspace at
  `aidlc/spaces/default/intents/<intent-dir>/audit/` (stored here under another name so they are plainly test data, not a live audit trail).

The payload shapes, command forms and audit block format come from a real AI-DLC 2.11.5 run. That run never reached
Delivery Planning, so the delivery-planning fixtures are the real payloads with the stage slug and path substituted
(the `intent-capture` and `requirements-analysis` rows keep their real shapes). The `Approves Together` row is
synthetic, built to the documented format. Names, paths and ids are placeholders.

`hooks/bash-intent-create.json` and `bash-intent-set-repos.json` carry the command forms of `intent create` and `intent set-repos`;
the tests write the `intents.json` row and `project-description.json` those commands produce (`repos`, `dirName`, a description string).
