// UNIT TESTS: pure functions on their own, with no MCP request, no database
// and no binding. They run in milliseconds and try the edge cases an
// integration test can't reach cheaply. Each failure points at one function.
import { describe, expect, it } from "vitest";
import { MANAGER, ROLES, STAFF } from "../src/auth";
import { METERS } from "../src/company-usage";
import { METER_LABELS, PLANS } from "../src/plans";
import { SCOPE, scopesToRequest } from "../src/scopes";

describe("scopesToRequest: what a step-up challenge asks for", () => {
  it("keeps every scope the token holds and adds the missing one", () => {
    expect(scopesToRequest(["offline_access", SCOPE.read, SCOPE.write], [SCOPE.admin])).toEqual([
      "offline_access",
      SCOPE.read,
      SCOPE.write,
      SCOPE.admin,
    ]);
  });

  it("names each scope once, so a client that replaces its scopes loses none", () => {
    const asked = scopesToRequest([SCOPE.read, SCOPE.write], [SCOPE.write, SCOPE.read]);
    expect(asked).toEqual([SCOPE.read, SCOPE.write]);
    expect(new Set(asked).size).toBe(asked.length);
  });
});

describe("roles", () => {
  it("has exactly two, manager and staff (NOTES.md section 1)", () => {
    expect([...ROLES].sort()).toEqual([MANAGER, STAFF].sort());
    expect(MANAGER).toBe("manager");
    expect(STAFF).toBe("staff");
  });
});

describe("plans and meters", () => {
  it("gives every plan a limit, and a label, for every meter the usage counter keeps", () => {
    for (const meter of METERS) {
      expect(METER_LABELS[meter], meter).toBeTruthy();
      for (const plan of Object.values(PLANS)) expect(plan.limits[meter], `${plan.id} ${meter}`).toBeGreaterThan(0);
    }
    expect(Object.keys(PLANS.starter.limits).sort()).toEqual([...METERS].sort());
  });

  it("raises every limit from one plan to the next", () => {
    const [starter, team, business] = [PLANS.starter, PLANS.team, PLANS.business];
    for (const meter of METERS) {
      expect(team.limits[meter]).toBeGreaterThan(starter.limits[meter]);
      expect(business.limits[meter]).toBeGreaterThan(team.limits[meter]);
    }
  });
});
