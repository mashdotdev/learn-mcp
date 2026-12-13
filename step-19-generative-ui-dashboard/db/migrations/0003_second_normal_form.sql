-- 0003_second_normal_form.sql
--
-- SECOND NORMAL FORM (2NF)
-- Rule: be in 1NF, and every non-key column must depend on the WHOLE key, not
-- just part of it. (Only possible to break when the key has several columns.)
--
-- What breaks it in staging.sales_1nf, whose key is (order_no, product_name):
-- - order_date, customer_name, customer_email, customer_city depend on
--   order_no alone. Every line of an order repeats them.
-- - product_category depends on product_name alone. Every sale of a product
--   repeats it.
-- - unit_price and quantity depend on the whole key (this product on this
--   order), so they stay on the line.
--
-- The fix: each fact goes to the table whose whole key it depends on:
--   orders_2nf       order_no                -> date and customer details
--   products_2nf     product_name            -> category and list price
--   order_lines_2nf  (order_no, product_name) -> line number, price, quantity
--
-- Splitting makes the spreadsheet's contradictions impossible to keep: an
-- order now has exactly one row, so it can't have two emails. Three decisions
-- the data forced, each made explicitly here rather than hidden:
-- 1. Emails are compared and stored in lowercase (order SO-10069 had both
--    orders@bluebaydeli.com and Orders@BlueBayDeli.com). Email addresses are
--    case-insensitive in practice.
-- 2. Hilltop Market moved to Round Rock on 1 July 2026 (confirmed with the
--    client). Order SO-10112 still said Austin on one line, copied down by
--    mistake, so every Hilltop order from that date says Round Rock.
-- 3. Rolled Oats was filed under 'Breakfast' once and 'Grains' everywhere
--    else. A product gets the category it was given most often.
-- If any other order still had two versions of its details after these
-- rules, the orders_2nf primary key would reject the insert and stop the
-- migration, instead of picking one silently.

CREATE TABLE staging.orders_2nf (
  order_no       text PRIMARY KEY,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL
);

CREATE TABLE staging.products_2nf (
  product_name     text          PRIMARY KEY,
  product_category text          NOT NULL,
  -- The catalog price today: a fact about the product. Not the same thing as
  -- the price a customer paid on a past order (see order_lines_2nf).
  list_price       numeric(10,2) NOT NULL CHECK (list_price >= 0)
);

CREATE TABLE staging.order_lines_2nf (
  order_no     text          NOT NULL REFERENCES staging.orders_2nf (order_no),
  product_name text          NOT NULL REFERENCES staging.products_2nf (product_name),
  line_no      integer       NOT NULL CHECK (line_no > 0),
  unit_price   numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  quantity     integer       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (order_no, product_name),
  UNIQUE (order_no, line_no)
);

-- One row per order. DISTINCT collapses the repeated copies; after decisions
-- 1 and 2 every order's copies agree, so exactly one remains.
INSERT INTO staging.orders_2nf (order_no, order_date, customer_name, customer_email, customer_city)
SELECT DISTINCT
  order_no,
  order_date,
  customer_name,
  lower(btrim(customer_email)),
  CASE
    WHEN customer_name = 'Hilltop Market' AND order_date >= DATE '2026-07-01'
      THEN 'Round Rock'
    ELSE customer_city
  END
FROM staging.sales_1nf;

-- One row per product. The list price is the price on its most recent sale:
-- the spreadsheet has no catalog, so its latest sale is the best evidence.
INSERT INTO staging.products_2nf (product_name, product_category, list_price)
SELECT
  product_name,
  mode() WITHIN GROUP (ORDER BY product_category),
  (array_agg(unit_price ORDER BY order_date DESC, order_no DESC))[1]
FROM staging.sales_1nf
GROUP BY product_name;

INSERT INTO staging.order_lines_2nf (order_no, product_name, line_no, unit_price, quantity)
SELECT order_no, product_name, line_no, unit_price, quantity
FROM staging.sales_1nf;
