---
id: typecheck
events: [task.closing]
paths: ["**/*.{ts,js}"]
ignore: ["**/evals/fixtures/**"]
check: npm run typecheck
why: "Type errors left in place surface later as runtime failures or a failed build."
origin: BEP-101
---
Changed code type-checks before work is called done. Typecheck runs at the end of every turn (`task.closing`), beside lint, in each package the session touched.

- Fix type errors at the cause; do not cast to `any` or suppress them to get past the check.
- Run the `typecheck` script of each package you touched.
- A package with no `typecheck` script is skipped and reported, never blocked.
