// SERVICE IDENTITIES (book lesson 20.14; AGENTS.md "Authority at run time").
//
// Background work that acts for a person carries their tenant envelope and
// re-checks their membership and role right before each consequential action
// (step 21 has none: prompt 6 dropped the purchase order Workflow and the
// import queue, NOTES.md section 7).
// Work with NO person behind it, such as a webhook from Stripe, never
// borrows a user's authority. It runs as a service identity instead: a fixed
// name for the logs, and a database role holding only what that job needs
// (db/migrations/0004_billing.sql). The db helpers switch to that role for
// the job's transaction, so even a bug in the job can't touch more.
//
// The role names are fixed here, never taken from input: the helper puts the
// name straight into SET LOCAL ROLE, which can't take a query parameter.

export interface ServiceIdentity {
  // In every log line the job writes (the "actor").
  readonly id: string;
  // The Postgres role its transactions run as.
  readonly dbRole: "stockroom_billing";
  // What it may do, in words: the role's grants are the enforcement.
  readonly may: readonly string[];
}

// Stripe's webhook (src/billing.ts). It arrives with no person behind it, so
// it may only look up which company one Checkout session or one subscription
// belongs to (forLookup in src/db.ts). The plan itself is then changed as the
// connector, for that company only.
export const STRIPE_WEBHOOK: ServiceIdentity = {
  id: "service:stripe-webhook",
  dbRole: "stockroom_billing",
  may: ["find the company of one Checkout session or one subscription, by its ID"],
};
