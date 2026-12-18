// SERVICE IDENTITIES (step 18, book lesson 20.14; AGENTS.md "Authority at run
// time").
//
// Background work that acts for a person carries their tenant envelope and
// re-checks their membership and role right before each consequential action
// (src/import-consumer.ts, src/report-workflow.ts, src/event-consumer.ts).
// Work with NO person behind it, such as a cron job, never borrows a user's
// authority. It runs as a service identity instead: a fixed name for the
// logs, and a database role holding only what that job needs
// (db/migrations/0017_service_roles.sql). forTenant switches to that role for
// the job's transaction, so even a bug in the job can't touch more.
//
// The role names are fixed here, never taken from input: forTenant puts the
// name straight into SET LOCAL ROLE, which can't take a query parameter.

export interface ServiceIdentity {
  // In every log line the job writes (the "actor").
  readonly id: string;
  // The Postgres role its transactions run as.
  readonly dbRole: "stockroom_sweeper" | "stockroom_billing";
  // What it may do, in words: the role's grants are the enforcement.
  readonly may: readonly string[];
}

// The outbox sweeper (cron, every 5 minutes).
export const OUTBOX_SWEEPER: ServiceIdentity = {
  id: "service:outbox-sweeper",
  dbRole: "stockroom_sweeper",
  may: ["find events whose publishing was missed, and re-queue them", "delete events past the retention period"],
};

// Step 20: Stripe's webhook (src/billing.ts). It arrives with no person
// behind it, so it may only look up which company one Checkout session or
// one subscription belongs to (forLookup in src/db.ts, migration 0020). The
// plan itself is then changed as the connector, for that company only.
export const STRIPE_WEBHOOK: ServiceIdentity = {
  id: "service:stripe-webhook",
  dbRole: "stockroom_billing",
  may: ["find the company of one Checkout session or one subscription, by its ID"],
};
