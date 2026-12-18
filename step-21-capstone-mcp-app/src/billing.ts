// PAYMENT WITH STRIPE (step 20, book lessons 17.9 and 20.15).
//
// The only file that talks to Stripe or reads its secrets (ARCHITECTURE.md
// rule 6). Two jobs:
//
// 1. startCheckout: a manager asks to upgrade from the chat (upgrade_plan in
//    src/index.ts). The server creates a Stripe Checkout session for the
//    company in the verified token, records the session ID against that
//    company in Neon, and returns Stripe's URL. The user pays on Stripe's own
//    page, outside the chat: card details never reach the chat, the model or
//    this server.
//
// 2. handleStripeWebhook: Stripe tells the server what happened. The plan
//    changes only here, when a request signed with the webhook secret says
//    so, never because a tool, a widget or a page said the user paid.
//
// Where the company comes from, in the webhook: only from our own records.
// A Checkout session's company is the one that created it (checkout_sessions);
// a subscription's is the one whose Checkout produced it (company_plans).
// Stripe's metadata and client_reference_id are never read: they are set by
// whoever creates a session, and a session isn't proof of who that was.
//
// Test mode only: a live key is refused (checkTestKey), so this teaching
// server can never charge a real card.
import Stripe from "stripe";
import { env } from "cloudflare:workers";
import { companyUsage } from "./company-usage";
import { type Db, forLookup, forSharedRecords } from "./db";
import { type Plan, type PlanId, PLANS, planForLookupKey } from "./plans";
import { STRIPE_WEBHOOK } from "./service-identity";
import type { TenantContext } from "./tenant";

// The parts of the Stripe client this file uses. Tests pass a fake with the
// same shape instead of calling Stripe.
export type StripeApi = Pick<Stripe, "prices" | "checkout" | "subscriptions" | "billingPortal">;

// Stripe's subscription statuses, as company_plans stores them (0020).
export const SUBSCRIPTION_STATUSES = [
  "incomplete",
  "incomplete_expired",
  "trialing",
  "active",
  "past_due",
  "unpaid",
  "canceled",
  "paused",
] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

// A subscription in one of these is still the company's subscription: a new
// Checkout would start a second one and bill twice, so a plan change goes
// through Stripe's billing portal instead.
const LIVE_STATUSES: readonly SubscriptionStatus[] = ["incomplete", "trialing", "active", "past_due", "unpaid", "paused"];

// Checkout sessions expire after an hour (Stripe's minimum is 30 minutes),
// so a link left in an old chat can't be paid days later.
const CHECKOUT_TTL_SECONDS = 60 * 60;

// How far a webhook's signed timestamp may be from now (Stripe's default):
// an old, captured request can't be replayed later.
const WEBHOOK_TOLERANCE_SECONDS = 300;

// Raised when billing can't run at all (a missing or live key). The tool
// turns it into a clear message for the manager; the webhook into a 500.
export class BillingNotConfigured extends Error {
  override name = "BillingNotConfigured";
}

export function checkTestKey(key: string | undefined): string {
  if (!key || key.startsWith("replace-with-")) {
    throw new BillingNotConfigured("STRIPE_SECRET_KEY is not set. Set it with `npx wrangler secret put STRIPE_SECRET_KEY` (a test-mode key, sk_test_...).");
  }
  // sk_test_ (secret) or rk_test_ (restricted). Never a live key.
  if (!/^[sr]k_test_/.test(key)) {
    throw new BillingNotConfigured("STRIPE_SECRET_KEY is not a test-mode key. This server only runs Stripe in test mode: use a key that starts with sk_test_ or rk_test_.");
  }
  return key;
}

// A new client per call, like a database client: nothing is kept between
// requests (book lesson 17.4). The Workers build of the SDK uses fetch and
// Web Crypto.
export function stripeClient(): Stripe {
  return new Stripe(checkTestKey(env.STRIPE_SECRET_KEY), {
    httpClient: Stripe.createFetchHttpClient(),
    maxNetworkRetries: 1,
    timeout: 10_000,
    appInfo: { name: "learn-mcp-step-21" },
  });
}

