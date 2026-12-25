// CONFIRMATIONS FOR DESTRUCTIVE TOOLS (step 18, SECURITY.md risk 1).
//
// A tool that deletes, overwrites, publishes or can't be undone asks the
// person, not the model, before it acts: they must type a word the tool names
// (or the exact email, or document name) into a form their app shows. A
// prompt-injected model can call the tool, but it can't fill in that form.
//
// Two ways to ask, decided per request from the client's declared
// capabilities (protocol 2026-07-28, which declares them on every request):
//
//   1. Form elicitation (multi round-trip). The first call returns
//      `input_required` with a form-mode elicitation and a sealed
//      `requestState`. The client shows the form, then retries the call with
//      the person's answer in `inputResponses` and the same `requestState`.
//   2. Two calls, for clients that can't show a form. The first call does
//      nothing and returns a summary plus a sealed `confirmation_token`. The
//      second call must send that token back, with what the person typed in
//      `confirm`.
//
// Both seals come from MCP SDK v2's createRequestStateCodec: an HMAC-SHA256
// over the payload and an expiry (CONFIRM_TTL_SECONDS), checked in constant
// time, under the REQUEST_STATE_KEY Wrangler secret. The codec binds only
// what our bind function gives it, so confirmationBinding() below is the
// whole of what a seal is tied to. A retry is refused when its seal is
// missing, altered, expired, or was made for anything else: another company,
// another person, another tool or other arguments.
//
// The form asks only for a word to type. Never a password, token, or payment
// detail: the spec forbids those in form mode (they need URL mode).
import { env } from "cloudflare:workers";
import {
  type CallToolResult,
  createRequestStateCodec,
  type InputRequiredResult,
  inputRequired,
  inputResponse,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { Settings } from "./settings";
import type { TenantContext } from "./tenant";

// --- What this request's client can do ----------------------------------------
// The client's per-request declaration (protocol 2026-07-28). Loose: other
// capabilities may sit beside these. (Moved here from step 20's
// report-tasks.ts, which Stockroom Inventory doesn't have.)
const CLIENT_CAPABILITIES_META_KEY = "io.modelcontextprotocol/clientCapabilities";
const ClientCapabilities = z.looseObject({
  extensions: z.record(z.string(), z.unknown()).optional(),
  elicitation: z.looseObject({ form: z.unknown().optional(), url: z.unknown().optional() }).optional(),
});
function clientCapabilities(mcpReq: { envelope?: object }) {
  // The SDK moves the per-request envelope keys out of _meta into
  // mcpReq.envelope, under the same names.
  const envelope: Record<string, unknown> = { ...mcpReq.envelope };
  const caps = ClientCapabilities.safeParse(envelope[CLIENT_CAPABILITIES_META_KEY]);
  return caps.success ? caps.data : {};
}

// True if it can show a form: `elicitation: { form: {} }`, or a bare
// `elicitation: {}`, which the spec reads as form support. A client that
// declared only URL mode can't.
export function clientSupportsFormElicitation(mcpReq: { envelope?: object }): boolean {
  const e = clientCapabilities(mcpReq).elicitation;
  return e !== undefined && (e.form !== undefined || e.url === undefined);
}

// True if it can open a link for the user: `elicitation: { url: {} }` (the
// Stripe Checkout page). URL mode is for anything sensitive, such as a
// payment, which must never be asked for in a form.
export function clientSupportsUrlElicitation(mcpReq: { envelope?: object }): boolean {
  return clientCapabilities(mcpReq).elicitation?.url !== undefined;
}

// How long a confirmation stays valid. Long enough to read the form and type
// a word, short enough that an old one lying in a transcript is useless.
export const CONFIRM_TTL_SECONDS = 300;

// The key of our one entry in inputRequests / inputResponses.
export const CONFIRM_KEY = "confirm";

// Which path a seal was made for. It is part of the sealed payload, so a
// form's requestState can't be sent back as a two-call token, or the reverse.
type Via = "form" | "token" | "url";
interface Sealed {
  via: Via;
}

// The two optional arguments every confirmed tool adds to its input schema,
// for the two-call path. Neither is ever part of the arguments a seal is
// bound to (they are taken out before hashing).
export const confirmationInput = {
  confirmation_token: z
    .string()
    .max(2048, { error: "confirmation_token is too long: send back exactly the token this tool returned." })
    .optional()
    .describe(
      "Only for apps that can't show a confirmation form: the confirmation_token this tool returned on the previous call. Send it back unchanged, with the same other arguments and with confirm.",
    ),
  confirm: z
    .string()
    .max(254, { error: "confirm can be at most 254 characters." })
    .optional()
    .describe("Only with confirmation_token: exactly what the user typed to confirm. Ask the user for it; never fill it in yourself."),
};

// What one confirmation asks for.
export interface ConfirmRequest {
  tool: string;
  // The tool's validated arguments, as the handler received them.
  args: Record<string, unknown>;
  // Exactly what will happen, in plain words, shown in the form (or the reply).
  summary: string;
  // What the person must type, compared without regard to case or spaces at
  // the ends: a word (CLEAR), or the exact target (an email, a document name).
  word: string;
  // The form field's label, e.g. "Type CLEAR to throw the draft away".
  label: string;
}

export type ConfirmOutcome = { ok: true } | { ok: false; result: CallToolResult | InputRequiredResult };

// --- The binding ---------------------------------------------------------------

// JSON with keys sorted at every level and undefined left out, so the same
// arguments always hash the same, whatever order the client sent them in.
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v ?? null)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// THE BIND FUNCTION'S INPUT: everything a seal is tied to, one line each.
//
//   stockroom.confirm.v1
//   org:<orgId>          the company, from the verified token
//   user:<userId>        the person, from the verified token
//   tool:<tool name>
//   args:<SHA-256 of the canonical JSON of the arguments, without
//         confirmation_token and confirm>
//
// The expiry is not here: the codec seals it into the envelope itself (exp).
// The codec stores only an HMAC tag of this text in the seal, never the text,
// so the client can't read the company or user IDs out of it. The IDs can't
// contain a newline, so no two different bindings can produce the same text.
export async function confirmationBinding(ctx: Pick<TenantContext, "orgId" | "userId">, tool: string, args: Record<string, unknown>): Promise<string> {
  const { confirmation_token: _token, confirm: _confirm, ...bound } = args;
  return ["stockroom.confirm.v1", `org:${ctx.orgId}`, `user:${ctx.userId}`, `tool:${tool}`, `args:${await sha256Hex(canonicalJson(bound))}`].join("\n");
}

