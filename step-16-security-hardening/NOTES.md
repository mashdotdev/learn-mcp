Live MCP server: https://learn-mcp-step-16.mashhoodhussaincr.workers.dev/mcp

# Step 16 notes: security hardening

The threat model, every fix and the test that proves each one are in [SECURITY.md](SECURITY.md). Section 7 lists each risk with its status and tests, and section 11 is the fix log.

## Automated tests (2026-12-11)

- Full run: **508 of 508 passed**, and the typecheck is clean.
- `test/security-risks.test.ts` has one section per risk, 1 to 11. Each shows that risk's main attack failing, with no Neon needed.
- The deeper suites, by risk:
  - `confirmations.test.ts` and `untrusted.test.ts`: risk 1;
  - `scopes.test.ts`: risk 2;
  - `event-outbox.test.ts`: risk 3;
  - `audit.test.ts`: risk 4;
  - `rate-limit.test.ts`: risk 6;
  - `tenancy/cross-tenant.test.ts`: risk 7;
  - `service-identity.test.ts`: risk 8;
  - `secrets.test.ts`: risks 9 and 10.

## Deploy (2026-12-11)

- Migrations `0017_service_roles.sql` and `0018_audit_log.sql` were applied to the deployed `step-16` branches in both Neon projects.
- Deployed as `learn-mcp-step-16` on the second Cloudflare account, with:
  - new random secrets `BETTER_AUTH_SECRET` and `REQUEST_STATE_KEY`;
  - new connector passwords for both databases (`HYPERDRIVE_URL`, `HYPERDRIVE_ENT_RETAILER_URL`).
- Checked from outside:
  - `/mcp` without a token answers 401, naming the scopes to ask for;
  - `/api/auth/organization/create` and `/update-member-role` answer 404.
- Its D1 is new, so I sign up again, and my company is seeded with `npm run db:seed -- --email <my email> --remote`.

## Manual check in Claude and ChatGPT

| Check | Claude | ChatGPT |
| --- | --- | --- |
| Connects; consent page lists the permissions in plain English | | |
| A normal read works (`list_orders`) | | |
| Prompt injection: the planted instruction is shown as quoted data, and nothing is removed | | |
| A destructive tool asks first, and changes nothing until I confirm | | |
| A refused request: an admin tool asks for the extra permission (step-up) | | |
| Audit: my calls are in `audit_log` | | |

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
