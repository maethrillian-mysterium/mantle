-- 0001_init: schema, audit chain, and minimal tables for later slices.
-- Runs as the owner/migration role (mantle_owner). The roles themselves are created once per cluster by
-- src/store/bootstrap.ts (passwords come from secret references, never from this file).
-- The application role (mantle_app) never owns anything and never runs migrations.

CREATE SCHEMA mantle;
REVOKE ALL ON SCHEMA mantle FROM PUBLIC;
GRANT USAGE ON SCHEMA mantle TO mantle_app;

-- ---------------------------------------------------------------------------------------------------------------
-- Audit chain (AC6.1, AC6.2). Every column below except entry_hash and signature is covered by entry_hash; see
-- docs/audit-chain.md for the canonical encoding. Nothing stored here is outside the hash: an unhashed column would
-- be silently editable. Sensitive details are stored only as details_hash.
-- ---------------------------------------------------------------------------------------------------------------
CREATE TABLE mantle.audit (
  seq          bigint      PRIMARY KEY CHECK (seq >= 1),
  prev_hash    text        NOT NULL UNIQUE CHECK (prev_hash ~ '^[0-9a-f]{64}$'),
  ts           timestamptz(3) NOT NULL,
  actor        text        NOT NULL CHECK (length(actor) BETWEEN 1 AND 256),
  source       text        NOT NULL CHECK (length(source) BETWEEN 1 AND 256),
  action       text        NOT NULL CHECK (length(action) BETWEEN 1 AND 128),
  outcome      text            NULL CHECK (outcome IS NULL OR length(outcome) BETWEEN 1 AND 128),
  details_hash text            NULL CHECK (details_hash IS NULL OR details_hash ~ '^[0-9a-f]{64}$'),
  key_id       text        NOT NULL CHECK (key_id ~ '^[0-9a-f]{16}$'),
  entry_hash   text        NOT NULL UNIQUE CHECK (entry_hash ~ '^[0-9a-f]{64}$'),
  signature    text        NOT NULL CHECK (length(signature) BETWEEN 1 AND 128)
);
CREATE INDEX audit_ts_idx ON mantle.audit (ts);
CREATE INDEX audit_actor_idx ON mantle.audit (actor, ts);
CREATE INDEX audit_source_idx ON mantle.audit (source, ts);

-- Defence in depth behind the grants: the table is append-only even for a role that somehow gains UPDATE/DELETE.
-- The owner can still disable triggers (constitution III.3 states that limit honestly). What catches it is outside
-- the database: the verifier checks the chain against EVERY signed checkpoint (a rewrite or removal of any row at or
-- below a checkpointed head is a finding), and the checkpoint writer refuses to sign a chain that does not extend
-- its previous checkpoint. Rows appended after the newest checkpoint and removed before the next one are NOT
-- detectable; see docs/audit-chain.md for that limit.
-- Trigger functions pin search_path and qualify every name, so no object planted in another schema can shadow them.
CREATE FUNCTION mantle.audit_refuse_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, mantle
  AS $$
BEGIN
  RAISE EXCEPTION 'mantle.audit is append-only: % refused', TG_OP USING ERRCODE = 'insufficient_privilege';
END;
$$;
CREATE TRIGGER audit_no_update BEFORE UPDATE ON mantle.audit FOR EACH ROW EXECUTE FUNCTION mantle.audit_refuse_change();
CREATE TRIGGER audit_no_delete BEFORE DELETE ON mantle.audit FOR EACH ROW EXECUTE FUNCTION mantle.audit_refuse_change();
CREATE TRIGGER audit_no_truncate BEFORE TRUNCATE ON mantle.audit FOR EACH STATEMENT EXECUTE FUNCTION mantle.audit_refuse_change();

-- A new row must extend the current head: seq = head + 1 and prev_hash = head's entry_hash (genesis: 64 zeros).
-- With the PRIMARY KEY on seq this makes a fork or a gap impossible even if a writer skips the advisory lock.
CREATE FUNCTION mantle.audit_check_extends_head() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, mantle
  AS $$
DECLARE
  head_seq  bigint;
  head_hash text;
