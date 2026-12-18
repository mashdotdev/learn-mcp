-- 0005_inventory.sql
--
-- STOCKROOM INVENTORY'S BUSINESS DATA (NOTES.md section 2)
--
-- Suppliers, products, each supplier's prices, stock movements and purchase
-- orders, normalized to 3NF:
--   - every fact lives in one place: a product's name in products, a
--     supplier's price for it in supplier_products, a line's quantity in
--     purchase_order_lines;
--   - on-hand stock is NOT stored. It is the sum of a product's movements
--     (the stock_on_hand view below), so it can never disagree with them;
--   - "overdue" is not stored either: a sent order whose expected_by date has
--     passed and that isn't fully received.
--
-- One shared database (TENANCY.md). Every table starts with org_id, every
-- key includes it, and every foreign key is composite, (org_id, ...), so a
-- row can never point at another company's row even if a query forgets the
-- company. Row-level security is FORCED on every table, with the same one
-- policy as the rest of the schema: USING and WITH CHECK on app.tenant_id,
-- set per transaction by forTenant (src/db.ts).
--
-- The connector role gets only what the tools need. No DELETE anywhere:
-- products and suppliers are deactivated, purchase orders cancelled, and
-- stock movements are append-only (a mistake is corrected by another
-- movement, so the history stays true). No TRUNCATE for anyone, because
-- TRUNCATE ignores row-level security.

-- --- Suppliers ------------------------------------------------------------------

CREATE TABLE suppliers (
  org_id          text         NOT NULL CHECK (org_id <> ''),
  supplier_id     bigint       GENERATED ALWAYS AS IDENTITY,
  -- Written by a manager; shown to the model only quoted (src/untrusted.ts).
  name            text         NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  email           text         CHECK (email IS NULL OR length(email) <= 254),
  phone           text         CHECK (phone IS NULL OR length(phone) <= 40),
  -- Days from sending an order to its expected delivery. NULL: use the
  -- company's default_lead_time_days.
  lead_time_days  smallint     CHECK (lead_time_days IS NULL OR lead_time_days BETWEEN 1 AND 180),
  payment_terms   text         CHECK (payment_terms IS NULL OR length(payment_terms) <= 120),
  notes           text         CHECK (notes IS NULL OR length(notes) <= 1000),
  active          boolean      NOT NULL DEFAULT true,
  created_by      text         NOT NULL CHECK (created_by <> '' AND length(created_by) <= 64),
  created_at      timestamptz  NOT NULL DEFAULT now(),
  updated_at      timestamptz  NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, supplier_id)
);
-- Looked up by name, without regard to case: "harbor supply" finds "Harbor Supply".
CREATE UNIQUE INDEX suppliers_name_per_company ON suppliers (org_id, lower(name));

-- --- Products -------------------------------------------------------------------

CREATE TABLE products (
  org_id                 text         NOT NULL CHECK (org_id <> ''),
  product_id             bigint       GENERATED ALWAYS AS IDENTITY,
  -- The company's own stock-keeping unit, stored in capitals, e.g. HH-SCR-35.
  sku                    text         NOT NULL CHECK (sku ~ '^[A-Z0-9][A-Z0-9._-]{0,39}$'),
  name                   text         NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  -- How it is counted: each, box, kg, bag ... Quantities are whole units of it.
  unit                   text         NOT NULL DEFAULT 'each' CHECK (length(btrim(unit)) BETWEEN 1 AND 20),
  category               text         CHECK (category IS NULL OR length(btrim(category)) BETWEEN 1 AND 60),
  -- At or below this on-hand quantity the product is "low" and should be reordered.
  reorder_point          integer      NOT NULL DEFAULT 0 CHECK (reorder_point >= 0),
  -- How many to order when it is.
  reorder_qty            integer      NOT NULL DEFAULT 1 CHECK (reorder_qty > 0),
  preferred_supplier_id  bigint,
  active                 boolean      NOT NULL DEFAULT true,
  created_by             text         NOT NULL CHECK (created_by <> '' AND length(created_by) <= 64),
  created_at             timestamptz  NOT NULL DEFAULT now(),
  updated_at             timestamptz  NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, preferred_supplier_id) REFERENCES suppliers (org_id, supplier_id)
);

-- --- Each supplier's price list ---------------------------------------------------

