# Release checklist: Stockroom MCP Server (step 18)

Run this checklist before every production release. Copy it once per release, tick each box as you go, and record results in `NOTES.md`. Keep a copy of each release's checklist with its git tag.

> A tick means: done and verified. A cross means: not done, blocked, or deferred — note why.

---

## 1. Before you start

- [ ] All tests pass locally: `npm run typecheck:ci` and `npm test` (Neon tests may skip without `DATABASE_URL`)
- [ ] Architecture check passes: `npm run check:architecture`
- [ ] No secrets are committed (only `.dev.vars.example`)
- [ ] The change is on a feature branch, not directly on `main`
- [ ] You have reviewed the diff yourself (not just Claude's summary)

---

## 2. Versioning

- [ ] Decide the release version (semver: `MAJOR.MINOR.PATCH`)
  - `MAJOR` — breaking tool changes (removed/renamed tools, changed output schemas)
  - `MINOR` — new tools, widgets, or resources added, backward compatible
  - `PATCH` — bug fixes, internal changes, no user-facing contract change
- [ ] Bump `version` in `step-20-billing-and-distribution/package.json`
- [ ] Bump `version` in `src/index.ts` (`new McpServer({ name: "learn-mcp-step-20", version: "0.20.0" })`)
- [ ] Record the version in `CHANGELOG.md` (see section 3)
- [ ] Tag the release in Git: `step-20-v<MAJOR>.<MINOR>.<PATCH>` (e.g. `step-20-v0.20.1`)
- [ ] Push the tag: `git push origin step-20-v<MAJOR>.<MINOR>.<PATCH>`

---

## 3. Changelog

- [ ] Create/update `CHANGELOG.md` in `step-20-billing-and-distribution/`
- [ ] Entry format: `## <version> — <date>`
- [ ] For each change: tool added/removed/changed, widget added/changed, environment added, bug fixed
- [ ] Mark breaking changes clearly (clients will need to reconnect if tool audiences change)
- [ ] Link to the git tag for each release

Example entry:

```markdown
## 0.18.1 — 2026-12-13

- Added `list_company_members` tool (admin only)
- Added `order-form` widget returned by `create_order`
- Fixed: `view_draft` returned stale data after `clear_draft`
- Breaking: `list_orders` renamed `customer` → `customer_name`; clients must update saved prompts
```

---

## 4. Gradual rollout

- [ ] Deploy to **staging** first: `npm run deploy:staging`
- [ ] Run the manual test plan (`TEST-PLAN.md`) against staging in claude.ai or Claude Desktop
- [ ] Run the eval suite against staging: `npm run evals -- --part choice`
- [ ] Confirm the eval pass rate did not drop vs the committed baseline in `evals/RESULTS.md`
- [ ] Only then deploy to **production**: `npm run deploy:production` (via the GitHub production gate, requires manual approval)
- [ ] If you have multiple companies/tenants, consider rolling out to one company at a time using Durable Object rate limits or KV flags

---

## 5. Rollback plan

- [ ] Know the previous production version (the git tag and Cloudflare deployment ID)
- [ ] Know how to roll back: Cloudflare Workers → Versions and deployments → select previous deployment → Rollback
- [ ] Know what a rollback reverts: code, secrets (if changed), and D1 bindings (if changed) — but NOT Neon data
- [ ] If a migration ran and broke data, rollback alone is not enough: you must also reverse the migration or fix the data
- [ ] After rollback, re-run the manual test plan against production to confirm recovery

---

## 6. What to watch after each release

Watch these for **one hour** after every production release:

| Metric | Where to watch | What's bad |
|--------|---------------|------------|
| Error rate (5xx) | Cloudflare Workers → Analytics → Errors | Spikes above baseline |
| Tool call duration | Workers Logs → structured logs | Slow tools (> 2 s p95) |
| CPU time | Workers Analytics → CPU | Near the free-plan limit |
| Tool call volume | Workers Analytics → Requests | Sudden drop (clients disconnected) |
| Elicitation confirmations | Workers Logs → confirmations | Unexpected confirmations (tool changed) |
| Trace errors | Workers Observability → Traces | Failed traces in `outbox`, `event-consumer` |

**If any metric goes red: roll back immediately, then investigate.**

---

## 7. Practice rollback

Do this once before your first real release, on staging (not production):

1. Deploy a deliberately broken change to staging (e.g. rename a tool in `src/index.ts`)
2. Confirm the broken behavior in the MCP Inspector or a client
3. In the Cloudflare dashboard: Workers → `learn-mcp-step-20-staging` → Versions and deployments
4. Select the previous (good) deployment and click **Rollback**
5. Confirm the broken behavior is gone in the MCP Inspector or a client
6. Revert the deliberate breaking change in code (`git revert` or `git checkout`)
7. Document how long the rollback took (target: under 5 minutes)

---

## 8. Sign-off

| Item | Done? | Notes |
|------|-------|-------|
| Version bumped | ☐ | |
| Changelog updated | ☐ | |
| Git tag created | ☐ | |
| Staging deploy + test plan | ☐ | |
| Eval pass rate maintained | ☐ | |
| Production deploy (manual gate) | ☐ | |
| Post-release metrics watched (1 hr) | ☐ | |
| Practice rollback completed | ☐ | |

**Release approved by:** ____________________  **Date:** ______________