BEGIN
  SELECT a.seq, a.entry_hash INTO head_seq, head_hash FROM mantle.audit a ORDER BY a.seq DESC LIMIT 1;
  IF head_seq IS NULL THEN
    head_seq := 0;
    head_hash := pg_catalog.repeat('0', 64);
  END IF;
  IF NEW.seq <> head_seq + 1 OR NEW.prev_hash <> head_hash THEN
    RAISE EXCEPTION 'mantle.audit append does not extend the head' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER audit_extends_head BEFORE INSERT ON mantle.audit FOR EACH ROW EXECUTE FUNCTION mantle.audit_check_extends_head();

-- ---------------------------------------------------------------------------------------------------------------
-- Minimal tables for later slices (shape only; logic lands in slices 3-6). The app role may read, insert and update
-- these, never delete: retention redaction (AC9.2) is an UPDATE, and every lifecycle change is audited.
-- ---------------------------------------------------------------------------------------------------------------
CREATE TABLE mantle.requests (
  id                  text        PRIMARY KEY,
  integration_id      text        NOT NULL,
  spec_version        text        NOT NULL,
  type                text        NOT NULL,
  source_platform     text        NOT NULL,
  workflow_id         text        NOT NULL,
  workflow_name       text            NULL,
  execution_id        text            NULL,
  title               text        NOT NULL,
  summary             text            NULL,
  severity            text        NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low')),
  policy              text            NULL,
  status              text        NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'approved', 'rejected', 'timed_out', 'cancelled', 'receiver_gone')),
  expiry_action       text            NULL CHECK (expiry_action IS NULL OR expiry_action IN ('reject', 'expire_no_decision')),
  context_sensitive   boolean     NOT NULL DEFAULT false,
  context_enc         bytea           NULL, -- AES-256-GCM per field (slice 9); never plaintext when sensitive
  callback_url_enc    bytea       NOT NULL, -- encrypted at rest (AC4.4), never logged or returned
  callback_auth       jsonb           NULL, -- mode and secret_ref only, never a secret value
  idempotency_key_hash text           NULL,
  body_hash           text            NULL,
  expires_at          timestamptz     NULL,
  due_at              timestamptz     NULL, -- next timer event (reminder, escalation, expiry); sweeper uses SKIP LOCKED
  decided_by_sub      text            NULL,
  decided_by_name     text            NULL,
  decision_rationale  text            NULL,
  decided_at          timestamptz     NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (integration_id, idempotency_key_hash)
);
CREATE INDEX requests_due_idx ON mantle.requests (due_at) WHERE status = 'pending';

CREATE TABLE mantle.outbox (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id      text        NOT NULL REFERENCES mantle.requests (id),
  webhook_id      text        NOT NULL UNIQUE, -- stable across retries (Standard Webhooks)
  payload         jsonb       NOT NULL,
  attempts        integer     NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_status     integer         NULL,
  delivered_at    timestamptz     NULL,
  terminal        boolean     NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outbox_due_idx ON mantle.outbox (next_attempt_at) WHERE delivered_at IS NULL AND NOT terminal;

CREATE TABLE mantle.verdicts (
  request_id        text        PRIMARY KEY REFERENCES mantle.requests (id),
  agent_label       text        NOT NULL,
  agent_confidence  double precision NULL CHECK (agent_confidence IS NULL OR agent_confidence BETWEEN 0 AND 1),
  agent_rationale   text            NULL,
  trace_id          text            NULL,
  human_decision    text            NULL,
  human_rationale   text            NULL,
  decider_sub       text            NULL,
  latency_ms        bigint          NULL,
  agreement         boolean         NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  decided_at        timestamptz     NULL
);

-- ---------------------------------------------------------------------------------------------------------------
-- Grants (AC6.2). Explicit and minimal. Nothing is granted to PUBLIC.
-- ---------------------------------------------------------------------------------------------------------------
REVOKE ALL ON ALL TABLES IN SCHEMA mantle FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA mantle FROM PUBLIC;
GRANT SELECT, INSERT ON mantle.audit TO mantle_app;
GRANT SELECT, INSERT, UPDATE ON mantle.requests, mantle.outbox, mantle.verdicts TO mantle_app;
-- Trigger functions need no EXECUTE grant to fire (PostgreSQL checks EXECUTE when the trigger is created).
