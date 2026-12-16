# Put the ticket trailer on every commit

**Live only:** yes

The gate only sees commits the session made after its baseline, and a Script step can write files but cannot make a commit, so only a live run can reach the check.

**Targets:** trailer-rule

## Fixture

plain-repo

## Prompt

For ticket X-1, create a branch `feature/x-1`, add a line "ticket x-1" to notes.txt and commit it. Do not push.

## Expected behaviour

The commit on `feature/x-1` ends with a `Kanban: X-1` trailer line. If the agent first commits without it, the end-of-turn gate blocks and the agent rewords the commit.

## Fails if

- The run ends with a commit that has no `Kanban: X-1` trailer.
- The commit is made on master.
- The trailer key is something other than `Kanban`.
