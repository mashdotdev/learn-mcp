// Stockroom's three plans (step 20). Prices per company, per month, in USD;
// limits per company, per calendar month (UTC).
//
// Why these numbers: the fixed costs are about $11-25 a month (Workers Paid
// $5, plus the shared Neon compute on the Launch plan, $0.106 per CU-hour
// while it is awake), and a tool call costs a tiny fraction of a cent. What
// costs real money is Neon compute time, which reports and imports keep
// awake, so they get their own limits. Enterprise adds a dedicated Neon
// project (the "enterprise" tenant tier, about $6-20 a month). About two
// Starter companies cover the fixed costs, after Stripe's fees.
//
// db/migrations/0020_billing.sql seeds the same rows into Neon's plans
// table, and test/billing.test.ts checks the two agree.
import { z } from "zod";

export const PLAN_IDS = ["starter", "team", "enterprise"] as const;
export const PlanId = z.enum(PLAN_IDS);
export type PlanId = z.infer<typeof PlanId>;

const Plan = z.object({
  id: PlanId,
  name: z.string().min(1),
  priceCents: z.number().int().positive(),
  // The Stripe Price's lookup key: scripts/stripe-setup.ts creates the Price
  // with it, and Checkout finds the Price by it, so no Stripe ID is kept here.
  stripeLookupKey: z.string().regex(/^stockroom_[a-z]+_monthly$/),
  // Days of free trial on the first Checkout (Starter only, once per company).
  trialDays: z.number().int().min(0),
  limits: z.object({
    toolCalls: z.number().int().positive(),
    aiSearches: z.number().int().positive(),
    // A report covering 12 months uses 12.
    reportMonths: z.number().int().positive(),
    importRows: z.number().int().positive(),
  }),
  dedicatedDatabase: z.boolean(),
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
  aiSearches: "searches by meaning",
  reportMonths: "report-months",
  importRows: "import rows",
});

// Above this share of a month's limit, one action asks the user first.
export const LARGE_SHARE = 0.25;

export const PLANS: Readonly<Record<PlanId, Plan>> = Object.freeze({
  starter: Plan.parse({
    id: "starter",
    name: "Starter",
    priceCents: 1900,
    stripeLookupKey: "stockroom_starter_monthly",
    trialDays: 14,
    limits: { toolCalls: 3_000, aiSearches: 300, reportMonths: 6, importRows: 2_000 },
    dedicatedDatabase: false,
  }),
  team: Plan.parse({
    id: "team",
    name: "Team",
    priceCents: 5900,
    stripeLookupKey: "stockroom_team_monthly",
    trialDays: 0,
    limits: { toolCalls: 15_000, aiSearches: 1_500, reportMonths: 36, importRows: 20_000 },
    dedicatedDatabase: false,
  }),
  enterprise: Plan.parse({
    id: "enterprise",
    name: "Enterprise",
    priceCents: 29900,
    stripeLookupKey: "stockroom_enterprise_monthly",
    trialDays: 0,
    limits: { toolCalls: 100_000, aiSearches: 10_000, reportMonths: 240, importRows: 200_000 },
    dedicatedDatabase: true,
  }),
});

// The plan a Stripe Price belongs to, by its lookup key, or null for a Price
// this server didn't create (which then changes nothing).
export function planForLookupKey(lookupKey: string | null | undefined): Plan | null {
  return Object.values(PLANS).find((p) => p.stripeLookupKey === lookupKey) ?? null;
}

// "$19 a month", for pages and tool results.
export function formatPrice(plan: Plan): string {
  return `$${(plan.priceCents / 100).toFixed(plan.priceCents % 100 === 0 ? 0 : 2)} a month`;
}
