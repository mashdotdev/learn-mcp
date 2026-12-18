// Creates Stockroom Inventory's three plans in Stripe, in TEST MODE only.
//
//   npm run stripe:setup
//
// For each plan in src/plans.ts it makes sure Stripe has:
//   - a Product with a fixed ID (stockroom_inventory_starter,
//     stockroom_inventory_team, stockroom_inventory_business), so running this twice
//     never makes duplicates, and none collides with step 20's products in the
//     same Stripe test account;
//   - an active monthly Price in USD with the plan's lookup key
//     (stockroom_inventory_<plan>_monthly), which is how the Worker finds the Price
//     (src/billing.ts). If the amount changed, a new Price takes over the
//     lookup key, and the old one stops being offered (Stripe never edits a
//     Price's amount).
//
// The key comes from STRIPE_SECRET_KEY in .dev.vars (or the environment).
// Anything but a test-mode key (sk_test_ or rk_test_) is refused.
//
// It prints the IDs it made or found. Nothing to copy into config: the
// Worker looks the Prices up by lookup key in every environment, and test
// mode is one Stripe "account" for local and production alike.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import Stripe from "stripe";
import { PLANS } from "../src/plans.ts";

const devVarsPath = join(import.meta.dirname, "..", ".dev.vars");
const devVars = existsSync(devVarsPath) ? parseEnv(readFileSync(devVarsPath, "utf8")) : {};
const key = process.env.STRIPE_SECRET_KEY ?? devVars.STRIPE_SECRET_KEY ?? "";

if (!/^[sr]k_test_/.test(key)) {
  console.error(
    key && !key.startsWith("replace-with-")
      ? "STRIPE_SECRET_KEY is not a test-mode key. This bootcamp runs Stripe in test mode only: use a key that starts with sk_test_."
      : "Set STRIPE_SECRET_KEY in .dev.vars to your Stripe test-mode secret key (Dashboard > Developers > API keys, Test mode on).",
  );
  process.exit(1);
}

const stripe = new Stripe(key, { appInfo: { name: "learn-mcp-step-21 setup" } });

for (const plan of Object.values(PLANS)) {
  const productId = `stockroom_inventory_${plan.id}`;
  let product: Stripe.Product;
  try {
    product = await stripe.products.retrieve(productId);
    if (product.name !== `Stockroom Inventory ${plan.name}` || !product.active) {
      product = await stripe.products.update(productId, { name: `Stockroom Inventory ${plan.name}`, active: true });
    }
  } catch (err) {
    if ((err as { code?: string }).code !== "resource_missing") throw err;
    product = await stripe.products.create({
      id: productId,
      name: `Stockroom Inventory ${plan.name}`,
      description: `Stockroom Inventory, ${plan.name} plan, per company per month.`,
    });
  }

  const { data } = await stripe.prices.list({ lookup_keys: [plan.stripeLookupKey], active: true, limit: 1 });
  const existing = data[0];
  if (existing && existing.unit_amount === plan.priceCents && existing.currency === "usd" && existing.recurring?.interval === "month") {
    console.log(`${plan.name}: product ${product.id}, price ${existing.id} (${plan.stripeLookupKey}), already set up.`);
    continue;
  }
  const price = await stripe.prices.create({
    product: product.id,
    currency: "usd",
    unit_amount: plan.priceCents,
    recurring: { interval: "month" },
    lookup_key: plan.stripeLookupKey,
    // Moves the lookup key from an older Price, if there is one.
    transfer_lookup_key: true,
    nickname: `${plan.name} monthly`,
  });
  if (existing) await stripe.prices.update(existing.id, { active: false });
  console.log(`${plan.name}: product ${product.id}, price ${price.id} (${plan.stripeLookupKey}), ${existing ? "replaced" : "created"}.`);
}

console.log(
  "\nDone. Next:\n" +
    "  1. Billing portal (for plan changes): Stripe Dashboard > Settings > Billing > Customer portal, in test mode, save it once.\n" +
    "  2. Webhook: for local runs, `stripe listen --forward-to localhost:8787/stripe/webhook --events checkout.session.completed,customer.subscription.created,customer.subscription.updated,customer.subscription.deleted`.",
);
