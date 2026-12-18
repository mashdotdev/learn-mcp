// Stockroom Inventory's three plans (the self-serve billing extra, NOTES.md
// section 6). Prices per company, per month, in USD; limits per company, per
// calendar month (UTC).
//
// The prices were set in prompt 8 from the running costs and the value to a
// small stockroom (NOTES.md section 10); migration 0007 moved Neon's plans
// table to them. Two meters:
//   - toolCalls: every tool call, checked in safely() (src/index.ts);
//   - importRows: rows in CSV price lists and stock counts, which keep Neon
//     awake longest (import_csv, built in prompt 6 without a queue).
// There is no dedicated-database plan: the enterprise tier was left out
// (NOTES.md section 7), so every plan uses the shared, row-level-secured tables.
//
// db/migrations/0004_billing.sql seeds the same rows into Neon's plans table
// (0007_plan_prices.sql sets the prices), and test/billing.test.ts checks the
// two agree.
import { z } from "zod";

export const PLAN_IDS = ["starter", "team", "business"] as const;
export const PlanId = z.enum(PLAN_IDS);
export type PlanId = z.infer<typeof PlanId>;

const Plan = z.object({
  id: PlanId,
  name: z.string().min(1),
  priceCents: z.number().int().positive(),
  // The Stripe Price's lookup key: scripts/stripe-setup.ts creates the Price
  // with it, and Checkout finds the Price by it, so no Stripe ID is kept here.
  // Its own prefix, so these never match step 20's prices in the same Stripe
  // test account.
  stripeLookupKey: z.string().regex(/^stockroom_inventory_[a-z]+_monthly$/),
  // Days of free trial on the first Checkout (Starter only, once per company).
  trialDays: z.number().int().min(0),
  limits: z.object({
    toolCalls: z.number().int().positive(),
    importRows: z.number().int().positive(),
  }),
});
export type Plan = z.infer<typeof Plan>;
export type PlanLimits = Plan["limits"];

// The Stripe subscription statuses that let a company use the server. past_due
// keeps working while Stripe retries the card (its dunning emails tell the
// customer); unpaid, canceled, paused and an unfinished Checkout don't.
export const PLAN_USABLE_STATUSES = ["trialing", "active", "past_due"] as const;

// What each limit is called in messages and the widget.
export const METER_LABELS: Readonly<Record<keyof PlanLimits, string>> = Object.freeze({
  toolCalls: "tool calls",
  importRows: "import rows",
});

// Above this share of a month's limit, one action asks the user first.
export const LARGE_SHARE = 0.25;

export const PLANS: Readonly<Record<PlanId, Plan>> = Object.freeze({
  starter: Plan.parse({
    id: "starter",
    name: "Starter",
    priceCents: 2900,
    stripeLookupKey: "stockroom_inventory_starter_monthly",
    trialDays: 14,
    limits: { toolCalls: 3_000, importRows: 2_000 },
  }),
  team: Plan.parse({
    id: "team",
    name: "Team",
    priceCents: 7900,
    stripeLookupKey: "stockroom_inventory_team_monthly",
    trialDays: 0,
    limits: { toolCalls: 15_000, importRows: 20_000 },
  }),
  business: Plan.parse({
    id: "business",
    name: "Business",
    priceCents: 19900,
    stripeLookupKey: "stockroom_inventory_business_monthly",
    trialDays: 0,
    limits: { toolCalls: 100_000, importRows: 200_000 },
  }),
});

// The plan a Stripe Price belongs to, by its lookup key, or null for a Price
// this server didn't create (which then changes nothing).
export function planForLookupKey(lookupKey: string | null | undefined): Plan | null {
  return Object.values(PLANS).find((p) => p.stripeLookupKey === lookupKey) ?? null;
}

// "$29 a month", for pages and tool results.
export function formatPrice(plan: Plan): string {
  return `$${(plan.priceCents / 100).toFixed(plan.priceCents % 100 === 0 ? 0 : 2)} a month`;
}