// Tests only: lets a test swap in a fake Stripe for calls that come through
// /mcp, where no client can be passed in (the same pattern as
// useNetworkForTests in event-consumer.ts). Nothing in the Worker sets it.
let stripeForTests: StripeApi | null = null;
export function useStripeForTests(api: StripeApi): () => void {
  stripeForTests = api;
  return () => {
    stripeForTests = null;
  };
}

// --- The company's current plan ---------------------------------------------------

export interface CompanyPlan {
  planId: PlanId;
  status: SubscriptionStatus;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  currentPeriodEnd: string | null;
  trialUsed: boolean;
}

async function readCompanyPlan(db: Db, orgId: string): Promise<CompanyPlan | null> {
  // The company named here as well as set for the transaction: row-level
  // security is the second guard, not the only one (test/query-check.test.ts).
  const { rows } = await db.query<{
    plan_id: PlanId;
    status: SubscriptionStatus;
    stripe_customer_id: string | null;
    stripe_subscription_id: string | null;
    current_period_end: Date | null;
    trial_used: boolean;
  }>("SELECT plan_id, status, stripe_customer_id, stripe_subscription_id, current_period_end, trial_used FROM company_plans WHERE org_id = $1", [orgId]);
  const row = rows[0];
  if (!row) return null;
  return {
    planId: row.plan_id,
    status: row.status,
    stripeCustomerId: row.stripe_customer_id,
    stripeSubscriptionId: row.stripe_subscription_id,
    currentPeriodEnd: row.current_period_end?.toISOString() ?? null,
    trialUsed: row.trial_used,
  };
}

export function getCompanyPlan(ctx: Pick<TenantContext, "orgId">): Promise<CompanyPlan | null> {
  return forSharedRecords(ctx.orgId, (db) => readCompanyPlan(db, ctx.orgId), { readOnly: true });
}

// --- 1. Starting a payment -----------------------------------------------------------

export type CheckoutStart =
  // A new subscription: pay on Stripe Checkout.
  | { kind: "checkout"; url: string; plan: Plan; trialDays: number; expiresAt: string }
  // An existing subscription: confirm the change on Stripe's billing portal.
  | { kind: "portal"; url: string; plan: Plan; from: Plan }
  // Already on this plan: nothing to pay.
  | { kind: "already"; plan: Plan; status: SubscriptionStatus };

// Called by upgrade_plan, which has already checked the caller is a manager
// of the company in ctx (from the verified token). Nothing here takes a
// company from anywhere else.
export async function startCheckout(ctx: Pick<TenantContext, "orgId" | "userId">, planId: PlanId, stripe: StripeApi = stripeForTests ?? stripeClient()): Promise<CheckoutStart> {
  const plan = PLANS[planId];
  const base = env.BETTER_AUTH_URL;
  const current = await getCompanyPlan(ctx);
  const live = current && LIVE_STATUSES.includes(current.status) && current.stripeSubscriptionId;

  if (live && current.planId === planId && (current.status === "active" || current.status === "trialing")) {
    return { kind: "already", plan, status: current.status };
  }

  const price = await priceFor(stripe, plan);

  if (live && current.stripeCustomerId) {
    // Changing plan on a subscription that exists: a second Checkout would
    // start a second subscription. Stripe's billing portal shows the change,
    // with its price difference, for the user to confirm on Stripe's page.
    // The plan still changes only when the webhook says so.
    const subscription = await stripe.subscriptions.retrieve(current.stripeSubscriptionId!);
    const item = subscription.items.data[0];
    if (!item) throw new Error("The company's Stripe subscription has no items.");
    const portal = await stripe.billingPortal.sessions.create({
      customer: current.stripeCustomerId,
      return_url: `${base}/billing/done`,
      flow_data: {
        type: "subscription_update_confirm",
        subscription_update_confirm: {
          subscription: subscription.id,
          items: [{ id: item.id, price: price.id, quantity: 1 }],
        },
        after_completion: { type: "redirect", redirect: { return_url: `${base}/billing/done` } },
      },
    });
    return { kind: "portal", url: portal.url, plan, from: PLANS[current.planId] };
  }

  const trialDays = plan.trialDays > 0 && !current?.trialUsed ? plan.trialDays : 0;
  const expiresAt = Math.floor(Date.now() / 1000) + CHECKOUT_TTL_SECONDS;
  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    line_items: [{ price: price.id, quantity: 1 }],
    // The same Stripe customer as before, if the company has had one, so a
    // returning company keeps its history and payment methods.
    ...(current?.stripeCustomerId ? { customer: current.stripeCustomerId } : {}),
    ...(trialDays ? { subscription_data: { trial_period_days: trialDays } } : {}),
    success_url: `${base}/billing/done`,
    cancel_url: `${base}/plans`,
    expires_at: expiresAt,
  });
  if (!session.url) throw new Error("Stripe returned a Checkout session without a URL.");

  // Record it against this company BEFORE the user can pay: the webhook
  // finds the company only through this row. If recording fails, expire the
  // session, so nobody can pay for a plan the server could never apply.
  try {
    await forSharedRecords(ctx.orgId, (db) =>
      db.query("INSERT INTO checkout_sessions (org_id, session_id, plan_id, created_by) VALUES ($1, $2, $3, $4)", [
        ctx.orgId,
        session.id,
        plan.id,
        ctx.userId,
      ]),
    );
  } catch (err) {
    await stripe.checkout.sessions.expire(session.id).catch(() => undefined);
    throw err;
  }
  return { kind: "checkout", url: session.url, plan, trialDays, expiresAt: new Date(expiresAt * 1000).toISOString() };
}

