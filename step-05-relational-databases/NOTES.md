# Step 05 notes: Neon Postgres and normalization

**Live `/mcp` URL:** <https://learn-mcp-step-05.mashrtx7.workers.dev/mcp>

Deployed on 2026-12-02 against the `step-05` Neon branch. The branch started with no tables, and all four migrations ran cleanly on it (`npm run db:status`: 4 applied, 0 pending).

## Setup

- **Neon:** project `learn-mcp`, with branch `step-05` (from `main`) and branch `step-05-dev` (from `step-05`) for experiments. Local runs, tests and migrations use `step-05-dev`, through `DATABASE_URL` in `.dev.vars`. The deployed Worker uses `step-05`, through the `DATABASE_URL` Wrangler secret. Both strings use the pooled endpoint and `sslmode=verify-full`.
- **Auth** stays in D1, in its own `learn-mcp-step-05-auth` database, so step 4 is untouched.
- **Driver:** `pg` (node-postgres), over TCP. `src/db.ts` exports `withDb(fn)`, which opens a connection for one request and always closes it. Step 6 points it at Hyperdrive instead.
- **Migrations:** `npm run db:migrate` applies `db/migrations/NNNN_name.sql` in order, each in its own transaction, and records each file in `schema_migrations` with a checksum. It refuses to run if an applied file was edited. `npm run db:status` lists each file as applied or pending.

## The starting point: one flat spreadsheet

`0001_flat_sales.sql` loads `staging.flat_sales`, a year of a distributor's sales (Dec 2025 to Nov 2026). It has 422 rows across 167 orders, one row per order line. Every row repeats the customer's name, email and city and the product's name, category and price. Like any spreadsheet typed in by people, it has flaws:

- Five rows put two products in one cell, for example `'Dark Chocolate 100g; Laundry Detergent 3L'` with prices `'2.30; 12.40'`.
- Hilltop Market moved from Austin to Round Rock on 1 July, but one August row still says Austin.
- One Blue Bay Deli row has its email typed as `Orders@BlueBayDeli.com`.
- One Rolled Oats row is filed under `Breakfast` instead of `Grains`.
- Saffron 1g was sold exactly once.

### The three anomalies (prompt 4)

Each was demonstrated with queries inside a transaction that was then rolled back.

| Anomaly | What happened | Why |
|---|---|---|
| **Update** | Hilltop Market has 32 rows saying Austin and 30 saying Round Rock, and the date ranges overlap. Changing Blue Bay's email on its latest order only left the company with three different emails. | One fact is stored once per row, so changing it means finding every copy. |
| **Insert** | Adding a new product (Maple Syrup) or a new customer (Coastal Grocers) before anyone orders fails: `null value in column "order_no" violates not-null constraint`. | A row means "an order line", so a product or customer with no order has nowhere to live. |
| **Delete** | Deleting order SO-10050 (cancelled) removed the only record that Saffron exists, along with its category and its price. | Facts about the product lived only inside an order. |

The common cause is that each row mixes facts about three different things: the order, the customer and the product.

## 1NF: one value per cell (`0002_first_normal_form.sql`)

**Rule:** every cell holds one value of one type, and every row is identified by a key.

**What breaks it:**
- `product_name`, `product_category`, `unit_price` and `quantity` hold lists in five rows.
- `unit_price` and `quantity` are text, so `'ten'` could be typed in.
- The only key is the spreadsheet row number, which says nothing about the data.

**Migration:** `staging.sales_1nf` has one row per order line, with typed columns (`numeric(10,2)` and `integer`, with `CHECK`s) and the key `(order_no, product_name)`. An order line is "this product on this order". The list cells are split with `unnest()` over the four lists side by side.

**Result:** 422 rows become 427, because the five list cells each split into two rows. A check at the end of the migration fails it if any product is lost. Customer and product details are still repeated: 1NF fixes atomicity, not repetition.

## 2NF: depend on the whole key (`0003_second_normal_form.sql`)

**Rule:** be in 1NF, and every non-key column must depend on the *whole* key, not just part of it.

**What breaks it** (the key is `(order_no, product_name)`):
- `order_date`, `customer_name`, `customer_email` and `customer_city` depend on `order_no` alone.
- `product_category` depends on `product_name` alone.
- Only `unit_price` and `quantity` depend on the whole key.

**Migration:** three tables, each fact under the whole key it depends on:
- `orders_2nf` (`order_no`): 167 rows
- `products_2nf` (`product_name`, adding the current `list_price`): 16 rows
- `order_lines_2nf` (`order_no, product_name`): 427 rows

**Decisions the data forced.** An order now has exactly one row, so the spreadsheet's contradictions can't all be kept. Each decision is written into the migration:
1. Emails are lowercased. Order SO-10069 had two spellings.
2. Hilltop orders from 1 July say Round Rock (the move date). Order SO-10112 had Austin copied down on one line.
3. A product gets the category it was given most often, so Rolled Oats is `Grains`.

