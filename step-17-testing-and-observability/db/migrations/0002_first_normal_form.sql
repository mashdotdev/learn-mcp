-- 0002_first_normal_form.sql
--
-- FIRST NORMAL FORM (1NF)
-- Rule: every cell holds one value of one type, and every row can be told
-- apart by a key. No lists in a cell, no repeating groups.
--
-- What breaks it in staging.flat_sales:
-- - product_name, product_category, unit_price and quantity: five rows hold
--   two values in one cell, e.g. 'Dark Chocolate 100g; Laundry Detergent 3L'
--   with prices '2.30; 12.40'. You can't total, filter or join on a list.
-- - unit_price and quantity are text because of those lists, so the database
--   can't stop '12,40' or 'ten' from being typed in.
-- - The only key is row_no, the spreadsheet's row number. It says nothing
--   about the data: nothing stops the same order line being typed twice.
--
-- The fix: one row per order line, typed columns, and a key made of the data
-- itself. An order line is "this product on this order", so the key is
-- (order_no, product_name). line_no keeps the lines in the order they were
-- typed. Customer and product details are still repeated on every row: 1NF
-- doesn't remove repetition, 2NF and 3NF do.

CREATE TABLE staging.sales_1nf (
  order_no         text          NOT NULL,
  line_no          integer       NOT NULL CHECK (line_no > 0),
  order_date       date          NOT NULL,
  customer_name    text          NOT NULL,
  customer_email   text          NOT NULL,
  customer_city    text          NOT NULL,
  product_name     text          NOT NULL,
  product_category text          NOT NULL,
  unit_price       numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  quantity         integer       NOT NULL CHECK (quantity > 0),
  -- Which spreadsheet row this line came from, so any value can be traced
  -- back to the original export.
  source_row       integer       NOT NULL,
  PRIMARY KEY (order_no, product_name),
  UNIQUE (order_no, line_no)
);

-- Split each list cell into rows. unnest() with several arrays walks them side
-- by side, so the 1st product goes with the 1st category, price and quantity.
-- If a row's lists had different lengths, unnest would pad with NULLs and the
-- NOT NULL constraints above would stop the migration: bad data fails loudly
-- instead of loading wrong. The ::numeric and ::integer casts fail the same way
-- on a value that isn't a number.
INSERT INTO staging.sales_1nf
  (order_no, line_no, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, unit_price, quantity, source_row)
SELECT
  f.order_no,
  row_number() OVER (PARTITION BY f.order_no ORDER BY f.row_no, item.n),
  f.order_date,
  f.customer_name,
  f.customer_email,
  f.customer_city,
  btrim(item.product_name),
  btrim(item.product_category),
  btrim(item.unit_price)::numeric(10,2),
  btrim(item.quantity)::integer,
  f.row_no
FROM staging.flat_sales AS f
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_name, ';'),
  string_to_array(f.product_category, ';'),
  string_to_array(f.unit_price, ';'),
  string_to_array(f.quantity, ';')
) WITH ORDINALITY AS item(product_name, product_category, unit_price, quantity, n);

-- Check the move: one 1NF row for every product in every cell, nothing lost.
DO $$
DECLARE
  expected integer := (SELECT sum(cardinality(string_to_array(product_name, ';')))
                       FROM staging.flat_sales);
  actual   integer := (SELECT count(*) FROM staging.sales_1nf);
BEGIN
  IF actual <> expected THEN
    RAISE EXCEPTION '1NF split produced % rows, expected %', actual, expected;
  END IF;
END $$;