// The Price for a plan, found by the lookup key scripts/stripe-setup.ts gave
// it, so no Stripe ID is hard-coded or configured per environment.
async function priceFor(stripe: StripeApi, plan: Plan): Promise<Stripe.Price> {
  const { data } = await stripe.prices.list({ lookup_keys: [plan.stripeLookupKey], active: true, limit: 1 });
  const price = data[0];
  if (!price) {
    throw new BillingNotConfigured(`Stripe has no active price with lookup key ${plan.stripeLookupKey}. Run \`npm run stripe:setup\` with your test-mode key.`);
  }
  return price;
}

// --- 2. Stripe's webhook -------------------------------------------------------------

// What a webhook did, for the log line and the tests.
export type WebhookOutcome =
  | "applied" // the company's plan changed
  | "duplicate" // this event was processed before: nothing done
  | "stale" // older than the plan change already applied: ignored
  | "unknown_session" // a Checkout session this server didn't create
  | "unknown_subscription" // a subscription not (yet) linked to a company
  | "unknown_price" // a price that isn't one of our plans
  | "ignored"; // an event type the server doesn't act on

// POST /stripe/webhook. No token: Stripe can't sign in. The signature is the
// authentication, so nothing is read or written before it is checked.
export async function handleStripeWebhook(request: Request): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed.", { status: 405, headers: { allow: "POST" } });
  const signature = request.headers.get("stripe-signature");
  if (!signature) return new Response("Missing Stripe-Signature header.", { status: 400 });
  const secret = env.STRIPE_WEBHOOK_SECRET;
  if (!secret || secret.startsWith("replace-with-")) {
    console.error(JSON.stringify({ event: "stripe_webhook_not_configured", actor: STRIPE_WEBHOOK.id }));
    return new Response("Webhook not configured.", { status: 500 });
  }

  // The raw body, exactly as Stripe signed it: parsing and re-serializing
  // JSON would change the bytes and fail the check.
  const body = await request.text();
  let event: Stripe.Event;
  try {
    event = await Stripe.webhooks.constructEventAsync(body, signature, secret, WEBHOOK_TOLERANCE_SECONDS, Stripe.createSubtleCryptoProvider());
  } catch {
    // Never echo why: a forger learns nothing from the reply.
    console.log(JSON.stringify({ event: "stripe_webhook_refused", actor: STRIPE_WEBHOOK.id, reason: "bad_signature" }));
    return new Response("Invalid signature.", { status: 400 });
  }

  try {
    const { outcome, orgId } = await applyStripeEvent(event);
    // The plan changed in Neon: the company's usage object drops its copy,
    // so the very next tool call reads the new plan. If this fails, the copy
    // expires on its own within PLAN_TTL_MS (src/company-usage.ts), so the
    // event is still acknowledged: Stripe retrying wouldn't help.
    if (outcome === "applied" && orgId) {
      await companyUsage({ orgId })
        .forgetPlan()
        .catch(() => console.error(JSON.stringify({ event: "plan_copy_not_dropped", actor: STRIPE_WEBHOOK.id, orgId })));
    }
    console.log(JSON.stringify({ event: "stripe_webhook", actor: STRIPE_WEBHOOK.id, stripeEvent: event.id, type: event.type, outcome, orgId }));
    return Response.json({ received: true, outcome });
  } catch (err) {
    // A 500 makes Stripe retry later. The event ID wasn't stored (the whole
    // transaction rolled back), so the retry is processed normally.
    const e = err as { name?: string; code?: string };
    console.error(JSON.stringify({ event: "stripe_webhook_failed", actor: STRIPE_WEBHOOK.id, stripeEvent: event.id, type: event.type, error: e.name ?? "Error", code: e.code ?? null }));
    return new Response("Temporary error, retry later.", { status: 500 });
  }
}