// A codec for one binding. Created per call (it's cheap): the binding is
// computed before, because the codec's bind callback can't await.
// ttlSeconds is a parameter only so the tests can make an expired seal.
export function confirmationCodec(binding: string, ttlSeconds = CONFIRM_TTL_SECONDS) {
  const key = env.REQUEST_STATE_KEY;
  if (!key) throw new Error("REQUEST_STATE_KEY is not set");
  return createRequestStateCodec<Sealed>({ key, ttlSeconds, bind: () => binding });
}

// --- Refusals ------------------------------------------------------------------

type Refusal = "missing" | "altered" | "expired" | "mismatch" | "wrong_path";

function refused(tool: string, why: Refusal): ConfirmOutcome {
  const reasons: Record<Refusal, string> = {
    missing: "the confirmation came back without the sealed request state Stockroom sent with the form, so it can't be checked",
    altered: "the confirmation was altered, or wasn't issued by Stockroom",
    expired: `the confirmation expired (they last ${CONFIRM_TTL_SECONDS / 60} minutes)`,
    mismatch:
      "the confirmation was issued for a different request: another person or company, another tool, or different arguments. A confirmation only ever approves the exact call it was shown for",
    wrong_path: "the confirmation was issued for a different way of confirming (a form's state can't be used as a confirmation_token, or the reverse)",
  };
  return {
    ok: false,
    result: {
      isError: true,
      content: [
        {
          type: "text",
          text: `Refused: ${reasons[why]}. Nothing was changed. If the user still wants this, call ${tool} again without confirmation_token, so they are asked afresh.`,
        },
      ],
      structuredContent: { confirmation_refused: why },
    },
  };
}

// Opens a seal, or says why not. The codec's error messages are fixed codes:
// "malformed", "mac", "expired", "bind".
async function open(codec: ReturnType<typeof confirmationCodec>, state: string, request: ServerContext, via: Via): Promise<Refusal | null> {
  let sealed: Sealed;
  try {
    sealed = await codec.verify(state, request);
  } catch (err) {
    const code = err instanceof Error ? err.message : "";
    return code === "expired" ? "expired" : code === "bind" ? "mismatch" : "altered";
  }
  return sealed.via === via ? null : "wrong_path";
}