CREATE TABLE supplier_products (
  org_id         text           NOT NULL CHECK (org_id <> ''),
  supplier_id    bigint         NOT NULL,
  product_id     bigint         NOT NULL,
  -- The supplier's own code for the product, if it has one.
  supplier_sku   text           CHECK (supplier_sku IS NULL OR length(supplier_sku) <= 40),
  -- In the company's currency (company_settings.currency).
  unit_cost      numeric(12,2)  NOT NULL CHECK (unit_cost >= 0),
  min_order_qty  integer        NOT NULL DEFAULT 1 CHECK (min_order_qty > 0),
  updated_by     text           NOT NULL CHECK (updated_by <> '' AND length(updated_by) <= 64),
  updated_at     timestamptz    NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, supplier_id, product_id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id),
  FOREIGN KEY (org_id, product_id)  REFERENCES products  (org_id, product_id)
);

-- --- Purchase orders --------------------------------------------------------------

CREATE TABLE purchase_orders (
  org_id            text         NOT NULL CHECK (org_id <> ''),
  po_id             bigint       GENERATED ALWAYS AS IDENTITY,
  -- Per company: PO-0001, PO-0002 ... Taken from company_settings.next_po_number
  -- in the transaction that creates the order.
  po_number         integer      NOT NULL CHECK (po_number > 0),
  supplier_id       bigint       NOT NULL,
  -- awaiting_approval: at or above the company's approval threshold, waiting
  --   for a manager. approved: approved, not yet sent (the Workflow sends it,
  --   prompt 6). sent: with the supplier. partially_received / received:
  --   deliveries recorded. rejected / cancelled / expired: closed, nothing
  --   (more) will arrive.
  status            text         NOT NULL CHECK (status IN ('awaiting_approval', 'approved', 'sent', 'partially_received', 'received', 'rejected', 'cancelled', 'expired')),
  note              text         CHECK (note IS NULL OR length(note) <= 500),
  created_by        text         NOT NULL CHECK (created_by <> '' AND length(created_by) <= 64),
  created_at        timestamptz  NOT NULL DEFAULT now(),
  -- The manager who approved or rejected it, and why (for a rejection).
  decided_by        text         CHECK (decided_by IS NULL OR (decided_by <> '' AND length(decided_by) <= 64)),
  decided_at        timestamptz,
  decision_note     text         CHECK (decision_note IS NULL OR length(decision_note) <= 500),
  sent_at           timestamptz,
  -- When the supplier should deliver: sent date plus the supplier's (or the
  -- company's default) lead time.
  expected_by       date,
  -- The delivery chase (prompt 6's Workflow): reminders sent, and when the
  -- order was flagged for a manager after 14 days overdue.
  reminder_count    smallint     NOT NULL DEFAULT 0 CHECK (reminder_count >= 0),
  last_reminded_at  timestamptz,
  flagged_at        timestamptz,
  closed_at         timestamptz,
  -- The caller's own key for this order, so a retried call finds the order
  -- the first call made instead of creating a second one.
  request_id        text         NOT NULL CHECK (request_id ~ '^[A-Za-z0-9_-]{8,64}$'),
  updated_at        timestamptz  NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, po_id),
  UNIQUE (org_id, po_number),
  UNIQUE (org_id, request_id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id),
  -- A sent order has a sent date and an expected date.
  CHECK (status NOT IN ('sent', 'partially_received', 'received') OR (sent_at IS NOT NULL AND expected_by IS NOT NULL))
);
CREATE INDEX purchase_orders_by_status ON purchase_orders (org_id, status);

