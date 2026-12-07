-- The tenant directory: one row per company, saying how its data is kept
-- apart (TENANCY.md) and which Hyperdrive binding reaches its database. The
-- /mcp gate reads it together with the membership row, in one query, before
-- any database is chosen, which is why it lives here in D1 beside Better
-- Auth's tables rather than in Neon. It is routing data, not business data.
--
-- The checks make the only valid rows:
--   shared     -> HYPERDRIVE              (the shared tables, under RLS)
--   enterprise -> HYPERDRIVE_ENT_<NAME>   (that company's own Neon project)
-- so a typo can't send a company to a binding that doesn't fit its tier.
create table "tenants" (
  "org_id" text not null primary key references "organization" ("id") on delete cascade,
  "tier" text not null default 'shared' check ("tier" in ('shared', 'enterprise')),
  "db_binding" text not null default 'HYPERDRIVE',
  "createdAt" date not null default (datetime('now')),
  check (
    ("tier" = 'shared' and "db_binding" = 'HYPERDRIVE')
    or ("tier" = 'enterprise' and "db_binding" glob 'HYPERDRIVE_ENT_[A-Z0-9]*' and "db_binding" not glob '*[^A-Z0-9_]*')
  )
);

-- Every company that exists already starts on the shared tier. New companies
-- get their row when they are created (organizationHooks in src/auth.ts).
insert into "tenants" ("org_id") select "id" from "organization";
