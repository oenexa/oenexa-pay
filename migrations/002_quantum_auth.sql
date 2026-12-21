-- OENEXA Post-Quantum Identity & Session Schema (NIST FIPS 203 ML-KEM-768 + FIPS 204 ML-DSA-65)
CREATE TABLE IF NOT EXISTS pq_auth_users (
  id                  TEXT PRIMARY KEY,
  username            TEXT NOT NULL UNIQUE,
  email               TEXT NOT NULL UNIQUE,
  full_name           TEXT NOT NULL,
  account_type        TEXT NOT NULL DEFAULT 'individual',
  entity_reg_number   TEXT,
  referral_code       TEXT,
  password_hash       TEXT NOT NULL,
  pq_public_key_b64   TEXT,
  pq_key_fingerprint  TEXT,
  encrypted_vault_json TEXT,
  roles               TEXT[] NOT NULL DEFAULT ARRAY['ROLE_USER'],
  kyc_tier            TEXT NOT NULL DEFAULT 'UNVERIFIED',
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pq_auth_users_fingerprint ON pq_auth_users (pq_key_fingerprint);

CREATE TABLE IF NOT EXISTS pq_auth_sessions (
  session_id          TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES pq_auth_users(id) ON DELETE CASCADE,
  auth_method         TEXT NOT NULL,
  pq_verified         BOOLEAN NOT NULL DEFAULT TRUE,
  expires_at          TIMESTAMPTZ NOT NULL,
  revoked_at          TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pq_auth_sessions_user ON pq_auth_sessions (user_id);