If any other order still had two versions of its details, the `orders_2nf` primary key would reject the insert and stop the migration, rather than pick one silently.

## 3NF: nothing but the key (`0004_third_normal_form.sql`)

**Rule:** be in 2NF, and no non-key column may depend on another non-key column (no transitive dependencies).

**What breaks it:**
- In `orders_2nf`: `order_no → customer_name → customer_email, customer_city`. The email depends on the customer, not the order, so it is still stored once per order (Blue Bay Deli: 27 times).
- In `products_2nf`: the category is free text typed per product, which is how `Breakfast` crept in. Which categories a company uses, and what each is called, is a fact of its own. Strictly, `(product_name, category)` already meets 3NF, so `categories` is a design choice: renaming a category changes one row, and a category can exist before any product uses it.

**Migration:** the business tables, in the `public` schema:

| Table | One row per | Rows (demo company) |
|---|---|---|
| `categories` | category | 7 |
| `customers` | customer, with their current email and city | 12 |
| `products` | product, with its category and list price | 16 |
| `orders` | order: number, date, customer | 167 |
| `order_items` | order line: product, quantity, price paid | 427 |

A check at the end compares totals: 427 lines and **$25,172.40** of revenue, the same to the cent as the 1NF table. Normalizing changes the shape of the data, never its totals.

The flaws are gone: Hilltop Market is in Round Rock, Blue Bay Deli has one lowercase email, Rolled Oats is `Grains`, and Saffron has its own `products` row whether or not any order mentions it.

### A copy on purpose: `order_items.unit_price`

3NF says a product's price is stored once, as `products.list_price`. But the price on an order line is what the customer was charged *that day*, so it is a fact about the sale, not about the product.

Olive oil sold at **9.80** on 12 lines (February to May) and **10.90** on 22 lines (June to November), and its list price is now 10.90. If order lines looked the price up from `products`, every past invoice, and last year's revenue, would change whenever the catalog changed. So the price is copied onto the line when the sale happens, and never updated afterwards.

