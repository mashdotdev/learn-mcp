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

- What I learned: A threat model ranks the work before the code: each of my 11 risks names its attack, the fix and the test that makes the attack fail. The server has to hold the guard itself. Injected text is quoted as data, and destructive tools stop at a sealed `requestState`. Scopes per tool, the `audit_log` and limits on every kind of call each protect a different part of the server.
- What was hard, and how I got past it: Binding the confirmation state, because the codec seals only the fields I give it, so I checked the bind list against the company, user, tool, arguments and expiry by hand until the cross-company replay test passed. Two smaller fights: running the sweeper as `service:outbox-sweeper` with no user behind it, and rotating `BETTER_AUTH_SECRET` without breaking the signing keys. That rotation is the runbook for the step 08 failure that broke ChatGPT's connection.
- What I will learn next on my own: I will fill in the manual check table in Claude and ChatGPT myself, since it is still empty. Then I want to learn to write evals for the injection and stale-authority cases, because these tests prove the server's guards and say nothing about what the model does with quoted text.
