# Instructions for agents that change this repository

GitHub does not run the tests. A merge to `master` deploys to production. You are the only check before that.

## Before you open or update a pull request

1. Merge the latest target branch into your branch.
2. Run `npm ci` if `package-lock.json` changed or `node_modules` is missing.
3. Run `npm run typecheck`.
4. Run `npm test`. It takes 1 to 2 minutes.
5. Write the result of both commands in the pull request: how many tests passed and how many failed.

## Rules

- Do not ask for a merge while a test fails or the type check reports an error.
- If you cannot run a command, say so in the pull request and give the reason. Do not write that it passed.
- Do not delete, skip or weaken a test to make the run pass.
- Before a merge from `dev` to `master`, run both commands again on the latest `dev`.
