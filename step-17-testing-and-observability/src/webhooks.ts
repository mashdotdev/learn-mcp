// WEBHOOK DELIVERY (step 15): checking a subscriber's callback URL, signing
// what we send, and sending it.
//
// A webhook makes OUR server send a request to an address a client chose. An
// attacker who could choose it would use us to reach places they can't:
// metadata services, admin panels on private networks, localhost. So every
// address is checked here, by us, rather than trusting the platform to block
// internal addresses:
//   - https only, on the default port, with no user name or password in it;
//   - the host's addresses (an IP written in the URL, or every A and AAAA
//     record DNS returns for its name) must all be public: none private,
//     loopback, link-local, shared, documentation, multicast or reserved
//     (the IANA special-purpose registries);
//   - checked when the client subscribes AND again before every delivery, so
//     a name that pointed somewhere public at subscribe time can't be
//     switched to a private address later (DNS rebinding);
//   - redirects are never followed: a 3xx answer is a failed delivery, so a
//     public endpoint can't bounce us to a private one.
// One limit remains, and NOTES.md says so: a Worker's fetch() resolves the
// name again itself and can't be pinned to the address we checked, so a DNS
// server that answers differently a second time could still win that race.
// Cloudflare's own egress is the second guard behind ours.
//
// Signing follows Standard Webhooks (https://www.standardwebhooks.com/), as
// the MCP Events spec requires: the subscriber's own secret signs
// "<webhook-id>.<webhook-timestamp>.<body>" with HMAC-SHA256.

// The spec's fixed failure categories. Only these are ever reported back
// (in deliveryStatus or an error's data), never an endpoint's own answer, so
// an attacker can't use us to read what an internal service says.
export type DeliveryError = "connection_refused" | "timeout" | "tls_error" | "http_4xx" | "http_5xx" | "challenge_failed";

// What the network looks like to this module. Tests replace both.
export interface Network {
  fetch: typeof fetch;
  // A name's A and AAAA addresses, [] if it has none, or null if DNS
  // couldn't answer.
  resolve: (host: string) => Promise<string[] | null>;
}

// How long we wait for an endpoint before calling it a timeout.
const TIMEOUT_MS = 5000;

// --- The URL -----------------------------------------------------------------------

export type UrlCheck = { ok: true; url: URL } | { ok: false; problem: string };

// Checks what can be checked without the network.
export function checkCallbackUrl(raw: string): UrlCheck {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, problem: "delivery.url isn't a valid URL." };
  }
  if (url.protocol !== "https:") return { ok: false, problem: "delivery.url must use https." };
  if (url.username || url.password) return { ok: false, problem: "delivery.url must not contain a user name or password." };
  // URL drops a default port (":443"), so any port left is a different one.
  if (url.port) return { ok: false, problem: "delivery.url must use the default https port." };
  const host = hostOf(url);
  if (host === "localhost" || host.endsWith(".localhost") || !host.includes(".") && !host.includes(":")) {
    return { ok: false, problem: "delivery.url must name a public host." };
  }
  if (isIpLiteral(host) && !isPublicAddress(host)) {
    return { ok: false, problem: "delivery.url must not point to a private, local or reserved address." };
  }
  return { ok: true, url };
}

// The host without IPv6 brackets and without a trailing dot.
function hostOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
}

const isIpLiteral = (host: string) => /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":");

// Checks the host's addresses, as they are right now.
export async function checkAddresses(url: URL, net: Network): Promise<{ ok: true } | { ok: false; reason: "private" | "unresolvable" }> {
  const host = hostOf(url);
  if (isIpLiteral(host)) return isPublicAddress(host) ? { ok: true } : { ok: false, reason: "private" };
  const addresses = await net.resolve(host);
  if (!addresses || addresses.length === 0) return { ok: false, reason: "unresolvable" };
  // Every address must be public: a name with one public and one private
  // address could be connected to either.
  return addresses.every(isPublicAddress) ? { ok: true } : { ok: false, reason: "private" };
}

// --- Public addresses ---------------------------------------------------------------

// [first address, prefix length] of the IPv4 special-purpose blocks that are
// not globally reachable (IANA IPv4 special-purpose registry), plus multicast
// and the reserved 240/4.
const IPV4_BLOCKED: [string, number][] = [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // shared address space (carrier NAT)
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, including cloud metadata (169.254.169.254)
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay anycast (deprecated)
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, and 255.255.255.255 broadcast
];

