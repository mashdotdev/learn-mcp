// SERVICE IDENTITIES (step 17, book lesson 20.14; AGENTS.md "Authority at run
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
  readonly dbRole: "stockroom_sweeper";
  // What it may do, in words: the role's grants are the enforcement.
  readonly may: readonly string[];
}

// The outbox sweeper (cron, every 5 minutes).
export const OUTBOX_SWEEPER: ServiceIdentity = {
  id: "service:outbox-sweeper",
  dbRole: "stockroom_sweeper",
  may: ["find events whose publishing was missed, and re-queue them", "delete events past the retention period"],
};
