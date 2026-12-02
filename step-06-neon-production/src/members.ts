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
