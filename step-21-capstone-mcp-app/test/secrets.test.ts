// No secret in code, logs, errors or tool results (step 18).
//
// 1. The source and the committed config hold no secret: no connection
//    string with a real password, no key, no webhook secret, and every
//    secret is read from env, never written in.
// 2. At run time, every log line and every reply of a run of tool calls,
//    good and bad, is captured and searched for each secret the Worker
//    holds, the caller's token and the caller's email.
// 3. An error whose message carries a secret (as a driver's error can quote
//    its connection string) stays out of the reply and the log.
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseSecrets } from "../src/auth";
import { callMethod, callTool } from "./mcp";
import { connectNewUser } from "./oauth";

// Patterns that mean a real secret was written into a file.
const LEAKS: [string, RegExp][] = [
  // A connection string with a password that isn't the placeholder.
  ["connection string with a password", /postgres(?:ql)?:\/\/[^:\s/"'`]+:(?!password@|unset@)[^@\s"'`]+@/],
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["webhook secret", /whsec_[A-Za-z0-9+/=_-]{16,}/],
  ["Stripe key", /\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/],
  ["Neon API key", /\bnapi_[a-z0-9]{40,}/],
  ["JWT", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
];

// The secrets the Worker is given, by binding name. None may be a "var" in
// wrangler.jsonc (vars are committed and shown in the dashboard).
const SECRET_BINDINGS = ["BETTER_AUTH_SECRET", "BETTER_AUTH_SECRETS", "REQUEST_STATE_KEY", "HYPERDRIVE_URL", "HYPERDRIVE_ENT_RETAILER_URL", "DATABASE_URL", "DATABASE_URL_ENT_RETAILER", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"];

describe("no secret in the code or the committed config", () => {
  const files = {
    ...Object.fromEntries(Object.entries(env.SOURCE_FILES).map(([f, t]) => [`src/${f}`, t])),
    ...Object.fromEntries(Object.entries(env.WIDGET_FILES).map(([f, t]) => [`widgets/src/${f}`, t])),
    ...env.CONFIG_FILES,
  };

  it("has nothing that looks like a real secret in any file", () => {
    expect(Object.keys(files).length).toBeGreaterThan(30);
    for (const [file, text] of Object.entries(files)) {
      for (const [what, pattern] of LEAKS) expect(text.match(pattern)?.[0], `${what} in ${file}`).toBeUndefined();
    }
  });

  it("keeps every secret out of wrangler.jsonc's vars", () => {
    const vars = env.CONFIG_FILES["wrangler.jsonc"]!.match(/"vars"\s*:\s*\{([^}]*)\}/)?.[1] ?? "";
    for (const name of SECRET_BINDINGS) expect(vars, name).not.toContain(`"${name}"`);
  });

  it("puts only placeholders in .dev.vars.example", () => {
    const values = env.CONFIG_FILES[".dev.vars.example"]!
      .split("\n")
      .filter((l) => /^[A-Z_]+=/.test(l))
      .map((l) => l.slice(l.indexOf("=") + 1));
    expect(values.length).toBeGreaterThan(5);
    for (const v of values) {
      // A URL, a placeholder, or a switch such as "test": nothing random.
      expect(v, v).toMatch(/^(https?:\/\/localhost|postgresql:\/\/[a-z_]+:password@|replace-with-|test$|[0-9]:replace-with-)/);
    }
  });

  it("reads secrets from env only, and never logs or returns a whole env", () => {
    for (const [file, text] of Object.entries(env.SOURCE_FILES)) {
      // A secret's value is never compared or built from a literal.
      for (const name of SECRET_BINDINGS) expect(text, `${file}: ${name} assigned a literal`).not.toMatch(new RegExp(`${name}\\s*[:=]\\s*["'\`]`));
      expect(text, `${file} logs env`).not.toMatch(/console\.\w+\([^)]*\benv\b(?!\.)/);
      expect(text, `${file} stringifies env`).not.toMatch(/JSON\.stringify\(\s*env\s*\)/);
      // A log line carries an error's name or code, never its message, which
      // can quote row values or a connection string (lesson 19.10).
      expect(text, `${file} logs an error message`).not.toMatch(/console\.\w+\([^;]*\.message\b/);
    }
  });
});

describe("BETTER_AUTH_SECRETS, for rotating the auth secret", () => {
  const a = "a".repeat(32);
  const b = "b".repeat(40);
  it("reads versions newest first", () => {
    expect(parseSecrets(`2:${b},1:${a}`)).toEqual([
      { version: 2, value: b },
      { version: 1, value: a },
    ]);
  });
  it("refuses a malformed list, without echoing the secret", () => {
    for (const bad of [a, `x:${a}`, "1:short", `:${a}`, `-1:${a}`]) {
      expect(() => parseSecrets(bad), bad).toThrow(/^BETTER_AUTH_SECRETS must be/);
      try {
        parseSecrets(bad);
      } catch (err) {
        expect((err as Error).message).not.toContain(a);
      }
    }
  });
});

describe("no secret in logs, errors or tool results at run time", () => {
  afterEach(() => vi.restoreAllMocks());

  // Every console line written while fn runs, plus what fn returns.
  async function capture(fn: () => Promise<unknown[]>): Promise<string> {
    const lines: string[] = [];
    for (const level of ["log", "error", "warn", "info", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(args.map((a) => (typeof a === "string" ? a : a instanceof Error ? `${a.name}: ${a.message}\n${a.stack}` : JSON.stringify(a))).join(" "));
      });
    }
    const replies = await fn();
    // The audit rows are written in the background; let them finish, so
    // their log lines (if any) are captured too.
    await new Promise((r) => setTimeout(r, 200));
    return [...lines, ...replies.map((r) => JSON.stringify(r))].join("\n");
  }

  // The secret values themselves, and the password inside each connection
  // string (which could appear without the rest of the URL).
  function secretsHeld(): string[] {
    const values: string[] = [];
    const e = env as unknown as Record<string, unknown>;
    for (const name of SECRET_BINDINGS) {
      const v = e[name];
      if (typeof v !== "string" || v.length < 8) continue;
      values.push(v);
      const password = v.match(/^postgres(?:ql)?:\/\/[^:]+:([^@]+)@/)?.[1];
      if (password && password.length >= 8) values.push(decodeURIComponent(password));
    }
    return values;
  }

  it("never shows a secret, the token or the user's email, on good calls and bad ones", async () => {
    const user = await connectNewUser("Sadie Secret");
    const invited = `invitee-${crypto.randomUUID()}@example.com`;
    const all = await capture(async () => [
      await callTool(user.token, "list_my_companies", {}),
      await callTool(user.token, "add_to_draft", { items: [{ product: "Saffron 1g", quantity: 1 }] }),
      await callTool(user.token, "view_draft", {}),
      // A tool that asks to confirm (the sealed token goes back to the
      // client on purpose, so only its secret key is checked), then one
      // that takes an email.
      await callTool(user.token, "invite_member", { email: invited }, undefined, { confirm: false }),
      await callTool(user.token, "invite_member", { email: invited }),
      // Errors: bad arguments, an unknown tool, a forged confirmation.
      await callTool(user.token, "add_to_draft", { items: "not a list" }),
      await callTool(user.token, "no_such_tool", {}),
      await callTool(user.token, "clear_draft", { confirmation_token: "forged", confirm: "CLEAR" }, undefined, { confirm: false }),
      await callMethod(user.token, "tools/list"),
      // A bad token and a tampered one: 401s.
      await (await exports.default.fetch("http://example.com/mcp", { method: "POST", headers: { Authorization: "Bearer not-a-token", "Content-Type": "application/json" }, body: "{}" })).text(),
      await (await exports.default.fetch("http://example.com/mcp", { method: "POST", headers: { Authorization: `Bearer ${user.token}x`, "Content-Type": "application/json" }, body: "{}" })).text(),
    ]);
    const held = secretsHeld();
    expect(held.length).toBeGreaterThanOrEqual(2);
    for (const secret of held) expect(all.includes(secret), "a secret the Worker holds").toBe(false);
    // The log lines (not the replies) never carry the token or an email.
    const logs = all.split("\n").filter((l) => l.includes('"event"'));
    expect(logs.length).toBeGreaterThan(5);
    for (const line of logs) {
      expect(line).not.toContain(user.token);
      expect(line).not.toContain(user.token.split(".")[2]!);
      expect(line).not.toContain(user.email);
      expect(line).not.toContain(invited);
    }
    // The token never comes back in a reply either.
    expect(all.includes(user.token)).toBe(false);
  });

  it("keeps an error's message out of the reply and the log, even when it carries a secret", async () => {
    const user = await connectNewUser("Errol Error");
    const secret = `postgresql://stockroom_app:${crypto.randomUUID()}@db.example.com/neondb`;
    // The user's Durable Object (asked for the rate limit before every tool)
    // fails the way a driver might, quoting its connection string.
    vi.spyOn(env.USER_STATE, "getByName").mockImplementation(() => {
      throw new Error(`connect ECONNREFUSED ${secret} (BETTER_AUTH_SECRET=${env.BETTER_AUTH_SECRET})`);
    });
    let reply: Awaited<ReturnType<typeof callTool>> | undefined;
    const all = await capture(async () => [(reply = await callTool(user.token, "view_draft", {}))]);
    expect(reply?.result?.isError).toBe(true);
    expect(reply?.result?.content[0]?.text).toMatch(/temporary server problem/);
    expect(all).not.toContain(secret);
    expect(all).not.toContain(env.BETTER_AUTH_SECRET);
    expect(all).not.toContain("ECONNREFUSED");
    // The log says what failed, by the error's name only.
    expect(all).toMatch(/"event":"tool_call".*"tool":"view_draft","outcome":"failed".*"error":"Error"/);
  });
});
