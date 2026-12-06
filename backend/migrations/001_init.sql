-- Pulse schema. Idempotent: safe to run on every boot.
--
-- Everything lives in a dedicated `pulse` schema. Supabase only exposes `public` through its
-- auto-generated REST API, so these tables are not reachable with the public anon key.
-- Row Level Security is also enabled (with no policies) as a second layer; the backend
-- connects with the database owner role, which is not subject to it.
--
-- Money is integer rupees. Times are epoch milliseconds (bigint) so the server clock can be
-- injected in tests.

CREATE SCHEMA IF NOT EXISTS pulse;

CREATE TABLE IF NOT EXISTS pulse.users (
  id      BIGSERIAL PRIMARY KEY,
  phone   TEXT   NOT NULL UNIQUE,
  name    TEXT   NOT NULL,
  role    TEXT   NOT NULL CHECK (role IN ('caller', 'listener')),
  -- The database itself refuses a negative wallet, even if application code has a bug.
  balance BIGINT NOT NULL DEFAULT 0 CHECK (balance >= 0)
);

CREATE TABLE IF NOT EXISTS pulse.otps (
  phone      TEXT   PRIMARY KEY,
  code       TEXT   NOT NULL,
  expires_at BIGINT NOT NULL,
  attempts   INT    NOT NULL DEFAULT 0
);

-- Only a SHA-256 hash of the bearer token is stored.
CREATE TABLE IF NOT EXISTS pulse.sessions (
  token_hash TEXT   PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES pulse.users(id),
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS pulse.calls (
  id                BIGSERIAL PRIMARY KEY,
  caller_id         BIGINT NOT NULL REFERENCES pulse.users(id),
  listener_id       BIGINT NOT NULL REFERENCES pulse.users(id),
  status            TEXT   NOT NULL CHECK (status IN ('active', 'ended')),
  end_reason        TEXT,
  started_at        BIGINT NOT NULL,
  ended_at          BIGINT,
  billed_minutes    INT    NOT NULL DEFAULT 0,
  last_heartbeat_at BIGINT
);

-- One active call per caller: this is what makes a double tap on "Start" safe at the
-- database level, not only in application code.
CREATE UNIQUE INDEX IF NOT EXISTS one_active_call_per_caller
  ON pulse.calls (caller_id) WHERE status = 'active';

-- A listener can only be in one active call.
CREATE UNIQUE INDEX IF NOT EXISTS one_active_call_per_listener
  ON pulse.calls (listener_id) WHERE status = 'active';

-- Append-only record of every balance change.
CREATE TABLE IF NOT EXISTS pulse.ledger (
  id         BIGSERIAL PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES pulse.users(id),
  amount     BIGINT NOT NULL,                     -- positive = credit, negative = debit
  kind       TEXT   NOT NULL CHECK (kind IN ('topup', 'call_charge')),
  call_id    BIGINT REFERENCES pulse.calls(id),
  minute_no  INT,
  created_at BIGINT NOT NULL
);

-- Second line of defence for billing: a given minute of a given call can be charged only once,
-- no matter how many heartbeats arrive or how they interleave.
CREATE UNIQUE INDEX IF NOT EXISTS one_charge_per_call_minute
  ON pulse.ledger (call_id, minute_no) WHERE kind = 'call_charge';

ALTER TABLE pulse.users    ENABLE ROW LEVEL SECURITY;
ALTER TABLE pulse.otps     ENABLE ROW LEVEL SECURITY;
ALTER TABLE pulse.sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE pulse.calls    ENABLE ROW LEVEL SECURITY;
ALTER TABLE pulse.ledger   ENABLE ROW LEVEL SECURITY;

-- Seed data: a caller starting at 0 and a listener named Asha.
INSERT INTO pulse.users (phone, name, role, balance) VALUES
  ('+910000000001', 'Seed Caller', 'caller',   0),
  ('+910000000002', 'Asha',        'listener', 0)
ON CONFLICT (phone) DO NOTHING;
