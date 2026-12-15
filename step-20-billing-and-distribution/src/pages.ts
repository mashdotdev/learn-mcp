// The three pages a person sees while connecting Claude or ChatGPT:
//   /sign-in         sign in, or create an account
//   /choose-company  pick a company (only for people in more than one)
//   /consent         allow or deny the AI app
// and, outside the connection flow:
//   /accept-invitation  join a company an admin invited you to (step 7)
//   /plans              the three plans and how to upgrade (step 20)
//   /billing/done       where Stripe Checkout sends a payer back (step 20)
//
// Better Auth redirects to each page with a signed copy of the OAuth request
// in the query string. The page sends that back unchanged as oauth_query, and
// Better Auth checks the signature and answers with the next URL to go to.
// Plain HTML and a small script, so there's nothing to build or bundle.
import { formatPrice, PLANS } from "./plans";
import { SCOPE_DESCRIPTIONS } from "./scopes";

const PAGES: Record<string, { title: string; body: string; script: string }> = {
  "/sign-in": {
    title: "Sign in to Stockroom",
    body: `
      <h1>Sign in to Stockroom</h1>
      <p class="muted">to connect your AI app to your Stockroom sales data.</p>
      <form id="form">
        <label id="name-row" hidden>Name <input name="name" autocomplete="name" maxlength="100"></label>
        <label>Email <input name="email" type="email" autocomplete="email" required></label>
        <label>Password <input name="password" type="password" autocomplete="current-password" minlength="8" required></label>
        <button id="submit">Sign in</button>
      </form>
      <p><a href="#" id="toggle">New here? Create an account</a></p>`,
    script: `
      let signUp = false;
      const form = document.getElementById("form");
      document.getElementById("toggle").onclick = (e) => {
        e.preventDefault();
        signUp = !signUp;
        document.getElementById("name-row").hidden = !signUp;
        form.name.required = signUp;
        form.password.autocomplete = signUp ? "new-password" : "current-password";
        document.getElementById("submit").textContent = signUp ? "Create account" : "Sign in";
        e.target.textContent = signUp ? "Already have an account? Sign in" : "New here? Create an account";
      };
      form.onsubmit = (e) => {
        e.preventDefault();
        const body = { email: form.email.value, password: form.password.value };
        if (signUp) body.name = form.name.value;
        run(() => post(signUp ? "/sign-up/email" : "/sign-in/email", body));
      };`,
  },
  "/choose-company": {
    title: "Choose a company",
    body: `
      <h1>Choose a company</h1>
      <p class="muted">Your AI app will work with this company's data until you reconnect.</p>
      <div id="companies">Loading…</div>`,
    script: `
      (async () => {
        const list = document.getElementById("companies");
        const res = await fetch("/api/auth/organization/list");
        const companies = res.ok ? await res.json() : [];
        list.textContent = companies.length ? "" : "Couldn't load your companies. Reload the page.";
        for (const company of companies) {
          const button = document.createElement("button");
          button.textContent = company.name;
          // Make it the session's active company, then let Better Auth
          // continue. The server checks the membership again, so editing
          // this request can't pick someone else's company.
          button.onclick = () => run(async () => {
            await post("/organization/set-active", { organizationId: company.id }, false);
            return post("/oauth2/continue", { postLogin: true });
          });
          list.append(button);
        }
      })();`,
  },
  "/consent": {
    title: "Allow access?",
    body: `
      <h1>Allow <span id="client">this app</span> to use Stockroom?</h1>
      <p class="muted">In the company you chose, until you disconnect it, it will be able to:</p>
      <ul id="scopes"></ul>
      <p id="identity"></p>
      <p class="muted">After you answer, you'll be sent to <strong id="return-to"></strong>. Only allow access if that's the AI app you're connecting.</p>
      <button id="allow">Allow</button>
      <button id="deny" class="secondary">Deny</button>`,
    script: `
      const params = new URLSearchParams(location.search);
      // Each requested scope in plain English (src/scopes.ts), and an unknown
      // one by its own name, so nothing asked for is hidden from the person.
      const SCOPE_NAMES = ${JSON.stringify(SCOPE_DESCRIPTIONS)};
      const scopeList = document.getElementById("scopes");
      for (const scope of (params.get("scope") || "").split(" ").filter(Boolean)) {
        const item = document.createElement("li");
        item.textContent = SCOPE_NAMES[scope] || scope;
        scopeList.append(item);
      }
      if (!scopeList.children.length) scopeList.textContent = "Nothing beyond knowing who you are.";
      // Anyone can register an app (open DCR) and call it "Claude", so the
      // name alone proves nothing. A client ID that is an https URL (CIMD) was
      // fetched from that domain, which does tell you who it is. These values
      // come from the signed query, so they can't be edited without breaking
      // the signature.
      const clientId = params.get("client_id") || "";
      const identity = document.getElementById("identity");
      if (clientId.startsWith("https://")) {
        identity.textContent = "Identity checked: this app is published by " + new URL(clientId).hostname + ".";
      } else {
        identity.textContent = "This app registered itself, so its name isn't verified.";
        identity.className = "warning";
      }
      try {
        const returnTo = new URL(params.get("redirect_uri") || "");
        document.getElementById("return-to").textContent = returnTo.host;
        // Step 18 (risk 5): an answer sent to this computer reaches whatever
        // program is listening on that port, and nothing proves which one
        // it is (MCP security best practices, "local redirect URIs").
        if (["localhost", "127.0.0.1", "[::1]"].includes(returnTo.hostname)) {
          const local = document.createElement("p");
          local.className = "warning";
          local.id = "localhost-warning";
          local.textContent = "This app runs on this computer (" + returnTo.host + "). Any program on this computer could be the one asking. Only allow access if you started this connection yourself just now.";
          identity.after(local);
        }
      } catch {
        document.getElementById("return-to").textContent = "an unknown address";
      }
      fetch("/api/auth/oauth2/public-client?client_id=" + encodeURIComponent(params.get("client_id") || ""))
        .then((res) => (res.ok ? res.json() : null))
        .then((client) => {
          if (client && client.client_name) document.getElementById("client").textContent = client.client_name;
        });
      document.getElementById("allow").onclick = () => run(() => post("/oauth2/consent", { accept: true }));
      document.getElementById("deny").onclick = () => run(() => post("/oauth2/consent", { accept: false }));`,
  },
  // Step 20: the plans page that every "limit reached" or "no plan" message
  // links to. It only describes the plans: payment starts from the chat
  // (upgrade_plan, for an admin), which creates a Checkout session on the
  // server for the signed-in company, never from a page anyone could open.
  "/plans": {
    title: "Stockroom plans",
    body: `
      <h1>Stockroom plans</h1>
      <p class="muted">Prices are per company, per month. Limits reset on the 1st of each month (UTC).</p>
      <table>
        <tr><th>Plan</th><th>Price</th><th>Tool calls</th><th>AI searches</th><th>Report-months</th><th>Import rows</th></tr>
        ${Object.values(PLANS)
          .map(
            (p) =>
              `<tr><td>${p.name}${p.trialDays ? ` (${p.trialDays}-day trial)` : ""}${p.dedicatedDatabase ? " with its own database" : ""}</td><td>${formatPrice(p)}</td><td>${p.limits.toolCalls.toLocaleString("en-US")}</td><td>${p.limits.aiSearches.toLocaleString("en-US")}</td><td>${p.limits.reportMonths}</td><td>${p.limits.importRows.toLocaleString("en-US")}</td></tr>`,
          )
          .join("")}
      </table>
      <p>To upgrade, an admin of your company asks the AI app: <em>"Upgrade Stockroom to the Team plan."</em> Stockroom opens a secure Stripe Checkout page in your browser. Card details go only to Stripe, never through the chat.</p>`,
    script: "",
  },
  "/billing/done": {
    title: "Payment received",
    body: `
      <h1>Thank you</h1>
      <p>Stripe has your payment details. Your company's plan changes as soon as Stripe confirms the payment, usually within a minute.</p>
      <p class="muted">You can close this tab and go back to your chat. Ask "what plan are we on?" to check.</p>`,
    script: "",
  },
  // Step 7: where an invitee accepts an invitation an admin made with the
  // invite_member tool (the admin sends them this link; the server sends no
  // email). The person signs in here, in their browser, and accepting goes
  // through Better Auth's own organization endpoints with all their checks:
  // the signed-in email must be the invited one, and it must be verified
  // (requireEmailVerificationOnInvitation in src/auth.ts). See TENANCY.md.
  "/accept-invitation": {
    title: "Join a company on Stockroom",
    body: `
      <h1>Join a company on Stockroom</h1>
      <div id="signin" hidden>
        <p class="muted">Sign in with the email address the invitation was sent to.</p>
        <form id="form">
          <label id="name-row" hidden>Name <input name="name" autocomplete="name" maxlength="100"></label>
          <label>Email <input name="email" type="email" autocomplete="email" required></label>
          <label>Password <input name="password" type="password" autocomplete="current-password" minlength="8" required></label>
          <button id="submit">Sign in</button>
        </form>
        <p><a href="#" id="toggle">New here? Create an account</a></p>
      </div>
      <div id="invite" hidden>
        <p id="summary"></p>
        <button id="accept">Accept and join</button>
        <button id="reject" class="secondary">Decline</button>
      </div>
      <p id="done" hidden></p>`,
    script: `
      const invitationId = new URLSearchParams(location.search).get("id") || "";
      const show = (id) => { for (const s of ["signin", "invite", "done"]) document.getElementById(s).hidden = s !== id; };
      const finish = (text) => { document.getElementById("done").textContent = text; show("done"); };
      const errorBox = document.getElementById("error");
      async function load() {
        errorBox.textContent = "";
        if (!invitationId) return finish("This link has no invitation in it. Ask the admin who invited you for the full link.");
        const session = await fetch("/api/auth/get-session").then((r) => (r.ok ? r.json() : null)).catch(() => null);
        if (!session || !session.user) return show("signin");
        const res = await fetch("/api/auth/organization/get-invitation?id=" + encodeURIComponent(invitationId));
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          // Wrong account, unverified email, expired or unknown invitation:
          // Better Auth's message says which.
          errorBox.textContent = (data.message || "This invitation can't be opened.") +
            " You are signed in as " + session.user.email + ".";
          return show("signin");
        }
        document.getElementById("summary").textContent =
          data.inviterEmail + " invited you (" + session.user.email + ") to join " + data.organizationName + " as " + data.role + ".";
        show("invite");
      }
      let signUp = false;
      const form = document.getElementById("form");
      document.getElementById("toggle").onclick = (e) => {
        e.preventDefault();
        signUp = !signUp;
        document.getElementById("name-row").hidden = !signUp;
        form.name.required = signUp;
        document.getElementById("submit").textContent = signUp ? "Create account" : "Sign in";
        e.target.textContent = signUp ? "Already have an account? Sign in" : "New here? Create an account";
      };
      form.onsubmit = async (e) => {
        e.preventDefault();
        const body = { email: form.email.value, password: form.password.value };
        if (signUp) body.name = form.name.value;
        try {
          await post(signUp ? "/sign-up/email" : "/sign-in/email", body, false);
          await load();
        } catch (err) { errorBox.textContent = err.message; }
      };
      document.getElementById("accept").onclick = async () => {
        try {
          await post("/organization/accept-invitation", { invitationId }, false);
          finish("You've joined the company. To use it from Claude or ChatGPT, disconnect the Stockroom connector, connect again, and choose this company when asked.");
        } catch (err) { errorBox.textContent = err.message; }
      };
      document.getElementById("reject").onclick = async () => {
        try {
          await post("/organization/reject-invitation", { invitationId }, false);
          finish("Invitation declined.");
        } catch (err) { errorBox.textContent = err.message; }
      };
      load();`,
  },
};

