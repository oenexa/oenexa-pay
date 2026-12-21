import { Pool } from 'pg';

export interface QuantumUserRecord {
  id: string;
  username: string;
  email: string;
  fullName: string;
  accountType: 'individual' | 'institutional';
  entityRegNumber?: string;
  referralCode?: string;
  passwordHash: string;
  pqPublicKeyB64?: string;
  pqKeyFingerprint?: string;
  encryptedVaultJson?: string;
  roles: string[];
  kycTier: string;
  createdAt: string;
  updatedAt: string;
}

export interface QuantumSessionRecord {
  sessionId: string;
  userId: string;
  authMethod: string;
  pqVerified: boolean;
  expiresAt: string;
  revokedAt?: string | null;
  createdAt: string;
}

export interface QuantumAuthRepositoryPort {
  createUser(user: QuantumUserRecord): Promise<void>;
  findByEmailOrUsername(identifier: string): Promise<QuantumUserRecord | null>;
  findByFingerprint(fingerprint: string): Promise<QuantumUserRecord | null>;
  findById(userId: string): Promise<QuantumUserRecord | null>;
  createSession(session: QuantumSessionRecord): Promise<void>;
  findActiveSession(sessionId: string): Promise<QuantumSessionRecord | null>;
  revokeSession(sessionId: string): Promise<void>;
}

export class InMemoryQuantumAuthRepository implements QuantumAuthRepositoryPort {
  private users = new Map<string, QuantumUserRecord>();
  private sessions = new Map<string, QuantumSessionRecord>();

  async createUser(user: QuantumUserRecord): Promise<void> {
    this.users.set(user.id, { ...user });
  }

  async findByEmailOrUsername(identifier: string): Promise<QuantumUserRecord | null> {
    const norm = identifier.trim().toLowerCase();
    for (const u of this.users.values()) {
      if (u.email.toLowerCase() === norm || u.username.toLowerCase() === norm) {
        return { ...u };
      }
    }
    return null;
  }

  async findByFingerprint(fingerprint: string): Promise<QuantumUserRecord | null> {
    const norm = fingerprint.trim().toLowerCase();
    for (const u of this.users.values()) {
      if (u.pqKeyFingerprint && u.pqKeyFingerprint.toLowerCase() === norm) {
        return { ...u };
      }
    }
    return null;
  }

  async findById(userId: string): Promise<QuantumUserRecord | null> {
    const u = this.users.get(userId);
    return u ? { ...u } : null;
  }

  async createSession(session: QuantumSessionRecord): Promise<void> {
    this.sessions.set(session.sessionId, { ...session });
  }

  async findActiveSession(sessionId: string): Promise<QuantumSessionRecord | null> {
    const s = this.sessions.get(sessionId);
    if (!s || s.revokedAt) return null;
    if (new Date(s.expiresAt).getTime() <= Date.now()) return null;
    return { ...s };
  }

  async revokeSession(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (s) s.revokedAt = new Date().toISOString();
  }
}

export class PostgresQuantumAuthRepository implements QuantumAuthRepositoryPort {
  private readonly pool: Pool;
  private initialized = false;

  constructor(databaseUrl: string) {
    this.pool = new Pool({ connectionString: databaseUrl, max: 5 });
  }

