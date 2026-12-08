// What describe_schema reports: the business tables, their columns, keys and
// rules. Read live from Postgres's own catalog, so it always matches what the
// migrations actually built. The structure is the same for every company;
// only the row counts are per company.
import type { Db } from "./db";

export const TABLES = ["categories", "customers", "products", "orders", "order_items"] as const;
export type TableName = (typeof TABLES)[number];

// What each table means to the business, for the model.
const PURPOSE: Record<TableName, string> = {
  categories: "One row per product category the company uses.",
  customers: "One row per customer (a shop the company sells to), with their current email and city.",
  products: "One row per product, with its category and today's list price.",
  orders: "One row per order: its number, date and customer.",
  order_items:
    "One row per order line: which product, how many, and the unit price actually charged on that order (kept on purpose, so price changes don't rewrite past sales).",
};

export interface TableInfo {
  table: string;
  purpose: string;
  rowsInYourCompany: number;
  columns: { name: string; type: string; nullable: boolean }[];
  primaryKey: string[];
  foreignKeys: { columns: string[]; references: string; referencedColumns: string[] }[];
  unique: string[][];
  checks: string[];
}

export async function describeSchema(db: Db, orgId: string, only?: TableName): Promise<TableInfo[]> {
  const tables = only ? [only] : [...TABLES];
  const qualified = tables.map((t) => `public.${t}`);

  const columns = await db.query<{ table_name: string; column_name: string; data_type: string; is_nullable: string }>(
    `SELECT table_name, column_name, data_type, is_nullable
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = ANY($1::text[])
     ORDER BY table_name, ordinal_position`,
    [tables],
  );

  // Primary keys (p), foreign keys (f), unique (u) and check (c) constraints,
  // with their column names in key order.
  const constraints = await db.query<{
    table_name: string;
    kind: "p" | "f" | "u" | "c";
    definition: string;
    columns: string[];
    ref_table: string | null;
    ref_columns: string[];
  }>(
    `SELECT c.conrelid::regclass::text AS table_name,
            c.contype::text AS kind,
            pg_get_constraintdef(c.oid) AS definition,
            ARRAY(SELECT a.attname::text
                  FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, n)
                  JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
                  ORDER BY k.n) AS columns,
            CASE WHEN c.contype = 'f' THEN c.confrelid::regclass::text END AS ref_table,
            ARRAY(SELECT a.attname::text
                  FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum, n)
                  JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.attnum
                  ORDER BY k.n) AS ref_columns
     FROM pg_constraint c
     WHERE c.conrelid = ANY($1::regclass[]) AND c.contype IN ('p', 'f', 'u', 'c')
     ORDER BY table_name, c.contype, c.conname`,
    [qualified],
  );

  // How many rows the caller's company has in each table. The table names
  // come from TABLES above, never from input, so building this SQL is safe.
  const counts = await db.query<{ table_name: string; n: number }>(
    tables.map((t) => `SELECT '${t}' AS table_name, count(*)::int AS n FROM ${t} WHERE org_id = $1`).join(" UNION ALL "),
    [orgId],
  );

  return tables.map((table) => {
    const mine = constraints.rows.filter((c) => c.table_name === table);
    return {
      table,
      purpose: PURPOSE[table],
      rowsInYourCompany: counts.rows.find((r) => r.table_name === table)?.n ?? 0,
      columns: columns.rows
        .filter((c) => c.table_name === table)
        .map((c) => ({ name: c.column_name, type: c.data_type, nullable: c.is_nullable === "YES" })),
      primaryKey: mine.find((c) => c.kind === "p")?.columns ?? [],
      foreignKeys: mine
        .filter((c) => c.kind === "f")
        .map((c) => ({ columns: c.columns, references: c.ref_table ?? "", referencedColumns: c.ref_columns })),
      unique: mine.filter((c) => c.kind === "u").map((c) => c.columns),
      checks: mine.filter((c) => c.kind === "c").map((c) => c.definition),
    };
  });
}