const typed = (text: string) => text.trim().toLowerCase();

function notMatching(tool: string, c: ConfirmRequest): ConfirmOutcome {
  return {
    ok: false,
    result: {
      isError: true,
      content: [
        {
          type: "text",
          text: `Not confirmed: what the user typed doesn't match "${c.word}", so nothing was changed. If they still want this, call ${tool} again without confirmation_token and let them confirm again.`,
        },
      ],
      structuredContent: { confirmation_refused: "not_matching" },
    },
  };
}

// --- The check -------------------------------------------------------------------

// Call at the top of a destructive tool's handler, after its permission and
// input checks and before it changes anything. { ok: true } means the person
// confirmed this exact call; otherwise return `result` as the tool's answer.
export async function confirmFirst(tenant: TenantContext, request: ServerContext, c: ConfirmRequest): Promise<ConfirmOutcome> {
  const codec = confirmationCodec(await confirmationBinding(tenant, c.tool, c.args));
  const token = c.args.confirmation_token;

  // The second of two calls: the token must open, and what was typed must match.
  if (typeof token === "string") {
    const why = await open(codec, token, request, "token");
    if (why) return refused(c.tool, why);
    const confirm = c.args.confirm;
    if (typeof confirm !== "string" || confirm.trim() === "") {
      return {
        ok: false,
        result: {
          isError: true,
          content: [{ type: "text", text: `Nothing was changed: send confirm with exactly what the user typed (${c.label}), along with confirmation_token.` }],
        },
      };
    }
    return typed(confirm) === typed(c.word) ? { ok: true } : notMatching(c.tool, c);
  }

  // A retry after the form. Its state must be there and open, and the person
  // must have accepted with the right word.
  const state = request.mcpReq.requestState<unknown>();
  const answered = request.mcpReq.inputResponses !== undefined && CONFIRM_KEY in request.mcpReq.inputResponses;
  if (state !== undefined || answered) {
    if (typeof state !== "string") return refused(c.tool, "missing");
    const why = await open(codec, state, request, "form");
    if (why) return refused(c.tool, why);
    const answer = inputResponse(request.mcpReq.inputResponses, CONFIRM_KEY);
    // No answer yet: ask again (the spec's rule for a missing response).
    if (answer.kind !== "elicit") return ask(codec, request, c);
    if (answer.action !== "accept") {
      return {
        ok: false,
        result: {
          isError: true,
          content: [{ type: "text", text: `The user ${answer.action === "decline" ? "declined" : "cancelled"} the confirmation, so nothing was changed. Don't try again unless they ask.` }],
          structuredContent: { confirmation_refused: answer.action },
        },
      };
    }
    const confirm = answer.content?.[CONFIRM_KEY];
    return typeof confirm === "string" && typed(confirm) === typed(c.word) ? { ok: true } : notMatching(c.tool, c);
  }

  // The first call.
  return ask(codec, request, c);
}

// Asks: a form if the client declared it can show one, else the two-call token.
async function ask(codec: ReturnType<typeof confirmationCodec>, request: ServerContext, c: ConfirmRequest): Promise<ConfirmOutcome> {
  const minutes = CONFIRM_TTL_SECONDS / 60;
  if (clientSupportsFormElicitation(request.mcpReq)) {
    return {
      ok: false,
      result: inputRequired({
        inputRequests: {
          [CONFIRM_KEY]: inputRequired.elicit({
            mode: "form",
            message: `${c.summary} To go ahead, ${c.label.charAt(0).toLowerCase()}${c.label.slice(1)}. To change nothing, decline.`,
            requestedSchema: {
              type: "object",
              properties: {
                [CONFIRM_KEY]: {
                  type: "string",
                  title: c.label,
                  description: `Type ${c.word} exactly.`,
                  minLength: 1,
                  maxLength: 254,
                },
              },
              required: [CONFIRM_KEY],
            },
          }),
        },
        requestState: await codec.mint({ via: "form" }, request),
      }),
    };
  }

  const token = await codec.mint({ via: "token" }, request);
  const expiresAt = new Date(Date.now() + CONFIRM_TTL_SECONDS * 1000).toISOString();
  return {
    ok: false,
    // isError: nothing was done yet, and the model must not report success.
    result: {
      isError: true,
      content: [
        {
          type: "text",
          text: `Not done yet, waiting for the user's confirmation. ${c.summary} Show the user exactly that, and ask them to ${c.label.charAt(0).toLowerCase()}${c.label.slice(1)}. Only if they do, call ${c.tool} again with exactly the same arguments plus confirmation_token "${token}" and confirm set to what they typed. The token works for ${minutes} minutes, only for this user and only for these arguments. If they don't confirm, do nothing.`,
        },
      ],
      structuredContent: { confirmation_required: true, summary: c.summary, confirm_word: c.word, confirmation_token: token, expires_at: expiresAt },
    },
  };
}

