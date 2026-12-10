-- 0016_event_outbox.sql
--
-- THE EVENT OUTBOX (step 15)
--
-- Every event the server sends (src/events.ts) is first written here, by the
-- same transaction as the change that caused it: the order and its
-- order.created row commit together or not at all. So a rolled-back order
-- never sends an event, and a committed one always has its event saved, even
-- if the Worker dies the moment after (the transactional outbox pattern).
--
-- Publishing happens later, from this table, through the events queue
-- (src/event-consumer.ts): the publisher gives each event its place in the
-- company's stream (pub_seq) and fans it out to webhook subscribers. Polls
-- and list_recent_events read published rows only.
--
-- WHY TWO NUMBERS. seq is given when a row is written, so it follows the
-- order transactions STARTED in; a slower transaction can commit a lower seq
-- after a higher one is already visible, and a reader that resumes "after
-- seq 11" would miss seq 10 for ever. pub_seq is given by the publisher
-- under a per-company lock held until its transaction commits, so pub_seq
-- values become visible strictly in order: a cursor on pub_seq never skips.
-- pub_seq is also per company (1, 2, 3...), so a cursor reveals nothing about
-- how busy other companies are. seq never leaves the server.
--
-- The row carries the step 7 tenant envelope: the company (org_id), the
-- person whose action caused it (user_id) and the request (request_id).

CREATE TABLE event_outbox (
  org_id       text        NOT NULL CHECK (org_id <> ''),
  -- Write order, for the publisher only. Never shown to a client.
  seq          bigint      GENERATED ALWAYS AS IDENTITY,
  -- The event's stable ID: every copy of it, by any path, carries this one.
  event_id     uuid        NOT NULL DEFAULT gen_random_uuid(),
  name         text        NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  -- The payload, checked against the event's schema before it is written.
  data         jsonb       NOT NULL CHECK (jsonb_typeof(data) = 'object'),
  -- Who caused it, and in which request: the tenant envelope.
  user_id      text        NOT NULL CHECK (user_id <> ''),
  request_id   text        NOT NULL,
  -- One event per thing that happened: 'order:SO-10045',
  -- 'threshold:2026-12'. A second write of the same thing does nothing, which
  -- is how sales.threshold_reached fires once per month.
  dedupe_key   text        NOT NULL CHECK (dedupe_key <> ''),
  -- When it happened: the time of the transaction that caused it.
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  -- Set together by the publisher.
  pub_seq      bigint      CHECK (pub_seq > 0),
  published_at timestamptz,
  PRIMARY KEY (org_id, seq),
  UNIQUE (org_id, dedupe_key),
  UNIQUE (org_id, pub_seq),
  UNIQUE (event_id),
  CHECK ((pub_seq IS NULL) = (published_at IS NULL))
);

-- Polls and list_recent_events: one company's published events of one kind,
-- in stream order.
CREATE INDEX event_outbox_stream_idx ON event_outbox (org_id, name, pub_seq) WHERE pub_seq IS NOT NULL;
-- The sweeper: rows whose publishing was missed.
CREATE INDEX event_outbox_unpublished_idx ON event_outbox (org_id, occurred_at) WHERE pub_seq IS NULL;
-- Retention: rows older than 7 days are deleted.
CREATE INDEX event_outbox_age_idx ON event_outbox (org_id, occurred_at);

-- The connector writes events, publishes them (only those two columns) and
-- deletes old ones. It never rewrites an event.
GRANT SELECT, INSERT, DELETE ON event_outbox TO stockroom_app;
GRANT UPDATE (pub_seq, published_at) ON event_outbox TO stockroom_app;
REVOKE TRUNCATE ON event_outbox FROM PUBLIC, stockroom_app, CURRENT_USER;

ALTER TABLE event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_outbox FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON event_outbox FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