// Applies one verified event. Exported for tests.
export async function applyStripeEvent(event: Stripe.Event): Promise<{ outcome: WebhookOutcome; orgId: string | null }> {
  switch (event.type) {
    case "checkout.session.completed":
      return applyCheckoutCompleted(event, event.data.object);
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
      return applySubscriptionChange(event, event.data.object);
    default:
      // Stripe sends only the types chosen for the endpoint; anything else
      // is acknowledged and left alone, so Stripe doesn't retry it.
      return { outcome: "ignored", orgId: null };
  }
}

// Which company a Checkout session or a subscription belongs to, from our
// records, as the webhook's service identity (forLookup in src/db.ts). Its
// database role sees at most the rows with this ID, and only two columns.
// The only two queries in the server that name no company: finding the
// company is what they are for (test/query-check.test.ts allows these two).
export const LOOKUPS = {
  session: "SELECT org_id FROM checkout_sessions WHERE session_id = $1",
  subscription: "SELECT org_id FROM company_plans WHERE stripe_subscription_id = $1",
} as const;

async function companyFor(kind: keyof typeof LOOKUPS, id: string): Promise<string | null> {
  const rows = await forLookup(STRIPE_WEBHOOK, id, async (db) => (await db.query<{ org_id: string }>(LOOKUPS[kind], [id])).rows);
  // Stripe's IDs are unique, so two companies can't share one; if somehow
  // they did, change neither rather than guess.
  if (rows.length !== 1) return null;
  return rows[0]!.org_id;
}

// Process each event once: the event ID's primary key does it. This is the
// first statement of the company's transaction, so a repeat stops here, and
// an event whose processing fails is rolled back with everything else and
// stored only once it succeeds.
async function firstTime(db: Db, orgId: string, event: Stripe.Event): Promise<boolean> {
  const { rowCount } = await db.query("INSERT INTO stripe_events (org_id, event_id, type, event_created) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING", [
    orgId,
    event.id,
    event.type,
    event.created,
  ]);
  return rowCount === 1;
}

const idOf = (value: string | { id: string } | null): string | null => (value === null ? null : typeof value === "string" ? value : value.id);