// --- Opening a link for the user (step 20, URL mode) -----------------------------
//
// For payment the user leaves the chat: the client opens a page (Stripe
// Checkout) in their browser, and the chat never sees a card number. The
// spec requires URL mode for this; a form must never ask for payment details.
//
// The first call returns `input_required` with a URL-mode elicitation and a
// sealed `requestState`, minted by the same codec and bound to the same
// company, user, tool and arguments as a confirmation. The client asks the
// user whether to open the page, then retries the call with their answer.
// That answer only says whether the page was opened: it is never taken as
// proof of payment. The plan changes only when Stripe's webhook says so.
//
// A client that declared no URL support gets the link as plain text instead
// (the tool's fallback), and so does a model that can't follow up.

export const LINK_KEY = "open_link";

export type LinkAnswer =
  // The first call (or a retry with no answer yet): open the link.
  | { kind: "ask" }
  // The user answered the elicitation that this server sealed for this call.
  | { kind: "answered"; action: "accept" | "decline" | "cancel" }
  // The retry's seal didn't open: don't act on it.
  | { kind: "refused"; result: CallToolResult };

// On a retry, reads the user's answer to the link this call sent, after
// checking the seal. On a first call, says to ask.
export async function linkAnswer(tenant: TenantContext, request: ServerContext, tool: string, args: Record<string, unknown>): Promise<LinkAnswer> {
  const state = request.mcpReq.requestState<unknown>();
  const answered = request.mcpReq.inputResponses !== undefined && LINK_KEY in request.mcpReq.inputResponses;
  if (state === undefined && !answered) return { kind: "ask" };
  // refused() always builds an error result; only its type allows ok: true.
  const deny = (why: Refusal): LinkAnswer => ({ kind: "refused", result: (refused(tool, why) as { result: CallToolResult }).result });
  if (typeof state !== "string") return deny("missing");
  const why = await open(confirmationCodec(await confirmationBinding(tenant, tool, args)), state, request, "url");
  if (why) return deny(why);
  const answer = inputResponse(request.mcpReq.inputResponses, LINK_KEY);
  if (answer.kind !== "elicit") return { kind: "ask" };
  return { kind: "answered", action: answer.action };
}

// Asks the client to open `url` for the user. Call only when
// clientSupportsUrlElicitation(request.mcpReq) is true.
export async function askToOpenLink(
  tenant: TenantContext,
  request: ServerContext,
  link: { tool: string; args: Record<string, unknown>; message: string; url: string },
): Promise<InputRequiredResult> {
  const codec = confirmationCodec(await confirmationBinding(tenant, link.tool, link.args));
  return inputRequired({
    inputRequests: { [LINK_KEY]: inputRequired.elicitUrl({ message: link.message, url: link.url }) },
    requestState: await codec.mint({ via: "url" }, request),
  });
}

// --- Decisions made on a page, not in the chat -----------------------------------
//
// Approving a purchase order spends money, and raising the approval limit
// lets later orders skip approval. A typed word isn't enough for those: in the
// two-call path the model receives both the token and the word, so it could
// confirm by itself. So for these two the tool can't act at all. It returns a
// link to /approve (src/pages.ts), where the manager signs in in their own
// browser and presses the button; src/approval-page.ts makes the change.
//
// The link holds the request, encrypted and authenticated (AES-GCM), so
// neither the chat nor the model can read or alter it. Holding the link gives
// no right to do anything: the page also needs a signed-in session of the
// very person it was made for, who is still a manager of that company.

// Longer than a typed confirmation: the person may have to sign in first.
export const APPROVAL_TTL_SECONDS = 15 * 60;

