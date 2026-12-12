-- 0011_order_draft_id.sql
--
-- WHICH DRAFT AN ORDER CAME FROM (step 11)
--
-- submit_draft saves the order here, then clears the draft in the user's
-- Durable Object. If that second part is lost (a dropped connection), the user
-- submits again, and the same draft must not become a second order. So the
-- order keeps its draft's ID, and a company can have one order per draft.
--
-- Nullable: orders recorded directly by create_order have no draft, and UNIQUE
-- allows any number of NULLs. The table's grants and row-level security
-- already cover the new column.

ALTER TABLE orders
  ADD COLUMN draft_id uuid,
  ADD CONSTRAINT orders_one_per_draft UNIQUE (org_id, draft_id);