  private async ensureSchema(): Promise<void> {
    if (this.initialized) return;
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS pq_auth_users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        email TEXT NOT NULL UNIQUE,
        full_name TEXT NOT NULL,
        account_type TEXT NOT NULL DEFAULT 'individual',
        entity_reg_number TEXT,
        referral_code TEXT,
        password_hash TEXT NOT NULL,
        pq_public_key_b64 TEXT,
        pq_key_fingerprint TEXT,
        encrypted_vault_json TEXT,
        roles TEXT[] NOT NULL DEFAULT ARRAY['ROLE_USER'],
        kyc_tier TEXT NOT NULL DEFAULT 'UNVERIFIED',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_pq_auth_users_fingerprint ON pq_auth_users (pq_key_fingerprint);
      CREATE TABLE IF NOT EXISTS pq_auth_sessions (
        session_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES pq_auth_users(id) ON DELETE CASCADE,
        auth_method TEXT NOT NULL,
        pq_verified BOOLEAN NOT NULL DEFAULT TRUE,
        expires_at TIMESTAMPTZ NOT NULL,
        revoked_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    this.initialized = true;
  }

  private mapUser(row: any): QuantumUserRecord {
    return {
      id: row.id,
      username: row.username,
      email: row.email,
      fullName: row.full_name,
      accountType: row.account_type === 'institutional' ? 'institutional' : 'individual',
      entityRegNumber: row.entity_reg_number ?? undefined,
      referralCode: row.referral_code ?? undefined,
      passwordHash: row.password_hash,
      pqPublicKeyB64: row.pq_public_key_b64 ?? undefined,
      pqKeyFingerprint: row.pq_key_fingerprint ?? undefined,
      encryptedVaultJson: row.encrypted_vault_json ?? undefined,
      roles: Array.isArray(row.roles) ? row.roles : ['ROLE_USER'],
      kycTier: row.kyc_tier || 'UNVERIFIED',
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }

  async createUser(user: QuantumUserRecord): Promise<void> {
    await this.ensureSchema();
    await this.pool.query(
      `INSERT INTO pq_auth_users (
        id, username, email, full_name, account_type, entity_reg_number, referral_code,
        password_hash, pq_public_key_b64, pq_key_fingerprint, encrypted_vault_json, roles, kyc_tier
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        user.id,
        user.username,
        user.email,
        user.fullName,
        user.accountType,
        user.entityRegNumber ?? null,
        user.referralCode ?? null,
        user.passwordHash,
        user.pqPublicKeyB64 ?? null,
        user.pqKeyFingerprint ?? null,
        user.encryptedVaultJson ?? null,
        user.roles,
        user.kycTier,
      ]
    );
  }

  async findByEmailOrUsername(identifier: string): Promise<QuantumUserRecord | null> {
    await this.ensureSchema();
    const norm = identifier.trim().toLowerCase();
    const res = await this.pool.query(
      `SELECT * FROM pq_auth_users WHERE LOWER(email) = $1 OR LOWER(username) = $1 LIMIT 1`,
      [norm]
    );
    return res.rows[0] ? this.mapUser(res.rows[0]) : null;
  }

  async findByFingerprint(fingerprint: string): Promise<QuantumUserRecord | null> {
    await this.ensureSchema();
    const res = await this.pool.query(
      `SELECT * FROM pq_auth_users WHERE LOWER(pq_key_fingerprint) = $1 LIMIT 1`,
      [fingerprint.trim().toLowerCase()]
    );
    return res.rows[0] ? this.mapUser(res.rows[0]) : null;
  }

  async findById(userId: string): Promise<QuantumUserRecord | null> {
    await this.ensureSchema();
    const res = await this.pool.query(`SELECT * FROM pq_auth_users WHERE id = $1 LIMIT 1`, [userId]);
    return res.rows[0] ? this.mapUser(res.rows[0]) : null;
  }

  async createSession(session: QuantumSessionRecord): Promise<void> {
    await this.ensureSchema();
    await this.pool.query(
      `INSERT INTO pq_auth_sessions (session_id, user_id, auth_method, pq_verified, expires_at)
       VALUES ($1,$2,$3,$4,$5)`,
      [session.sessionId, session.userId, session.authMethod, session.pqVerified, session.expiresAt]
    );
  }

  async findActiveSession(sessionId: string): Promise<QuantumSessionRecord | null> {
    await this.ensureSchema();
    const res = await this.pool.query(
      `SELECT * FROM pq_auth_sessions
       WHERE session_id = $1 AND revoked_at IS NULL AND expires_at > NOW() LIMIT 1`,
      [sessionId]
    );
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    return {
      sessionId: r.session_id,
      userId: r.user_id,
      authMethod: r.auth_method,
      pqVerified: Boolean(r.pq_verified),
      expiresAt: new Date(r.expires_at).toISOString(),
      revokedAt: r.revoked_at ? new Date(r.revoked_at).toISOString() : null,
      createdAt: new Date(r.created_at).toISOString(),
    };
  }

  async revokeSession(sessionId: string): Promise<void> {
    await this.ensureSchema();
    await this.pool.query(`UPDATE pq_auth_sessions SET revoked_at = NOW() WHERE session_id = $1`, [sessionId]);
  }
}