async function applyCheckoutCompleted(event: Stripe.Event, session: Stripe.Checkout.Session): Promise<{ outcome: WebhookOutcome; orgId: string | null }> {
  const orgId = await companyFor("session", session.id);
  if (!orgId) return { outcome: "unknown_session", orgId: null };
  const subscriptionId = idOf(session.subscription);
  const customerId = idOf(session.customer);
  if (session.mode !== "subscription" || !subscriptionId || !customerId) return { outcome: "ignored", orgId };

  // The company is known now, from our record: set it with the step 6 helper
  // (forTenant, through forSharedRecords) and change the plan as the
  // connector, under the ordinary company policy.
  const outcome = await forSharedRecords(orgId, async (db): Promise<WebhookOutcome> => {
    if (!(await firstTime(db, orgId, event))) return "duplicate";
    // The plan the company chose is the one recorded with the session, not
    // anything in the event that a session's creator could have set.
    const { rows } = await db.query<{ plan_id: PlanId }>("SELECT plan_id FROM checkout_sessions WHERE org_id = $1 AND session_id = $2", [orgId, session.id]);
    const planId = rows[0]?.plan_id;
    if (!planId) return "unknown_session";
    // A trial's Checkout takes no payment; Stripe calls that
    // "no_payment_required". The subscription events that follow carry the
    // exact status, and replace this one.
    const status: SubscriptionStatus = session.payment_status === "no_payment_required" ? "trialing" : session.payment_status === "paid" ? "active" : "incomplete";
    const changed = await db.query(
      `INSERT INTO company_plans (org_id, plan_id, status, stripe_customer_id, stripe_subscription_id, trial_used, last_event_created)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (org_id) DO UPDATE SET
         plan_id = EXCLUDED.plan_id,
         status = EXCLUDED.status,
         stripe_customer_id = EXCLUDED.stripe_customer_id,
         stripe_subscription_id = EXCLUDED.stripe_subscription_id,
         -- The trial is offered once: once used, it stays used.
         trial_used = company_plans.trial_used OR EXCLUDED.trial_used,
         current_period_end = NULL,
         last_event_created = EXCLUDED.last_event_created,
         updated_at = now()
       -- Older than the change already applied: leave the plan alone.
       WHERE company_plans.last_event_created <= EXCLUDED.last_event_created`,
      [orgId, planId, status, customerId, subscriptionId, status === "trialing", event.created],
    );
    if (changed.rowCount !== 1) return "stale";
    await db.query("UPDATE checkout_sessions SET completed_at = now() WHERE org_id = $1 AND session_id = $2", [orgId, session.id]);
    return "applied";
  });
  return { outcome, orgId };
}

async function applySubscriptionChange(event: Stripe.Event, subscription: Stripe.Subscription): Promise<{ outcome: WebhookOutcome; orgId: string | null }> {
  // Found only if it is a company's CURRENT subscription (company_plans
  // keeps one per company), so a late event about an old, replaced
  // subscription finds nothing and changes nothing. A subscription.created
  // can also arrive before checkout.session.completed has linked the new
  // subscription to its company; nothing is lost, because the Checkout event
  // sets the plan and later subscription events update it.
  const orgId = await companyFor("subscription", subscription.id);
  if (!orgId) return { outcome: "unknown_subscription", orgId: null };

  const outcome = await forSharedRecords(orgId, async (db): Promise<WebhookOutcome> => {
    if (!(await firstTime(db, orgId, event))) return "duplicate";
    const item = subscription.items.data[0];
    // Which plan, from the Price on the subscription (Stripe's own record,
    // verified by the signature), by the lookup key our setup script set.
    const plan = planForLookupKey(item?.price.lookup_key);
    if (!plan) return "unknown_price";
    const status: SubscriptionStatus =
      event.type === "customer.subscription.deleted" ? "canceled" : (SUBSCRIPTION_STATUSES as readonly string[]).includes(subscription.status) ? (subscription.status as SubscriptionStatus) : "incomplete";
    const periodEnd = item?.current_period_end ? new Date(item.current_period_end * 1000) : null;
    const changed = await db.query(
      `UPDATE company_plans SET
         plan_id = $1,
         status = $2,
         current_period_end = $3,
         trial_used = trial_used OR $2 = 'trialing',
         last_event_created = $4,
         updated_at = now()
       -- Still the current subscription (a Checkout could have replaced it
       -- since the lookup), and not older than the change already applied.
       WHERE org_id = $6
         AND stripe_subscription_id = $5
         AND last_event_created <= $4`,
      [plan.id, status, periodEnd, event.created, subscription.id, orgId],
    );
    return changed.rowCount === 1 ? "applied" : "stale";
  });
  return { outcome, orgId };
}
