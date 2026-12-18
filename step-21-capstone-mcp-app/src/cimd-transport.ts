// Fetches Client ID Metadata Documents (CIMD) for Better Auth's cimd() plugin.
//
// With CIMD, an AI app's client_id is an HTTPS URL to a JSON file describing
// it, and our auth server fetches that URL during sign-in. Fetching a URL the
// caller chose is a server-side request forgery (SSRF) risk, so Better Auth
// asks for a transport that resolves DNS once, rejects private addresses and
// pins the connection to the approved IP. Workers' fetch can't pin an IP.
//
// Our deviation: instead of pinning, we only ever fetch from a short list of
// exact hostnames that we trust. Pinning stops an attacker who controls a
// hostname's DNS from pointing it at a private address between the check and
// the fetch (DNS rebinding). Here the attacker can't choose the hostname, and
// they don't control the DNS of these hosts. Every other client uses Dynamic
// Client Registration instead. See step 4's NOTES.md for the full reasoning.

// Exact hostnames whose client metadata documents we fetch. Subdomains don't
// match, so a document on any other host is refused.
export const TRUSTED_CLIENT_HOSTS: ReadonlySet<string> = new Set([
  "chatgpt.com", // ChatGPT's client_id: https://chatgpt.com/oauth/.../client.json
  "claude.ai", // Claude's client metadata documents live on claude.ai
]);

// True only for an https: URL on one of the trusted hosts, with no port or
// credentials. Used both by cimd()'s allowlist hook and by the transport, so
// the transport stays safe even if it's called for a URL the hook never saw
// (cimd() also uses it for a client's jwks_uri).
export function isTrustedClientUrl(value: string | URL): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    TRUSTED_CLIENT_HOSTS.has(url.hostname)
  );
}

// The fetch-shaped transport cimd() calls. It returns redirect responses
// unfollowed, as Better Auth's Node transport does, and cimd() rejects them.
export async function workersCimdTransport(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const request = new Request(input, init);
  if (request.method !== "GET" && request.method !== "HEAD") {
    throw new TypeError(
      `Client metadata fetch refused: method ${request.method} is not allowed.`,
    );
  }
  if (!isTrustedClientUrl(request.url)) {
    throw new TypeError(
      "Client metadata fetch refused: the URL is not on a trusted client host.",
    );
  }
  return fetch(request, { redirect: "manual" });
}
