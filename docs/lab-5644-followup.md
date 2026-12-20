Follow-up after building a real project with swamp. This is a correction, plus a much narrower ask.

**Corrections to my earlier comments.** Some commands and syntax I gave don't exist. Please disregard them:
- `swamp trigger signal` / `swamp trigger watch`
- `swamp audit --opencode-session` and the `x-opencode-session-id` header
- `.swamp/workflows/…` paths and `action: query` / `action: export` steps. Workflows are `workflows/workflow-<name>.yaml` with behavior-method, assert and guard steps.

**Mostly superseded.** The "nightly / multi-repo" rows are now covered natively:
- `trigger.schedule` (timezone and `catchUp`), run by `swamp serve`;
- `swamp workflow schedule pause|resume`;
- fan-out jobs;
- serve federation and workspaces.

None of those needs an external orchestrator like Hermes.

**What's still useful: a short skill section on driving swamp from an outside agent or scheduler.** These are lessons from a real repo:
1. Treat a failed run as a decision, not a transient error. With a cost or rate guard as job 0 (assert `decision != "block"`), a blocked run fails with only the preflight executed. Agents should stop there, not retry.
2. Steps must be idempotent: agents and schedulers retry. Keep side-effecting flows (for example credential rotation) out of blind retries, and give them their own retry-and-rollback.
3. Use `swamp workflow run <name> --json` and read `status`. Put a metering or cleanup job last with `dependsOn … condition: always`.
4. Mock by default, real calls only when explicitly enabled per environment.
5. Common authoring pitfalls an agent hits:
   - the `workflow-<name>.yaml` file name is required;
   - the valid `dependsOn` conditions are `always|succeeded|failed|completed|skipped|and|or|not`;
   - `.strict()` empty method schemas break, because global args are merged into method args;
   - run `swamp workflow validate` before running.

Worked example, with 4 scheduled and cost-guarded AWS workflows: https://github.com/ogormans-deptstack/swamp-club-scenarios. See `docs/operations.md`.

I'm happy to send the section as a PR if contributions open up.
