-- 0008_policy_search.sql
--
-- SEARCH BY MEANING (book lessons 19.13 to 19.16, field guide F4)
--
-- Each company's sales policies, split into passages (one numbered rule per
-- row), each stored with an embedding: 1,024 numbers from the bge-m3 model on
-- Workers AI, so that rules with a similar meaning to a question can be found
-- even when they use different words. Product descriptions get the same
-- treatment, so products can be found by what they are for.
--
-- Where the vectors live: in the same tables as the text they came from, in
-- the same database as the rest of the company's business data, under the same
-- row-level security. No separate vector database, no second copy of anyone's
-- data, no second place to enforce tenancy. Like every migration it runs on
-- every tenant database (npm run db:migrate:all), so an enterprise company's
-- policies and their vectors live only in its own Neon project.
--
-- The company and the embedding are on the SAME row (lesson 19.13). With the
-- embeddings in a table of their own, a nearest-neighbour index picks its
-- candidates from every company first and the company filter throws most of
-- them away, so "the 3 nearest" can quietly come back as 1. Here org_id leads
-- every key, exactly like the tables in 0004.

-- pgvector: the `vector` column type and the distance operators (<=> is cosine
-- distance). Installed per database, not per project, which is why it is in a
-- migration that runs on each tenant database. Its functions are ordinary
-- (none is SECURITY DEFINER), so role-check.test.ts's rules still hold.
CREATE EXTENSION IF NOT EXISTS vector;

-- One row per document a company has loaded, e.g. its discount policy.
CREATE TABLE policy_documents (
  org_id      text        NOT NULL CHECK (org_id <> ''),
  document_id integer     GENERATED ALWAYS AS IDENTITY,
  -- The short name a citation uses and a reload matches on, e.g. 'discounts'.
  slug        text        NOT NULL CHECK (slug ~ '^[a-z0-9-]{1,60}$'),
  title       text        NOT NULL CHECK (title <> '' AND length(title) <= 120),
  -- Goes up by one each time the document is replaced, so an answer can say
  -- which version it cited.
  version     integer     NOT NULL DEFAULT 1 CHECK (version > 0),
  loaded_at   timestamptz NOT NULL DEFAULT now(),
  -- The Better Auth user ID of the admin who loaded it, or 'embed-script'.
  loaded_by   text        NOT NULL,
  PRIMARY KEY (org_id, document_id),
  UNIQUE (org_id, slug)
);

-- One row per rule. The citation is (document, line): the rule's line number
-- in the document as written, so a person can open the document and check it.
CREATE TABLE policy_passages (
  org_id          text         NOT NULL CHECK (org_id <> ''),
  document_id     integer      NOT NULL,
  line            integer      NOT NULL CHECK (line > 0),
  content         text         NOT NULL CHECK (content <> '' AND length(content) <= 1000),
  -- vector(1024) refuses a vector of any other length, so a different model's
  -- output (1,536 numbers, say) can't be stored here by mistake.
  embedding       vector(1024) NOT NULL,
  -- Which model made the embedding. A question must be embedded by the same
  -- model to be compared with it, so search reads only rows of its own model,
  -- and a model change shows up as "re-embed" rather than as wrong answers.
  embedding_model text         NOT NULL CHECK (embedding_model <> ''),
  PRIMARY KEY (org_id, document_id, line),
  -- Replacing a document deletes its passages first; dropping the document
  -- takes its passages with it.
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- Products, found by what they are for ("something to clean greasy pans").
-- The embedding is filled in later by `npm run embed`, so both columns start
-- empty, and they are set or cleared together.
ALTER TABLE products
  ADD COLUMN description                 text CHECK (description <> '' AND length(description) <= 500),
  ADD COLUMN description_embedding       vector(1024),
  ADD COLUMN description_embedding_model text,
  ADD CONSTRAINT products_embedding_has_model
    CHECK ((description_embedding IS NULL) = (description_embedding_model IS NULL));

-- One plain sentence per sample product. Matched by name, so every company
-- that copied the demo catalogue (npm run db:seed) gets them too. This runs as
-- the owner, which bypasses row-level security (0006), so it reaches every
-- company's rows. New copies get the description from src/demo-data.ts.
UPDATE products AS p
SET description = d.description
FROM (VALUES
  ('Arabica Coffee Beans 1kg',  'Whole roasted arabica coffee beans for grinding and brewing a smooth morning coffee.'),
  ('Basmati Rice 5kg',          'Long-grain aromatic rice for biryani, pilaf and everyday cooking, in a family-size bag.'),
  ('Chickpeas 400g',            'Ready-cooked canned chickpeas for curries, salads and homemade hummus.'),
  ('Coconut Milk 400ml',        'Creamy canned coconut milk for curries, soups and dairy-free desserts.'),
  ('Dark Chocolate 100g',       'A bar of rich dark chocolate for snacking or melting into baking.'),
  ('Diced Tomatoes 400g',       'Canned chopped tomatoes for pasta sauces, stews and soups.'),
  ('Dish Soap 750ml',           'Washing-up liquid that cuts through grease on pots, pans and dishes.'),
  ('Extra Virgin Olive Oil 1L', 'Cold-pressed olive oil for salad dressings, drizzling and gentle cooking.'),
  ('Green Tea 100 bags',        'Green tea bags for a light, refreshing hot drink.'),
  ('Laundry Detergent 3L',      'Liquid detergent for washing clothes in the washing machine or by hand.'),
  ('Rolled Oats 1kg',           'Whole-grain rolled oats for porridge, overnight oats and baking a healthy breakfast.'),
  ('Saffron 1g',                'Premium saffron threads that give rice and desserts a golden colour and delicate aroma.'),
  ('Salted Almonds 500g',       'Roasted salted almonds, a crunchy high-protein snack.'),
  ('Sparkling Water 12-pack',   'Twelve bottles of carbonated mineral water, a sugar-free fizzy drink.'),
  ('Sunflower Oil 1L',          'Neutral cooking oil for frying, roasting and baking.'),
  ('Whole Wheat Flour 2kg',     'Whole wheat flour for baking bread, chapatis and rotis.')
) AS d (name, description)
WHERE p.name = d.name;

-- The connector may read and change policies, never TRUNCATE them (TRUNCATE
-- ignores row-level security). DELETE on passages only: replacing a document
-- removes its old rules; the document row itself is updated, not deleted.
GRANT SELECT, INSERT, UPDATE         ON policy_documents TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_passages  TO stockroom_app;
REVOKE TRUNCATE ON policy_documents, policy_passages FROM PUBLIC, stockroom_app, CURRENT_USER;

-- Row-level security, exactly as in 0006: forced, and one policy per table for
-- the connector, with the company in both USING (which rows a query sees) and
-- WITH CHECK (which rows it may write). No company set, no rows.
ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE  ROW LEVEL SECURITY;
ALTER TABLE policy_passages  ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages  FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON policy_documents FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

CREATE POLICY tenant_isolation ON policy_passages FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- No vector index yet. At a few dozen passages per company Postgres compares
-- every row exactly, which is fast and never misses. The HNSW index comes in a
-- later migration, with EXPLAIN showing when it starts to matter.