(You can also argue it isn't a violation at all: the price charged depends on the whole key of the line. Either way it looks like a duplicate, and keeping it is deliberate.)

The trade-off we accept is that `customers.city` is where the customer is *now*. Where an old order was delivered isn't kept. If the business needed it, a ship-to address on `orders` would be another copy on purpose.

### The company in every key (book lesson 19.7)

- Every business row has an `org_id`: the Better Auth organization (company) from step 4 that owns it.
- Every primary key starts with `org_id`, for example `orders (org_id, order_id)`.
- Every foreign key includes `org_id`, for example `orders (org_id, customer_id) REFERENCES customers (org_id, customer_id)`. An order of company A can therefore only point at a customer of company A. The database itself refuses a cross-company link, even if the application code has a bug. `test/schema.test.ts` proves this for orders → customers and for order lines → products.
- `UNIQUE` rules are per company: `(org_id, email)` and `(org_id, name)`. Two companies may each have a customer with the same email.
- Indexes on the foreign keys and on `(org_id, order_date)` all start with `org_id`, because every query filters by company.

IDs are generated by the database (identity columns). An ID is unique on its own, but the key still includes `org_id` so that foreign keys can include it too.

### Constraints

| Kind | Where | What it stops |
|---|---|---|
| `NOT NULL` | every column | missing facts, such as an order with no date |
| `CHECK` | `quantity > 0`, prices `>= 0`, emails lowercase and email-shaped, names trimmed and not empty, `order_date >= 2000-01-01`, `org_id <> ''` | values the business never allows |
| `UNIQUE` | `(org_id, email)`, `(org_id, name)` for categories and products, `(org_id, order_no)`, `(org_id, order_id, product_id)` | duplicates, such as `Orders@…` next to `orders@…`, or one product twice on an order |
| `FOREIGN KEY` | every link, always including `org_id` | links to rows that don't exist or belong to another company |
| `ON DELETE CASCADE` | `order_items → orders` | lines left behind by a cancelled order |
| `NO ACTION` (default) | `order_items → products`, `products → categories`, `orders → customers` | deleting something that still has sales (the delete anomaly, turned around) |

## ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers  ||--o{ orders : "places"
    orders     ||--|{ order_items : "contains"
    products   ||--o{ order_items : "is sold as"

    categories {
        text org_id PK
        int category_id PK
        text name "UNIQUE per company"
    }
    customers {
        text org_id PK
        int customer_id PK
        text name
        text email "UNIQUE per company, lowercase"
        text city "current city"
    }
    products {
        text org_id PK, FK
        int product_id PK
        int category_id FK
        text name "UNIQUE per company"
        numeric list_price "catalog price today"
    }
    orders {
        text org_id PK, FK
        int order_id PK
        text order_no "UNIQUE per company"
        int customer_id FK
        date order_date
    }
    order_items {
        text org_id PK, FK
        int order_id PK, FK
        int line_no PK
        int product_id FK
        int quantity "CHECK > 0"
        numeric unit_price "price paid: copy on purpose"
    }
```

Every foreign key in the diagram is a pair: `org_id` plus the ID.

## Demo data and your own company

- Migration `0004` loads the spreadsheet into the company `demo-company`.
- `npm run db:seed -- --email <you> --remote` (or `--local`) looks up your company in the auth database and copies the demo data into it. That makes your signed-in account see it through the tools. Rows are matched by natural keys (category name, customer email, product name, order number) and get new IDs in your company, so every foreign key points inside your company. Running it again adds only what's missing.
- Pair `--remote` (the deployed auth database) with the `step-05` Neon branch by setting `DATABASE_URL` for that run. Pair `--local` with `.dev.vars`.
- Tested in a rolled-back transaction: a copy into a test company gave 7 / 12 / 16 / 167 / 427 rows and the same $25,172.40. A second pass added 0 rows, and no order pointed at another company's customer.

## The tools (prompt 6)

Three tools replace the KV notes tools. They are all read-only (`readOnlyHint: true`), and `list_company_members` from step 4 stays.

| Tool | Input (all from fixed choices) | What it returns |
|---|---|---|
| `describe_schema` | optional `table`: one of the five | Each table's purpose, columns and types, primary key, foreign keys, unique rules, checks, and the caller's row count. Read live from Postgres's catalog, so it always matches the migrations. |
| `answer_business_question` | `question`: one of ten; optional `from`/`to` dates; `limit` 1–25 | Rows for that question, plus a short text summary. |
| `compare_designs` | `comparison`: `customer_details`, `product_catalog`, `revenue_by_category` or `total_revenue` | The question answered from `staging.flat_sales` and from the normalized tables, with the differences and the anomalies behind them. |

The ten questions are `monthly_revenue`, `top_products`, `top_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `price_changes`, `lapsed_customers`, `slow_moving_products` and `orders_by_weekday`.

**Never SQL from the model.** Each question is a fixed query in `src/questions.ts`. The model picks a name from an enum, and its dates and limit reach Postgres only as parameters (`$2`, `$3`, `$4`), so they can change *which* rows come back, never *what the query does*. An unknown question name is rejected by the schema with the list of valid ones. A test checks that no tool takes an input named `sql`, `query` or any company or user ID.

**Scoped to the caller's company.** `$1` is always `caller.orgId`, taken from the verified token. Every table in every query is filtered or joined on it. Tests prove the scoping: Alice's company holds the demo data and Bob's is empty. Bob gets no rows from any question, a zero count in every table and a "no sales data yet" message, never Alice's figures.

**The one shared table.** `compare_designs` reads `staging.flat_sales`, which has no `org_id`. It is the fixed demo spreadsheet from migration 0001, the same for every company, and no real company's data is ever written to it. The tool's description and every answer say so. The normalized side of each comparison is the caller's own company.

**Honest empty answers.** When a company has no sales rows, every tool says so and points to `npm run db:seed`. It never reports "0 revenue" as if that were real.

What `compare_designs` finds in the demo data:
- **`customer_details`:** Hilltop Market has 2 cities (Austin, Round Rock), and Blue Bay Deli has 2 emails. The normalized tables have one of each.
- **`total_revenue`:** the spreadsheet adds up to 24,501.10, against 25,172.40 normalized. The 671.30 gap is the 5 rows with lists in their cells, which can't be multiplied.
- **`revenue_by_category`:** every category is short in the spreadsheet, and `Breakfast` shows up as a category of its own (64.60).
- **`product_catalog`:** the spreadsheet seems to have 21 products, 5 of which are two products in one cell. Rolled Oats has two categories, and Saffron's only row is a delete anomaly waiting to happen.

How results are shaped for the model:
- Counts are cast to `int`. `pg` returns Postgres's `bigint` as a string.
- Money is rounded to cents.
- Dates are returned as `YYYY-MM-DD` text. Otherwise `pg` turns a `date` into a JavaScript `Date` at local midnight, which shifts the day outside UTC.
- Ranked questions are capped at 25 rows.

Step 6 adds row-level security, so Postgres enforces the company filter even if a query forgets it.

## Reflection

- **What I learned:** I learned how relational databases work in practice, including database normalization (1NF, 2NF, 3NF), primary and foreign keys, and how to prevent data anomalies. I also learned how composite keys with `org_id` enforce multi-tenant data isolation and how to use Neon Postgres with migrations.
- **What was hard, and how I got past it:** Understanding the differences between 1NF, 2NF and 3NF was challenging, especially identifying dependencies and deciding how to split tables. Composite keys and ensuring data isolation between organizations also required careful thinking. I got through it by working with real data, understanding the relationships and testing the database structure.
- **What I will learn next on my own:** I want to explore advanced PostgreSQL concepts, especially indexing, query optimization, transactions, joins and database performance. I also want to understand how to design scalable multi-tenant databases for real-world SaaS applications.