function ipv4ToNumber(ip: string): number | null {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return null;
  return ((parts[0]! << 24) >>> 0) + (parts[1]! << 16) + (parts[2]! << 8) + parts[3]!;
}

function isPublicIpv4(ip: string): boolean {
  const n = ipv4ToNumber(ip);
  if (n === null) return false;
  return !IPV4_BLOCKED.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return ((n & mask) >>> 0) === ((ipv4ToNumber(base)! & mask) >>> 0);
  });
}

// An IPv6 address as eight 16-bit numbers, or null if it isn't one.
function parseIpv6(ip: string): number[] | null {
  let text = ip.toLowerCase();
  // A trailing IPv4 part (::ffff:192.0.2.1) becomes two groups.
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (v4) {
    const n = ipv4ToNumber(v4[1]!);
    if (n === null) return null;
    text = text.slice(0, -v4[1]!.length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

function isPublicIpv6(ip: string): boolean {
  const g = parseIpv6(ip);
  if (!g) return false;
  // An IPv4 address written as IPv6 (::ffff:a.b.c.d) is that IPv4 address.
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return isPublicIpv4(`${g[6]! >> 8}.${g[6]! & 0xff}.${g[7]! >> 8}.${g[7]! & 0xff}`);
  }
  // Global unicast is 2000::/3. Everything outside it (::, ::1, fc00::/7
  // unique local, fe80::/10 link-local, ff00::/8 multicast, 64:ff9b::/96
  // NAT64...) is refused.
  if ((g[0]! & 0xe000) !== 0x2000) return false;
  // Inside it, the special-purpose blocks: 2001::/23 (IETF protocol
  // assignments, Teredo), 2001:db8::/32 (documentation), 2002::/16 (6to4,
  // which can wrap any IPv4 address) and 3fff::/20 (documentation).
  if (g[0] === 0x2001 && g[1]! < 0x0200) return false;
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false;
  if (g[0] === 0x2002) return false;
  if (g[0] === 0x3fff && g[1]! < 0x1000) return false;
  return true;
}

export function isPublicAddress(ip: string): boolean {
  return ip.includes(":") ? isPublicIpv6(ip) : isPublicIpv4(ip);
}

// --- DNS -----------------------------------------------------------------------

// The real resolver: DNS over HTTPS (Cloudflare's public resolver, JSON API).
// null if it can't answer, [] if the name has no address.
async function resolveWithDoh(host: string): Promise<string[] | null> {
  const ask = async (type: "A" | "AAAA") => {
    const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { Status?: number; Answer?: { type: number; data: string }[] };
    // 0 is NOERROR; 3 is NXDOMAIN (no such name: no addresses).
    if (json.Status === 3) return [];
    if (json.Status !== 0) return null;
    // Only address records: 1 is A, 28 is AAAA (CNAMEs along the way are
    // followed by the resolver and listed too, as type 5).
    return (json.Answer ?? []).filter((a) => a.type === 1 || a.type === 28).map((a) => a.data);
  };
  try {
    const [a, aaaa] = await Promise.all([ask("A"), ask("AAAA")]);
    if (a === null || aaaa === null) return null;
    return [...a, ...aaaa];
  } catch {
    return null;
  }
}

export const REAL_NETWORK: Network = { fetch: (...args) => fetch(...args), resolve: resolveWithDoh };

// --- Secrets and signatures ------------------------------------------------------

// The subscriber's secret: "whsec_" + base64 of 24 to 64 random bytes. The
// client makes it; we never do. Returns the key bytes, or null if it isn't
// one (the spec says to refuse it with InvalidParams).
export function secretBytes(secret: string): Uint8Array | null {
  const m = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(secret);
  if (!m) return null;
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(m[1]!), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
  return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
}

const toBase64 = (bytes: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(bytes)));

// "v1,<base64 HMAC-SHA256>" over "<id>.<timestamp>.<body>": the
// webhook-signature value for one secret.
export async function sign(secret: string, id: string, timestamp: number, body: string): Promise<string> {
  const key = secretBytes(secret);
  if (!key) throw new Error("Not a whsec_ secret.");
  const hmac = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", hmac, new TextEncoder().encode(`${id}.${timestamp}.${body}`));
  return `v1,${toBase64(mac)}`;
}

// The webhook-id of one event on one subscription: the same on every retry,
// different for each subscription, made only of characters a header allows.
// The spec says not to use the eventId itself, which is shared by every
// subscription the event goes to.
export async function webhookId(subscriptionId: string, eventId: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${subscriptionId}:${eventId}`));
  return `msg_${toBase64(hash).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "").slice(0, 32)}`;
}

// A control message's webhook-id: msg_<type>_<random>.
export function controlId(type: "verification" | "terminated" | "gap"): string {
  return `msg_${type}_${crypto.randomUUID().replace(/-/g, "")}`;
}

// --- Sending -----------------------------------------------------------------------

export type PostResult =
  | { ok: true; status: number; body: string }
  | { ok: false; error: DeliveryError; retryable: boolean; status?: number };

// The most of a receiver's answer we ever read.
export const MAX_ANSWER_BYTES = 4096;

// The first `limit` bytes of a response body as text; the rest is never read
// (the stream is cancelled). Errors read as "".
export async function readAtMost(res: Response, limit: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      const part = value.subarray(0, limit - size);
      chunks.push(part);
      size += part.length;
    }
  } catch {
    return "";
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.length;
  }
  return new TextDecoder().decode(all);
}

// POSTs one signed body to a callback URL. The URL and its addresses are
// checked again first, every time. `secrets` is the current secret, plus the
// previous one during a rotation (both signatures are sent).
export async function postSigned(
  rawUrl: string,
  body: string,
  headers: { webhookId: string; subscriptionId: string; secrets: string[] },
  net: Network = REAL_NETWORK,
): Promise<PostResult> {
  const checked = checkCallbackUrl(rawUrl);
  if (!checked.ok) return { ok: false, error: "connection_refused", retryable: false };
  const addresses = await checkAddresses(checked.url, net);
  if (!addresses.ok) {
    // A private address is refused for good; a DNS hiccup may pass.
    return { ok: false, error: "connection_refused", retryable: addresses.reason === "unresolvable" };
  }

  const timestamp = Math.floor(Date.now() / 1000);
  const signatures = await Promise.all(headers.secrets.map((s) => sign(s, headers.webhookId, timestamp, body)));
  let res: Response;
  try {
    res = await net.fetch(checked.url, {
      method: "POST",
      // A redirect is an answer, not an instruction: never followed.
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        "webhook-id": headers.webhookId,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": signatures.join(" "),
        "x-mcp-subscription-id": headers.subscriptionId,
      },
      body,
    });
  } catch (err) {
    const name = (err as Error).name;
    return { ok: false, error: name === "TimeoutError" || name === "AbortError" ? "timeout" : "connection_refused", retryable: true };
  }
  // Read a little of the answer (a verification echo is tiny), never more.
  // Step 17 (risk 3): stop reading at the limit, rather than read the whole
  // body and cut it, so a receiver can't make the Worker hold a huge one.
  const text = await readAtMost(res, MAX_ANSWER_BYTES);
  if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status, body: text };
  // 410 Gone ("don't send this again") and 413 (too large) are final, by the
  // spec; so is a redirect, which we refuse to follow.
  if (res.status === 410 || res.status === 413 || (res.status >= 300 && res.status < 400)) {
    return { ok: false, error: "http_4xx", retryable: false, status: res.status };
  }
  return { ok: false, error: res.status >= 500 ? "http_5xx" : "http_4xx", retryable: true, status: res.status };
}

// The handshake before a new (user, URL) pair gets any event: we send a
// signed one-time challenge and the endpoint must echo it back. It proves the
// endpoint wants our deliveries, so nobody can subscribe someone else's URL
// to flood it.
export async function verifyEndpoint(
  url: string,
  subscriptionId: string,
  secret: string,
  net: Network = REAL_NETWORK,
): Promise<{ ok: true } | { ok: false; error: DeliveryError }> {
  const challenge = crypto.randomUUID();
  const sent = await postSigned(
    url,
    JSON.stringify({ type: "verification", challenge }),
    { webhookId: controlId("verification"), subscriptionId, secrets: [secret] },
    net,
  );
  if (!sent.ok) return { ok: false, error: sent.error };
  let echoed: unknown;
  try {
    echoed = (JSON.parse(sent.body) as { challenge?: unknown }).challenge;
  } catch {
    return { ok: false, error: "challenge_failed" };
  }
  return typeof echoed === "string" && sameText(echoed, challenge) ? { ok: true } : { ok: false, error: "challenge_failed" };
}

// Compares in constant time, so timing reveals nothing about the challenge.
function sameText(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  return x.length === y.length && crypto.subtle.timingSafeEqual(x, y);
}
