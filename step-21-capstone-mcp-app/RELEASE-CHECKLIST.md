# Release checklist: Stockroom Inventory (step 21)

Run this for every production release. CI/CD (`.github/workflows/step-21.yml`)
does the mechanical parts. This list holds the parts a person must check.
Record each release in section 7 and in NOTES.md.

| Environment | Worker | Sign-in DB (D1) | Neon branch | Deploy |
|---|---|---|---|---|
| Local | `wrangler dev` | local copy of staging's | `staging` (`.dev.vars`) | `npm run dev` |
| Staging | `learn-mcp-step-21` | `learn-mcp-step-21-auth` | `staging` | `npm run deploy:staging`, or CI on a push to `main` |
| Production | `learn-mcp-step-21-production` | `learn-mcp-step-21-auth-production` | `production` (`.dev.vars.prod`) | `npm run deploy:production`, or CI after you approve the `production` environment |

## 1. Before you merge

- [ ] `npm run typecheck` passes
- [ ] `npm run check:architecture` passes
- [ ] The **database suites pass locally** against the staging branch. CI
      skips them, because it has no connection string. Run in groups (a full
      run takes about 25 minutes):
      `npx vitest run test/tenancy test/inventory.test.ts test/imports.test.ts test/po-clock.test.ts`, then
      `npx vitest run test/untrusted.test.ts test/confirmations.test.ts test/role-check.test.ts test/audit.test.ts`, then the rest with `npm test`
- [ ] No secrets in the diff (`.dev.vars.example` holds placeholders only)
- [ ] If a tool's name, description or schema changed: update the snapshot on
      purpose (`npx vitest run test/tool-contract.test.ts -u`), and re-run the eval
- [ ] You read the diff yourself in GitHub Desktop

## 2. Migrations (by hand, before the code that needs them)

CI never runs Neon migrations, because it holds no owner connection string.
Migrations are **additive only** (new tables, columns or policies), so the old
code keeps working on the new schema, and a code rollback never needs a
schema rollback.

- [ ] Staging: `npm run db:status`, then `npm run db:migrate:all`
- [ ] Production: `npm run db:migrate:all:prod`. **Pending today: migration
      0006** (`company_playbook`, `imports`, `stock_movements.import_id`).
      Production needs it before step 21's first production deploy.
- [ ] D1 sign-in migrations run in CI before each deploy. By hand:
      `npx wrangler d1 migrations apply learn-mcp-step-21-auth --remote` (add
      `-production` to the name and `--env production` for production)

## 3. Version

- [ ] Bump `version` in `package.json` and in `new McpServer({ version })` in
      `src/index.ts` (now `0.21.0`): MAJOR for a removed or renamed tool or an
      output-schema change, MINOR for a new tool or widget, PATCH for a fix
- [ ] Note what changed for users in section 7

## 4. Staging, then production

- [ ] Merge to `main` and push in GitHub Desktop. CI runs tests, deploys
      staging (D1 migrations, deploy, smoke test: `POST /mcp` answers 401), then
      the eval gate
- [ ] The eval gate passed, or was skipped because the eval secrets aren't set.
      If skipped, run three or four eval cases by hand against staging in
      claude.ai (`evals/manual/`)
- [ ] Try one read, one write and one confirmation on staging in claude.ai
      (`s01-running-low`, `s04-log-a-sale`, `m03-approve`), and check that
      their screens appear
- [ ] Approve the `production` environment in GitHub (Actions → the run →
      Review deployments). CI deploys production and smoke-tests it

## 5. Watch for one hour

| What | Where | Bad sign |
|---|---|---|
| Tool failures | Logs: `event = tool_call AND outcome = failed` | Any burst, or a `code` you haven't seen |
| Refusals | Logs: `outcome = refused`, grouped by tool | A tool's refusals jump after the release |
| Slow tools | Traces: `tool.call` duration | Over 2 s for a read |
| Worker errors | Observability → Metrics | 5xx above zero |
| Removed users | Logs: `event = mcp_refused` | Unexpected, after a role change |

**Anything red: roll back first, investigate second.**

## 6. Rollback

1. Cloudflare dashboard → Workers & Pages → `learn-mcp-step-21-production`
   → **Deployments** → the previous version → **Rollback**. Or, from the
   step folder: `npx wrangler rollback --env production` (it asks which
   version). It takes under a minute.
2. A rollback reverts the **code** only. Neon data, D1 data and secrets stay
   as they are. Because migrations are additive, the old code runs on the
   new schema.
3. If a secret was changed in the release, put the old value back with
   `wrangler secret put … --env production`.
4. Check the fix: `POST /mcp` answers 401, and one tool call works in claude.ai.
5. Revert the commit in GitHub Desktop (History → right-click → **Revert
   Changes in Commit**), push, and let CI deploy staging again.

**Practise once on staging** before the first real release: deploy a
deliberately broken description, roll back from the dashboard, time it, and
write the time in NOTES.md.

## 7. Release log

| Version | Date | What changed for users | Staging eval | Approved by | Rolled back? |
|---|---|---|---|---|---|
| 0.21.0 | 2026-12-18 (first production deploy, by hand) | Stockroom Inventory: 28 tools, 5 screens | _(see NOTES.md §9)_ | | |
