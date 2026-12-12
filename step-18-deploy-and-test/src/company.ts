// A company's life from inside the connector (book lesson 18.14): which
// companies the user belongs to, inviting people, removing them.
//
// Why these don't call Better Auth's organization endpoints: those expect a
// signed-in browser session (a cookie), and an MCP request carries the
// connector's OAuth access token instead. So the tools write through Better
// Auth's own database adapter, the same layer its endpoints use, and do the
// endpoints' checks themselves:
//   - the company is always ctx.orgId, from the tenant context, never input;
//   - the caller must be an admin of it, checked by the tool before calling
//     anything here, from the role read on this very request.
// Accepting an invitation is different: the invitee does that in a browser,
// signed in, on the server's /accept-invitation page, which does use the
// plugin's endpoint and all of its checks (see TENANCY.md for the limit).
import type { Auth } from "./auth";
import type { TenantContext } from "./tenant";

// Better Auth's organization plugin default: an invitation lasts 48 hours.
const INVITATION_TTL_MS = 48 * 60 * 60 * 1000;
// A cap on open invitations per company, so a runaway loop (or a confused
// model) can't fill the table.
const MAX_PENDING_INVITATIONS = 50;

interface UserRow {
  id: string;
  email: string;
}
interface MemberRow {
  id: string;
  userId: string;
  role: string;
}
interface InvitationRow {
  id: string;
  email: string;
  role: string;
  status: string;
  expiresAt: Date | string;
}

const adapterOf = async (auth: Auth) => (await auth.$context).adapter;

export interface MyCompany {
  name: string;
  role: string;
  current: boolean;
}

// Every company the user belongs to, oldest membership first, marking the one
// this connection speaks for. Only names and roles: the model doesn't need
// company IDs, and nothing it could do with one would change the company.
export async function listMyCompanies(authDb: D1Database, ctx: TenantContext): Promise<MyCompany[]> {
  const { results } = await authDb
    .prepare(
      `select o."id", o."name", m."role"
         from "member" m join "organization" o on o."id" = m."organizationId"
        where m."userId" = ?
        order by m."createdAt"
        limit 50`,
    )
    .bind(ctx.userId)
    .all<{ id: string; name: string; role: string }>();
  return results.map((r) => ({ name: r.name, role: r.role, current: r.id === ctx.orgId }));
}

export type InviteResult =
  | { ok: true; invitationId: string; email: string; role: string; expiresAt: string; reused: boolean }
  | { ok: false; reason: "already_member" | "too_many_pending" };

// Invites an email address to the caller's company. If an invitation to that
// address is already open, returns it instead of making a second one, so
// calling twice is harmless.
export async function inviteMember(
  auth: Auth,
  ctx: TenantContext,
  email: string,
  role: "member" | "admin",
): Promise<InviteResult> {
  const adapter = await adapterOf(auth);
  const address = email.trim().toLowerCase();

  const user = await adapter.findOne<UserRow>({ model: "user", where: [{ field: "email", value: address }] });
  if (user) {
    const member = await adapter.findOne<MemberRow>({
      model: "member",
      where: [
        { field: "organizationId", value: ctx.orgId },
        { field: "userId", value: user.id },
      ],
    });
    if (member) return { ok: false, reason: "already_member" };
  }

  const now = Date.now();
  const pending = (
    await adapter.findMany<InvitationRow>({
      model: "invitation",
      where: [
        { field: "organizationId", value: ctx.orgId },
        { field: "status", value: "pending" },
      ],
      limit: MAX_PENDING_INVITATIONS + 1,
    })
  ).filter((i) => new Date(i.expiresAt).getTime() > now);

  const open = pending.find((i) => i.email.toLowerCase() === address);
  if (open) {
    return {
      ok: true,
      invitationId: open.id,
      email: address,
      role: open.role,
      expiresAt: new Date(open.expiresAt).toISOString(),
      reused: true,
    };
  }
  if (pending.length >= MAX_PENDING_INVITATIONS) return { ok: false, reason: "too_many_pending" };

  const expiresAt = new Date(now + INVITATION_TTL_MS);
  const created = await adapter.create<Omit<InvitationRow, "id"> & Record<string, unknown>, InvitationRow>({
    model: "invitation",
    data: {
      organizationId: ctx.orgId,
      email: address,
      role,
      status: "pending",
      expiresAt,
      createdAt: new Date(now),
      inviterId: ctx.userId,
    },
  });
  return { ok: true, invitationId: created.id, email: address, role, expiresAt: expiresAt.toISOString(), reused: false };
}

export type RemoveResult =
  | { ok: true; email: string; role: string }
  | { ok: false; reason: "not_found" | "self" };

// Removes a person from the caller's company. Their membership goes, so the
// /mcp gate refuses their very next call in this company, whatever token they
// hold. Their refresh tokens and stored consent for this company go too
// (book lesson 18.14), so their app can't quietly get a new token for it.
// Their account, and their other companies, are untouched.
export async function removeMember(auth: Auth, ctx: TenantContext, email: string): Promise<RemoveResult> {
  const adapter = await adapterOf(auth);
  const address = email.trim().toLowerCase();
  const user = await adapter.findOne<UserRow>({ model: "user", where: [{ field: "email", value: address }] });
  // The same answer whether the address has no account at all or belongs to
  // someone in another company: the reply must not reveal who uses Stockroom
  // elsewhere (book lesson 19.10).
  if (!user) return { ok: false, reason: "not_found" };
  const member = await adapter.findOne<MemberRow>({
    model: "member",
    where: [
      { field: "organizationId", value: ctx.orgId },
      { field: "userId", value: user.id },
    ],
  });
  if (!member) return { ok: false, reason: "not_found" };
  // An admin can't remove themselves, so a company can't lose its last admin
  // this way (the caller is an admin, so another admin always remains).
  if (member.userId === ctx.userId) return { ok: false, reason: "self" };

  await adapter.delete({ model: "member", where: [{ field: "id", value: member.id }] });
  const theirs = [
    { field: "userId", value: user.id },
    { field: "referenceId", value: ctx.orgId },
  ];
  await adapter.deleteMany({ model: "oauthRefreshToken", where: theirs });
  await adapter.deleteMany({ model: "oauthAccessToken", where: theirs });
  await adapter.deleteMany({ model: "oauthConsent", where: theirs });
  return { ok: true, email: address, role: member.role };
}
