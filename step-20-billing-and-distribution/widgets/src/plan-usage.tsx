// PlanUsage: the company's plan and this month's usage (step 20), shown when
// get_my_plan answers "what plan are we on?" or "how much have we used?".
//
// Props come from get_my_plan's structuredContent. The widget only shows it:
// it decides nothing about who has paid (the server checks the plan on every
// tool call, src/plan-check.ts), and it has no checkout. Its one button asks
// the host to open the plans page in the user's browser, outside the chat;
// payment happens only on Stripe's page (book lesson 20.15).
// Tenant isolation: the widget never names a company. The result it shows
// came through /mcp with the user's token, like any other call.
import type { App } from "@modelcontextprotocol/ext-apps";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { formatCount, formatDate } from "./shared/format";
import { resultText, useStockroomApp } from "./shared/use-stockroom-app";
import "./shared/theme.css";
import "./plan-usage.css";

interface MeterShape {
  meter: string;
  label: string;
  used: number;
  limit: number | null;
}

interface PlanShape {
  plan: { id: string; name: string; price: string } | null;
  status: string | null;
  usable: boolean;
  renews_on: string | null;
  month: string;
  resets_on: string;
  meters: MeterShape[];
  can_upgrade: boolean;
  plans_page: string;
}

// Hosts may send a result the widget wasn't built for: check the shape first.
function readPlan(result: CallToolResult): PlanShape | null {
  const data = result.structuredContent as Partial<PlanShape> | undefined;
  if (!data || !Array.isArray(data.meters) || typeof data.month !== "string" || typeof data.plans_page !== "string") return null;
  return data as PlanShape;
}

function PlanUsageApp() {
  const { app, error, toolResult, resultSeq } = useStockroomApp("Stockroom plan and usage");
  if (error) return <p className="sr-error">Couldn't connect to the chat app: {error.message}</p>;
  if (!app || !toolResult) return <p className="sr-muted" role="status">Loading your plan…</p>;
  if (toolResult.isError) return <p className="sr-error" role="alert">{resultText(toolResult)}</p>;
  const plan = readPlan(toolResult);
  if (!plan) return <p className="sr-muted">{resultText(toolResult)}</p>;
  return <PlanUsage key={resultSeq} app={app} plan={plan} />;
}

// A share of a limit as a whole percentage, capped at 100 for the bar.
const percent = (used: number, limit: number) => Math.min(100, Math.round((used / limit) * 100));

function PlanUsage({ app, plan }: { app: App; plan: PlanShape }) {
  const [linkError, setLinkError] = useState<string | null>(null);
  const openPlans = () => {
    setLinkError(null);
    // The host decides how to open it (and may ask the user first).
    app.openLink({ url: plan.plans_page }).catch(() => setLinkError(`Couldn't open the link. The plans are at ${plan.plans_page}`));
  };
  const status = plan.status ? plan.status.replace("_", " ") : "no plan";

  return (
    <section className="plan" aria-label="Plan and usage">
      <header className="plan-header">
        <span className="plan-title">{plan.plan ? `${plan.plan.name} plan` : "No plan yet"}</span>
        {plan.plan && <span className="sr-muted">{plan.plan.price}</span>}
        <span className={plan.usable ? "plan-status" : "plan-status plan-status-off"}>{status}</span>
      </header>
      {!plan.usable && (
        <p className="plan-note" role="status">
          Only checking the plan and upgrading work until the plan is active.
        </p>
      )}
      <ul className="plan-meters">
        {plan.meters.map((m) => {
          const full = m.limit !== null && m.used >= m.limit;
          return (
            <li key={m.meter} className="plan-meter">
              <div className="plan-meter-row">
                <span className="plan-meter-label">{m.label}</span>
                <span className="plan-meter-count">
                  {formatCount(m.used)}
                  {m.limit !== null && ` of ${formatCount(m.limit)}`}
                </span>
              </div>
              {m.limit !== null && (
                <div
                  className="plan-bar"
                  role="progressbar"
                  aria-label={m.label}
                  aria-valuemin={0}
                  aria-valuemax={m.limit}
                  aria-valuenow={Math.min(m.used, m.limit)}
                >
                  <div className={full ? "plan-bar-fill plan-bar-full" : "plan-bar-fill"} style={{ width: `${percent(m.used, m.limit)}%` }} />
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <footer className="plan-footer">
        <span className="sr-muted">
          Resets on {formatDate(plan.resets_on)}
          {plan.renews_on && ` · renews ${formatDate(plan.renews_on)}`}
        </span>
        <button type="button" onClick={openPlans}>
          {plan.can_upgrade ? "Compare plans" : "See plans"}
        </button>
      </footer>
      {!plan.can_upgrade && <p className="sr-muted plan-note">Only a company admin can change the plan.</p>}
      {linkError && (
        <p className="sr-error" role="alert">
          {linkError}
        </p>
      )}
    </section>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PlanUsageApp />
  </StrictMode>,
);