const ApprovalAction = z.discriminatedUnion("kind", [
  // `decision` and `note` are only what was asked for in the chat. The page
  // shows them, and the person's own click and note are what count.
  z.object({ kind: z.literal("order"), n: z.number().int().positive(), decision: z.enum(["approve", "reject"]), note: z.string().optional() }),
  // `base` is the settings the change was asked against: the page refuses if
  // they have changed since, so an old link can't undo a later change.
  z.object({
    kind: z.literal("settings"),
    change: z.object({ currency: z.string().optional(), approval_threshold: z.number(), default_lead_time_days: z.number().optional() }),
    base: Settings.nullable(),
  }),
]);
export type ApprovalAction = z.infer<typeof ApprovalAction>;
const ApprovalRequest = z.object({ orgId: z.string(), userId: z.string(), exp: z.number(), action: ApprovalAction });
export type ApprovalRequest = z.infer<typeof ApprovalRequest>;

// A key of its own, derived from REQUEST_STATE_KEY, so an approval link and a
// confirmation seal can never stand in for each other.
async function approvalKey(): Promise<CryptoKey> {
  const secret = env.REQUEST_STATE_KEY;
  if (!secret) throw new Error("REQUEST_STATE_KEY is not set");
  const text = new TextEncoder();
  const base = await crypto.subtle.importKey("raw", text.encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: text.encode("stockroom.approve.v1") },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

const IV_BYTES = 12;
const toBase64Url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromBase64Url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

// ttlSeconds is a parameter only so the tests can make an expired link.
export async function approvalLink(
  tenant: Pick<TenantContext, "orgId" | "userId">,
  action: ApprovalAction,
  ttlSeconds = APPROVAL_TTL_SECONDS,
): Promise<{ url: string; expiresAt: string }> {
  const exp = Date.now() + ttlSeconds * 1000;
  const request: ApprovalRequest = { orgId: tenant.orgId, userId: tenant.userId, exp, action };
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await approvalKey(), new TextEncoder().encode(JSON.stringify(request))));
  const all = new Uint8Array(IV_BYTES + sealed.length);
  all.set(iv);
  all.set(sealed, IV_BYTES);
  return { url: `${env.BETTER_AUTH_URL}/approve?request=${toBase64Url(all)}`, expiresAt: new Date(exp).toISOString() };
}

// What the link's request says, or why it can't be used.
export async function openApproval(sealed: string): Promise<{ ok: true; request: ApprovalRequest } | { ok: false; why: "altered" | "expired" }> {
  const key = await approvalKey();
  let request: ApprovalRequest;
  try {
    const all = fromBase64Url(sealed);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.slice(0, IV_BYTES) }, key, all.slice(IV_BYTES));
    request = ApprovalRequest.parse(JSON.parse(new TextDecoder().decode(plain)));
  } catch {
    return { ok: false, why: "altered" };
  }
  return request.exp > Date.now() ? { ok: true, request } : { ok: false, why: "expired" };
}

// The tool's answer when a decision belongs on the page. It never means "go
// ahead": every branch leaves things as they are.
export async function confirmOnPage(
  tenant: TenantContext,
  request: ServerContext,
  // `check` is the tool that shows whether the person has decided.
  c: { tool: string; args: Record<string, unknown>; action: ApprovalAction; summary: string; check: string },
): Promise<CallToolResult | InputRequiredResult> {
  const answer = await linkAnswer(tenant, request, c.tool, c.args);
  if (answer.kind === "refused") return answer.result;
  if (answer.kind === "answered") {
    const opened = answer.action === "accept";
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: opened
            ? `Not done yet: the user opened Stockroom's approval page but hasn't decided there. Don't say it is done. When they say they have decided, check with ${c.check}.`
            : "The user didn't open Stockroom's approval page, so nothing was changed. Don't try again unless they ask.",
        },
      ],
      structuredContent: opened ? { confirmation_required: true, summary: c.summary } : { confirmation_refused: answer.action },
    };
  }

  const { url, expiresAt } = await approvalLink(tenant, c.action);
  const minutes = APPROVAL_TTL_SECONDS / 60;
  if (clientSupportsUrlElicitation(request.mcpReq)) {
    return askToOpenLink(tenant, request, { tool: c.tool, args: c.args, url, message: `${c.summary} Open Stockroom's approval page to decide. Nothing changes until you do.` });
  }
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: `Not done yet: only the user can decide this, on Stockroom's approval page. ${c.summary} Give the user this link to open in their browser: ${url} It works for ${minutes} minutes and only for them, signed in to Stockroom. You can't decide it for them, and typing a word in the chat doesn't either. Don't say it is done. When they say they have decided, check with ${c.check}.`,
      },
    ],
    structuredContent: { confirmation_required: true, summary: c.summary, approve_url: url, expires_at: expiresAt },
  };
}
