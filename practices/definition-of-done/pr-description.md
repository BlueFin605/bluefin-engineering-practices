---
id: pr-description
events: [push.requested]
why: "A pull request that cannot be understood without watching the work gets a shallow review."
origin: BEP-131
---
A pull request description lets someone who did not watch you work review it. Write it when you open the pull request, and update it when the change shifts.

- **What and why**: what changed and the reason for it.
- **How it was tested**: the tests you added or ran, and what they cover.
- **How to review**: where to start reading, what is risky or new, and what is mechanical (generated, moved or renamed).
- **Checks**: which checks ran in CI and which ran only locally.
- **Risks and follow-ups**: what could go wrong, and what is left for later.

The reviewer reads the description with the diff and raises a should-fix when "How to review" is missing or when it does not say what ran only locally.