// Shared by every page: POST to Better Auth with the signed OAuth request
// attached, then follow the URL it returns.
const SHARED_SCRIPT = `
  const oauthQuery = location.search.slice(1);
  async function post(path, body, withOAuthQuery = true) {
    const res = await fetch("/api/auth" + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(withOAuthQuery ? { ...body, oauth_query: oauthQuery } : body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error_description || "Something went wrong. Please try again.");
    return data;
  }
  async function run(action) {
    const error = document.getElementById("error");
    error.textContent = "";
    try {
      const data = await action();
      if (data && data.url) location.href = data.url;
      else error.textContent = "Done. You can close this window.";
    } catch (e) {
      error.textContent = e.message;
    }
  }`;

const STYLE = `
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 26rem; margin: 4rem auto; padding: 0 1rem; color-scheme: light dark; }
  label { display: block; margin: 0 0 .75rem; }
  input { display: block; width: 100%; box-sizing: border-box; padding: .5rem; margin-top: .25rem; font: inherit; }
  button { display: block; width: 100%; padding: .6rem; margin: .5rem 0; font: inherit; cursor: pointer; }
  .muted { opacity: .75; }
  #error, .warning { color: #d33; }
  table { border-collapse: collapse; width: 100%; font-size: .9rem; margin: 1rem 0; }
  th, td { text-align: left; padding: .35rem .4rem; border-bottom: 1px solid color-mix(in srgb, currentColor 20%, transparent); }`;

// Returns the page for this path, or null if the path isn't one of ours.
export function renderPage(pathname: string): Response | null {
  const page = PAGES[pathname];
  if (!page) return null;
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${page.title}</title>
<style>${STYLE}</style>
</head>
<body>
${page.body}
<p id="error" role="alert"></p>
<script>${SHARED_SCRIPT}${page.script}</script>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // These pages grant access, so no other site may frame them
      // (clickjacking), and they load nothing from anywhere else.
      "content-security-policy":
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "cache-control": "no-store",
    },
  });
}
