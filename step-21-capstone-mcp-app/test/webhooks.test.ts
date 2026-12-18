// Webhook safety and signing (src/webhooks.ts), with no network: which
// callback URLs and addresses we refuse, the subscriber's secret, the
// Standard Webhooks signature, and the IDs a receiver deduplicates by.
import { describe, expect, it } from "vitest";
import { grantTtl, subscriptionId } from "../src/event-methods";
import { checkAddresses, checkCallbackUrl, isPublicAddress, type Network, secretBytes, sign, webhookId } from "../src/webhooks";

// A network that only answers DNS: each host's addresses, from the table.
const dns = (table: Record<string, string[] | null>): Network => ({
  fetch: () => Promise.reject(new Error("no fetch in this test")),
  resolve: async (host) => table[host] ?? null,
});

describe("callback URLs", () => {
  it("accepts a plain https URL with a name for a host", () => {
    expect(checkCallbackUrl("https://hooks.example.com/mcp/events").ok).toBe(true);
  });

  it.each([
    ["http://hooks.example.com/x", "https"],
    ["https://user:pass@hooks.example.com/x", "user name or password"],
    ["https://hooks.example.com:8443/x", "default https port"],
    ["not a url", "valid URL"],
    ["https://127.0.0.1/x", ""],
    ["https://10.1.2.3/x", ""],
    ["https://169.254.169.254/latest/meta-data", ""],
    ["https://[::1]/x", ""],
    ["https://[fd00::1]/x", ""],
    ["https://[::ffff:192.168.0.1]/x", ""],
    ["https://localhost/x", ""],
  ])("refuses %s", (url, problem) => {
    const checked = checkCallbackUrl(url);
    expect(checked.ok).toBe(false);
    if (!checked.ok && problem) expect(checked.problem).toContain(problem);
  });

  it("refuses a name if ANY of its addresses is private, and a name DNS can't answer", async () => {
    const net = dns({
      "public.example.com": ["93.184.215.14", "2606:2800:21f:cb07:6820:80da:af6b:8b2c"],
      "mixed.example.com": ["93.184.215.14", "10.0.0.7"],
      "rebind.example.com": ["192.168.1.1"],
      "empty.example.com": [],
    });
    const at = (host: string) => checkAddresses(new URL(`https://${host}/`), net);
    expect(await at("public.example.com")).toEqual({ ok: true });
    expect(await at("mixed.example.com")).toEqual({ ok: false, reason: "private" });
    expect(await at("rebind.example.com")).toEqual({ ok: false, reason: "private" });
    expect((await at("empty.example.com")).ok).toBe(false);
    expect(await at("nowhere.example.com")).toEqual({ ok: false, reason: "unresolvable" });
  });
});

describe("public addresses", () => {
  it.each(["93.184.215.14", "1.1.1.1", "8.8.8.8", "2606:4700:4700::1111", "2a00:1450:4001:80b::200e"])("%s is public", (ip) => {
    expect(isPublicAddress(ip)).toBe(true);
  });

  it.each([
    "0.0.0.0", "10.0.0.1", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255",
    "192.0.0.8", "192.0.2.1", "192.168.0.1", "198.18.0.1", "198.51.100.7", "203.0.113.9", "224.0.0.1", "240.0.0.1",
    "255.255.255.255", "::", "::1", "fc00::1", "fd12:3456::1", "fe80::1", "ff02::1", "2001:db8::1", "2002:c0a8:101::1",
    "::ffff:10.0.0.1", "::ffff:127.0.0.1", "64:ff9b::a00:1", "3fff::1",
  ])("%s is not", (ip) => {
    expect(isPublicAddress(ip)).toBe(false);
  });
});

describe("secrets and signatures", () => {
  it("takes a whsec_ secret of 24 to 64 bytes, and nothing else", () => {
    const of = (n: number) => `whsec_${btoa(String.fromCharCode(...new Uint8Array(n).fill(7)))}`;
    expect(secretBytes(of(24))?.length).toBe(24);
    expect(secretBytes(of(64))?.length).toBe(64);
    expect(secretBytes(of(16))).toBeNull();
    expect(secretBytes(of(65))).toBeNull();
    expect(secretBytes("plain-password")).toBeNull();
    expect(secretBytes("whsec_not base64!")).toBeNull();
  });

  it("signs exactly like the Standard Webhooks example", async () => {
    // From the Standard Webhooks specification's own test vector.
    const signature = await sign(
      "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
      "msg_p5jXN8AQM9LWM0D4loKWxJek",
      1614265330,
      '{"test": 2432232314}',
    );
    expect(signature).toBe("v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
  });

  it("gives one webhook-id per event per subscription, the same on every retry", async () => {
    const a = await webhookId("sub_a", "11111111-1111-4111-8111-111111111111");
    expect(a).toMatch(/^msg_[A-Za-z0-9_-]{32}$/);
    expect(await webhookId("sub_a", "11111111-1111-4111-8111-111111111111")).toBe(a);
    // The same event to another subscription is another message.
    expect(await webhookId("sub_b", "11111111-1111-4111-8111-111111111111")).not.toBe(a);
  });
});

describe("subscription identity and lifetime", () => {
  it("derives the same ID from the same subscriber, URL, event and arguments, in any key order", async () => {
    const id = await subscriptionId("u1", "https://h.example.com/", "order.created", { min_total: 10, x: 1 });
    expect(id).toMatch(/^sub_[0-9a-f]{24}$/);
    expect(await subscriptionId("u1", "https://h.example.com/", "order.created", { x: 1, min_total: 10 })).toBe(id);
    expect(await subscriptionId("u2", "https://h.example.com/", "order.created", { min_total: 10, x: 1 })).not.toBe(id);
    expect(await subscriptionId("u1", "https://h.example.com/", "order.created", { min_total: 11, x: 1 })).not.toBe(id);
  });

  it("grants a day by default, never more than 7 days or less than 5 minutes", () => {
    const day = 24 * 60 * 60 * 1000;
    expect(grantTtl(undefined)).toBe(day);
    expect(grantTtl(null)).toBe(7 * day);
    expect(grantTtl(30 * day)).toBe(7 * day);
    expect(grantTtl(1000)).toBe(5 * 60 * 1000);
    expect(grantTtl(2 * 60 * 60 * 1000)).toBe(2 * 60 * 60 * 1000);
  });
});