CREATE TABLE purchase_order_lines (
  org_id             text           NOT NULL CHECK (org_id <> ''),
  po_id              bigint         NOT NULL,
  line_no            smallint       NOT NULL CHECK (line_no BETWEEN 1 AND 50),
  product_id         bigint         NOT NULL,
  quantity_ordered   integer        NOT NULL CHECK (quantity_ordered > 0),
  -- Copied from supplier_products when the order is made, so a later price
  -- change doesn't rewrite an order already sent.
  unit_cost          numeric(12,2)  NOT NULL CHECK (unit_cost >= 0),
  quantity_received  integer        NOT NULL DEFAULT 0 CHECK (quantity_received BETWEEN 0 AND quantity_ordered),
  PRIMARY KEY (org_id, po_id, line_no),
  -- A product appears once per order.
  UNIQUE (org_id, po_id, product_id),
  FOREIGN KEY (org_id, po_id)      REFERENCES purchase_orders (org_id, po_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- --- Stock movements (append-only) ------------------------------------------------

CREATE TABLE stock_movements (
  org_id       text         NOT NULL CHECK (org_id <> ''),
  movement_id  bigint       GENERATED ALWAYS AS IDENTITY,
  product_id   bigint       NOT NULL,
  -- Signed: + into the stockroom, - out of it.
  quantity     integer      NOT NULL CHECK (quantity <> 0),
  -- receive: a delivery against a purchase order. sale, damage: out.
  -- return: back in. adjustment: a correction either way. count: the
  -- difference a stock count found.
  reason       text         NOT NULL CHECK (reason IN ('receive', 'sale', 'return', 'damage', 'adjustment', 'count')),
  po_id        bigint,
  note         text         CHECK (note IS NULL OR length(note) <= 500),
  created_by   text         NOT NULL CHECK (created_by <> '' AND length(created_by) <= 64),
  created_at   timestamptz  NOT NULL DEFAULT now(),
  -- The caller's key for the action that wrote it (one delivery can write one
  -- movement per product, all with the same key).
  request_id   text         NOT NULL CHECK (request_id ~ '^[A-Za-z0-9_-]{8,64}$'),
  PRIMARY KEY (org_id, movement_id),
  UNIQUE (org_id, request_id, product_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id),
  FOREIGN KEY (org_id, po_id)      REFERENCES purchase_orders (org_id, po_id),
  -- Deliveries always name their order; nothing else does.
  CHECK ((reason = 'receive') = (po_id IS NOT NULL)),
  CHECK (reason <> 'receive' OR quantity > 0),
  CHECK (reason NOT IN ('sale', 'damage') OR quantity < 0),
  CHECK (reason <> 'return' OR quantity > 0)
);
CREATE INDEX stock_movements_by_product ON stock_movements (org_id, product_id, created_at DESC);

-- --- On-hand stock: derived, never stored -----------------------------------------
-- security_invoker: the view runs with the caller's rights, so the row-level
-- security on products and stock_movements applies through it. A plain view
-- would run as its owner and show every company's stock (the role check in
-- test/role-check.test.ts fails on one).
CREATE VIEW stock_on_hand WITH (security_invoker = true) AS
  SELECT p.org_id, p.product_id, coalesce(sum(m.quantity), 0)::integer AS on_hand
  FROM products p
  LEFT JOIN stock_movements m ON m.org_id = p.org_id AND m.product_id = p.product_id
  GROUP BY p.org_id, p.product_id;

-- --- What the connector may do ----------------------------------------------------

GRANT SELECT, INSERT, UPDATE ON suppliers, products, supplier_products, purchase_orders, purchase_order_lines TO stockroom_app;
GRANT SELECT, INSERT ON stock_movements TO stockroom_app;
GRANT SELECT ON stock_on_hand TO stockroom_app;
REVOKE DELETE, TRUNCATE ON suppliers, products, supplier_products, purchase_orders, purchase_order_lines, stock_movements FROM PUBLIC, stockroom_app;
REVOKE UPDATE ON stock_movements FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON suppliers, products, supplier_products, purchase_orders, purchase_order_lines, stock_movements FROM CURRENT_USER;

ALTER TABLE suppliers            ENABLE ROW LEVEL SECURITY;
ALTER TABLE suppliers            FORCE  ROW LEVEL SECURITY;
ALTER TABLE products             ENABLE ROW LEVEL SECURITY;
ALTER TABLE products             FORCE  ROW LEVEL SECURITY;
ALTER TABLE supplier_products    ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_products    FORCE  ROW LEVEL SECURITY;
ALTER TABLE purchase_orders      ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_orders      FORCE  ROW LEVEL SECURITY;
ALTER TABLE purchase_order_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_order_lines FORCE  ROW LEVEL SECURITY;
ALTER TABLE stock_movements      ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_movements      FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON suppliers FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON products FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON supplier_products FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON purchase_orders FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON purchase_order_lines FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON stock_movements FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (org_id = current_setting('app.tenant_id', true));
