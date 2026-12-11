// Company memberships, read straight from Better Auth's "member" table in D1.
// Sign-in uses these to pick the company that goes into the access token, and
// /mcp uses them to re-check membership and role on every request, so a user
// who is removed or demoted loses that access on their next call.

export interface Membership {
  organizationId: string;
  role: string;
}

// Every company the user belongs to, oldest membership first.
export async function listMemberships(
  db: D1Database,
  userId: string,
): Promise<Membership[]> {
  const { results } = await db
    .prepare(
      `select "organizationId", "role" from "member" where "userId" = ? order by "createdAt"`,
    )
    .bind(userId)
    .all<Membership>();
  return results;
}

export interface CompanyMember {
  name: string;
  email: string;
  role: string;
  joinedAt: string;
}

// Everyone in one company, oldest member first. Capped, so a big company
// can't flood the model's context.
export async function listCompanyMembers(
  db: D1Database,
  organizationId: string,
  limit = 100,
): Promise<CompanyMember[]> {
  const { results } = await db
    .prepare(
      `select u."name", u."email", m."role", m."createdAt" as "joinedAt"
         from "member" m join "user" u on u."id" = m."userId"
        where m."organizationId" = ?
        order by m."createdAt"
        limit ?`,
    )
    .bind(organizationId, limit)
    .all<CompanyMember>();
  return results;
}

// One member of a company by email, or null. For remove_member's
// confirmation, so it can say exactly whom it will remove, and their role.
export async function findCompanyMember(
  db: D1Database,
  organizationId: string,
  email: string,
): Promise<{ email: string; role: string } | null> {
  return db
    .prepare(
      `select u."email", m."role"
         from "member" m join "user" u on u."id" = m."userId"
        where m."organizationId" = ? and u."email" = ?`,
    )
    .bind(organizationId, email.trim().toLowerCase())
    .first<{ email: string; role: string }>();
}

// The user's membership in one company, or null if they aren't a member.
export async function getMembership(
  db: D1Database,
  userId: string,
  organizationId: string,
): Promise<Membership | null> {
  return db
    .prepare(
      `select "organizationId", "role" from "member" where "userId" = ? and "organizationId" = ?`,
    )
    .bind(userId, organizationId)
    .first<Membership>();
}

// --- The tenant directory (migrations/0003_tenants.sql) ----------------------

// A new company's row: the shared tier and the shared database. Safe to run
// twice (a retried sign-up), and it never changes an existing row's tier.
export async function createTenantRow(db: D1Database, organizationId: string): Promise<void> {
  await db
    .prepare(`insert into "tenants" ("org_id", "tier", "db_binding") values (?, 'shared', 'HYPERDRIVE') on conflict ("org_id") do nothing`)
    .bind(organizationId)
    .run();
}

export interface TenantMembership {
  role: string;
  // null when the company has no tenants row: it isn't set up, so the gate
  // refuses rather than guessing a database.
  tier: string | null;
  dbBinding: string | null;
}

// Every company set up on this server, for background work that runs with no
// person behind it (step 15's outbox sweeper). IDs only.
export async function listTenantIds(db: D1Database): Promise<string[]> {
  const { results } = await db.prepare(`select "org_id" as "orgId" from "tenants" order by "org_id"`).all<{ orgId: string }>();
  return results.map((r) => r.orgId);
}

// Where a company's data lives, whoever is asking: for background work.
export async function getTenantRow(
  db: D1Database,
  organizationId: string,
): Promise<Pick<TenantMembership, "tier" | "dbBinding"> | null> {
  return db
    .prepare(`select "tier", "db_binding" as "dbBinding" from "tenants" where "org_id" = ?`)
    .bind(organizationId)
    .first<Pick<TenantMembership, "tier" | "dbBinding">>();
}

// The user's role in one company plus the company's tier and database, in
// one query: what the /mcp gate needs on every request. null if the user
// isn't a member.
export async function getTenantMembership(
  db: D1Database,
  userId: string,
  organizationId: string,
): Promise<TenantMembership | null> {
  return db
    .prepare(
      `select m."role", t."tier", t."db_binding" as "dbBinding"
         from "member" m left join "tenants" t on t."org_id" = m."organizationId"
        where m."userId" = ? and m."organizationId" = ?`,
    )
    .bind(userId, organizationId)
    .first<TenantMembership>();
}
