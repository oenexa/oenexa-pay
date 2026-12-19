-- ==============================================================================
-- OENEXA Pay (db_oenexa_pay) — Migration 001: ONXC Fiat On-Ramp & Double-Entry Ledger
-- Standards: ACID, Append-Only Journals, Exact Atomic BIGINT Accounting
-- ==============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS onramp_orders (
  id                  UUID PRIMARY KEY,
  idempotency_key     VARCHAR(128) NOT NULL UNIQUE,
  user_id             VARCHAR(128) NOT NULL,
  kyc_check_id        VARCHAR(128) NOT NULL,
  rail                VARCHAR(32)  NOT NULL CHECK (rail IN ('CARD', 'SEPA_INSTANT')),
  status              VARCHAR(32)  NOT NULL CHECK (
    status IN (
      'QUOTED',
      'AWAITING_PAYMENT',
      'FIAT_SETTLED',
      'DELIVERING',
      'DELIVERED',
      'MANUAL_REVIEW',
      'REFUNDED',
      'DISPUTED',
      'FAILED'
    )
  ),
  fiat_amount_minor   BIGINT       NOT NULL CHECK (fiat_amount_minor > 0),
  fiat_fee_minor      BIGINT       NOT NULL CHECK (fiat_fee_minor >= 0),
  fiat_currency       CHAR(3)      NOT NULL,
  onxc_amount_nano    BIGINT       NOT NULL CHECK (onxc_amount_nano > 0),
  destination_address VARCHAR(66)  NOT NULL,
  provider_ref        VARCHAR(128) UNIQUE,
  sepa_reference      VARCHAR(64)  UNIQUE,
  quote_expires_at    TIMESTAMPTZ  NOT NULL,
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_onramp_orders_user_created
  ON onramp_orders (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS webhook_events (
  id                  UUID PRIMARY KEY,
  provider            VARCHAR(32)  NOT NULL CHECK (provider IN ('STRIPE', 'SEPA_EMI')),
  provider_event_id   VARCHAR(128) NOT NULL,
  event_type          VARCHAR(128) NOT NULL,
  order_id            UUID         REFERENCES onramp_orders(id),
  payload_sha256      CHAR(64)     NOT NULL,
  received_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  UNIQUE (provider, provider_event_id)
);

CREATE TABLE IF NOT EXISTS ledger_journals (
  id                  UUID PRIMARY KEY,
  order_id            UUID         NOT NULL REFERENCES onramp_orders(id),
  journal_type        VARCHAR(48)  NOT NULL,
  idempotency_key     VARCHAR(160) NOT NULL UNIQUE,
  posted_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ledger_postings (
  id                  BIGSERIAL    PRIMARY KEY,
  journal_id          UUID         NOT NULL REFERENCES ledger_journals(id),
  account_code        VARCHAR(16)  NOT NULL,
  owner_id            VARCHAR(128),
  asset               VARCHAR(16)  NOT NULL,
  direction           VARCHAR(6)   NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
  amount_atomic       BIGINT       NOT NULL CHECK (amount_atomic > 0),
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ledger_postings_journal ON ledger_postings (journal_id);
CREATE INDEX IF NOT EXISTS idx_ledger_postings_account_asset ON ledger_postings (account_code, asset);

-- Enforce double-entry invariant: SUM(DEBIT) == SUM(CREDIT) per (journal_id, asset)
CREATE OR REPLACE FUNCTION enforce_journal_balance()
RETURNS TRIGGER AS $$
DECLARE
  unbalanced_count INTEGER;
BEGIN
  SELECT COUNT(*) INTO unbalanced_count
  FROM (
    SELECT
      asset,
      SUM(CASE WHEN direction = 'DEBIT'  THEN amount_atomic ELSE 0 END) AS total_debit,
      SUM(CASE WHEN direction = 'CREDIT' THEN amount_atomic ELSE 0 END) AS total_credit
    FROM ledger_postings
    WHERE journal_id = COALESCE(NEW.journal_id, OLD.journal_id)
    GROUP BY asset
    HAVING SUM(CASE WHEN direction = 'DEBIT'  THEN amount_atomic ELSE 0 END)
        <> SUM(CASE WHEN direction = 'CREDIT' THEN amount_atomic ELSE 0 END)
  ) diff;

  IF unbalanced_count > 0 THEN
    RAISE EXCEPTION 'DOUBLE_ENTRY_VIOLATION: Journal % has unbalanced asset postings', COALESCE(NEW.journal_id, OLD.journal_id);
  END IF;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_enforce_journal_balance ON ledger_postings;
CREATE CONSTRAINT TRIGGER trg_enforce_journal_balance
  AFTER INSERT OR UPDATE OR DELETE ON ledger_postings
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION enforce_journal_balance();

-- Append-only guard: forbid in-place mutation or deletion of ledger journals/postings
CREATE OR REPLACE FUNCTION forbid_ledger_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'IMMUTABLE_LEDGER: % is forbidden on %; post a compensating journal instead', TG_OP, TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_immutable_ledger_journals ON ledger_journals;
CREATE TRIGGER trg_immutable_ledger_journals
  BEFORE UPDATE OR DELETE ON ledger_journals
  FOR EACH ROW
  EXECUTE FUNCTION forbid_ledger_mutation();

DROP TRIGGER IF EXISTS trg_immutable_ledger_postings ON ledger_postings;
CREATE TRIGGER trg_immutable_ledger_postings
  BEFORE UPDATE OR DELETE ON ledger_postings
  FOR EACH ROW
  EXECUTE FUNCTION forbid_ledger_mutation();

CREATE TABLE IF NOT EXISTS treasury_deliveries (
  id                  UUID PRIMARY KEY,
  order_id            UUID         NOT NULL UNIQUE REFERENCES onramp_orders(id),
  destination_address VARCHAR(66)  NOT NULL,
  amount_nano_onxc    BIGINT       NOT NULL CHECK (amount_nano_onxc > 0),
  tx_hash             VARCHAR(66)  UNIQUE,
  block_height        BIGINT,
  status              VARCHAR(32)  NOT NULL CHECK (status IN ('PENDING', 'BROADCAST', 'CONFIRMED', 'FAILED')),
  attempts            INTEGER      NOT NULL DEFAULT 0,
  last_error          TEXT,
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS outbox_events (
  id                  UUID PRIMARY KEY,
  event_type          VARCHAR(128) NOT NULL,
  subject             VARCHAR(128) NOT NULL,
  payload             JSONB        NOT NULL,
  published_at        TIMESTAMPTZ,
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_outbox_unpublished
  ON outbox_events (created_at ASC)
  WHERE published_at IS NULL;

COMMIT;
