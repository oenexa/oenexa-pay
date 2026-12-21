import crypto from 'node:crypto';
import {
  hashPasswordScrypt,
  PqCryptoEngine,
  QuantumAuthError,
  verifyPasswordScrypt,
  type PqEncryptedEnvelope,
  type PqSessionClaims,
} from './pqCryptoEngine.js';
import {
  InMemoryQuantumAuthRepository,
  type QuantumAuthRepositoryPort,
  type QuantumUserRecord,
} from './QuantumAuthRepository.js';

interface StoredChallenge {
  id: string;
  nonceHex: string;
  purpose: 'handshake' | 'key-login';
  identifier?: string;
  expiresAtMs: number;
}

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const SESSION_TTL_SECONDS = 24 * 60 * 60;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const USERNAME_RE = /^[a-zA-Z0-9._-]{3,48}$/;

export interface AuthSessionResponse {
  accessToken: string;
  tokenType: 'Bearer';
  pqSigned: true;
  pqAlgorithm: 'ML-DSA-65';
  kemAlgorithm: 'ML-KEM-768';
  authMethod: PqSessionClaims['authMethod'];
  userId: string;
  username: string;
  email: string;
  fullName: string;
  accountType: 'individual' | 'institutional';
  pqKeyFingerprint: string | null;
  encryptedVaultJson?: string;
  roles: string[];
  kycTier: string;
  expiresAt: string;
}

export class QuantumAuthService {
  private readonly repo: QuantumAuthRepositoryPort;
  private readonly pq: PqCryptoEngine;
  private readonly challenges = new Map<string, StoredChallenge>();

  constructor(deps?: { repository?: QuantumAuthRepositoryPort; pqEngine?: PqCryptoEngine }) {
    this.repo = deps?.repository ?? new InMemoryQuantumAuthRepository();
    this.pq = deps?.pqEngine ?? new PqCryptoEngine();
  }

  private pruneExpiredChallenges(): void {
    const now = Date.now();
    for (const [id, ch] of this.challenges.entries()) {
      if (ch.expiresAtMs <= now) this.challenges.delete(id);
    }
  }

  private consumeChallenge(challengeId: string, expectedPurpose?: StoredChallenge['purpose']): StoredChallenge {
    this.pruneExpiredChallenges();
    const found = this.challenges.get(challengeId);
    if (!found || found.expiresAtMs <= Date.now()) {
      throw new QuantumAuthError(400, 'PQ_CHALLENGE_EXPIRED', 'Quantum handshake expired. Please retry.');
    }
    if (expectedPurpose && found.purpose !== expectedPurpose) {
      throw new QuantumAuthError(400, 'PQ_CHALLENGE_MISMATCH', 'Challenge purpose mismatch.');
    }
    this.challenges.delete(challengeId);
    return found;
  }

  public createHandshake() {
    this.pruneExpiredChallenges();
    const id = `pqch_${crypto.randomBytes(12).toString('hex')}`;
    const nonceHex = crypto.randomBytes(32).toString('hex');
    const expiresAtMs = Date.now() + CHALLENGE_TTL_MS;
    this.challenges.set(id, { id, nonceHex, purpose: 'handshake', expiresAtMs });

    return {
      ...this.pq.getPublicKeyInfo(),
      challengeId: id,
      challengeNonceHex: nonceHex,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  public async createKeyLoginChallenge(identifierRaw: string) {
    const identifier = String(identifierRaw || '').trim();
    if (!identifier) {
      throw new QuantumAuthError(400, 'VALIDATION_ERROR', 'Provide email, username, or quantum key fingerprint.');
    }
    const user = identifier.startsWith('0x')
      ? await this.repo.findByFingerprint(identifier)
      : await this.repo.findByEmailOrUsername(identifier);
    if (!user || !user.pqPublicKeyB64) {
      throw new QuantumAuthError(
        404,
        'PQ_KEY_NOT_FOUND',
        'No ML-DSA-65 quantum identity key is registered for that account.'
      );
    }

    this.pruneExpiredChallenges();
    const id = `pqkl_${crypto.randomBytes(12).toString('hex')}`;
    const nonceHex = crypto.randomBytes(32).toString('hex');
    const expiresAtMs = Date.now() + CHALLENGE_TTL_MS;
    const messageToSign = `oenexa:pq-login:${nonceHex}:${user.email.toLowerCase()}`;
    this.challenges.set(id, { id, nonceHex, purpose: 'key-login', identifier: user.email, expiresAtMs });

    return {
      challengeId: id,
      challengeNonceHex: nonceHex,
      messageToSign,
      pqKeyFingerprint: user.pqKeyFingerprint,
      encryptedVaultJson: user.encryptedVaultJson,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  public async register(rawBody: Record<string, any>): Promise<AuthSessionResponse> {
    let payload: Record<string, any> = rawBody;
    let challengeNonceHex: string | null = null;
    let usedKem = false;

    if (rawBody?.pqEnvelope) {
      const env = rawBody.pqEnvelope as PqEncryptedEnvelope;
      const ch = this.consumeChallenge(String(env.challengeId || ''), 'handshake');
      challengeNonceHex = ch.nonceHex;
      payload = this.pq.decapsulateEnvelope<Record<string, any>>(env, ch.nonceHex);
      usedKem = true;
    }

    const email = String(payload?.email || '').trim().toLowerCase();
    const username = String(payload?.username || '').trim();
    const password = String(payload?.password || '');
    const fullName = String(payload?.fullName || username).trim();
    const accountType = payload?.accountType === 'institutional' ? 'institutional' : 'individual';

    if (!EMAIL_RE.test(email)) {
      throw new QuantumAuthError(400, 'VALIDATION_ERROR', 'Please enter a valid email address.');
    }
    if (!USERNAME_RE.test(username)) {
      throw new QuantumAuthError(400, 'VALIDATION_ERROR', 'Username must be 3–48 alphanumeric characters.');
    }
    if (password.length < 8 || password.length > 128) {
      throw new QuantumAuthError(400, 'VALIDATION_ERROR', 'Password must be between 8 and 128 characters.');
    }

    const existingEmail = await this.repo.findByEmailOrUsername(email);
    if (existingEmail) {
      throw new QuantumAuthError(409, 'ACCOUNT_EXISTS', 'An account with this email already exists.');
    }
    const existingUser = await this.repo.findByEmailOrUsername(username);
    if (existingUser) {
      throw new QuantumAuthError(409, 'USERNAME_TAKEN', 'This username is already taken.');
    }

    let pqPublicKeyB64: string | undefined;
    let pqKeyFingerprint: string | undefined;
    const encryptedVaultJson =
      typeof payload?.encryptedVaultJson === 'string' && payload.encryptedVaultJson.length <= 24_000
        ? payload.encryptedVaultJson
        : undefined;

    if (typeof payload?.pqPublicKeyB64 === 'string' && typeof payload?.pqProofSignatureB64 === 'string') {
      const nonceForProof = challengeNonceHex || String(payload?.challengeNonceHex || '');
      const expectedMsg = `oenexa:pq-register:${nonceForProof}:${email}:${username}`;
      pqKeyFingerprint = this.pq.verifyClientMlDsa65(
        payload.pqPublicKeyB64,
        expectedMsg,
        payload.pqProofSignatureB64
      );
      pqPublicKeyB64 = payload.pqPublicKeyB64;
    }

    const now = new Date().toISOString();
    const user: QuantumUserRecord = {
      id: `usr_${crypto.randomBytes(10).toString('hex')}`,
      username,
      email,
      fullName,
      accountType,
      entityRegNumber: payload?.entityRegNumber ? String(payload.entityRegNumber).trim().slice(0, 64) : undefined,
      referralCode: payload?.referralCode ? String(payload.referralCode).trim().slice(0, 64) : undefined,
      passwordHash: hashPasswordScrypt(password),
      pqPublicKeyB64,
      pqKeyFingerprint,
      encryptedVaultJson,
      roles: accountType === 'institutional' ? ['ROLE_USER', 'ROLE_INSTITUTIONAL'] : ['ROLE_USER'],
      kycTier: 'UNVERIFIED',
      createdAt: now,
      updatedAt: now,
    };

    await this.repo.createUser(user);
    const authMethod: PqSessionClaims['authMethod'] =
      usedKem && pqKeyFingerprint
        ? 'PQ_HYBRID_KEY_PASSWORD'
        : usedKem
          ? 'PQ_KEM_PASSWORD'
          : 'PASSWORD_STANDARD';

    return this.issueSession(user, authMethod);
  }

  public async login(rawBody: Record<string, any>): Promise<AuthSessionResponse> {
    let payload: Record<string, any> = rawBody;
    let challengeNonceHex: string | null = null;
    let usedKem = false;

    if (rawBody?.pqEnvelope) {
      const env = rawBody.pqEnvelope as PqEncryptedEnvelope;
      const ch = this.consumeChallenge(String(env.challengeId || ''), 'handshake');
      challengeNonceHex = ch.nonceHex;
      payload = this.pq.decapsulateEnvelope<Record<string, any>>(env, ch.nonceHex);
      usedKem = true;
    }

    const identifier = String(payload?.usernameOrEmail || payload?.email || '').trim();
    const password = String(payload?.password || '');
    if (!identifier || !password) {
      throw new QuantumAuthError(400, 'VALIDATION_ERROR', 'Email/username and password are required.');
    }

    const user = await this.repo.findByEmailOrUsername(identifier);
    if (!user || !verifyPasswordScrypt(password, user.passwordHash)) {
      throw new QuantumAuthError(401, 'INVALID_CREDENTIALS', 'Invalid email/username or password.');
    }

    let verifiedPqKey = false;
    if (
      user.pqPublicKeyB64 &&
      typeof payload?.pqProofSignatureB64 === 'string' &&
      challengeNonceHex
    ) {
      const expectedMsg = `oenexa:pq-login:${challengeNonceHex}:${user.email.toLowerCase()}`;
      this.pq.verifyClientMlDsa65(user.pqPublicKeyB64, expectedMsg, payload.pqProofSignatureB64);
      verifiedPqKey = true;
    }

    const authMethod: PqSessionClaims['authMethod'] =
      usedKem && verifiedPqKey
        ? 'PQ_HYBRID_KEY_PASSWORD'
        : usedKem
          ? 'PQ_KEM_PASSWORD'
          : 'PASSWORD_STANDARD';

    return this.issueSession(user, authMethod);
  }

  public async verifyKeyLogin(body: Record<string, any>): Promise<AuthSessionResponse> {
    const challengeId = String(body?.challengeId || '');
    const signatureB64 = String(body?.signatureB64 || '');
    if (!challengeId || !signatureB64) {
      throw new QuantumAuthError(400, 'VALIDATION_ERROR', 'challengeId and ML-DSA-65 signatureB64 are required.');
    }
    const ch = this.consumeChallenge(challengeId, 'key-login');
    const user = ch.identifier ? await this.repo.findByEmailOrUsername(ch.identifier) : null;
    if (!user || !user.pqPublicKeyB64) {
      throw new QuantumAuthError(401, 'PQ_KEY_NOT_FOUND', 'Quantum identity key not found.');
    }
    const messageToSign = `oenexa:pq-login:${ch.nonceHex}:${user.email.toLowerCase()}`;
    this.pq.verifyClientMlDsa65(user.pqPublicKeyB64, messageToSign, signatureB64);
    return this.issueSession(user, 'PQ_ML_DSA_65_KEY');
  }

  private async issueSession(
    user: QuantumUserRecord,
    authMethod: PqSessionClaims['authMethod']
  ): Promise<AuthSessionResponse> {
    const sid = `pqs_${crypto.randomBytes(16).toString('hex')}`;
    const nowSec = Math.floor(Date.now() / 1000);
    const expSec = nowSec + SESSION_TTL_SECONDS;
    const expiresAt = new Date(expSec * 1000).toISOString();

    const claims: PqSessionClaims = {
      sid,
      sub: user.id,
      username: user.username,
      email: user.email,
      accountType: user.accountType,
      roles: user.roles,
      kycTier: user.kycTier,
      pqKeyFingerprint: user.pqKeyFingerprint ?? null,
      authMethod,
      iat: nowSec,
      exp: expSec,
    };

    const accessToken = this.pq.signSessionToken(claims);
    await this.repo.createSession({
      sessionId: sid,
      userId: user.id,
      authMethod,
      pqVerified: true,
      expiresAt,
      createdAt: new Date().toISOString(),
    });

    return {
      accessToken,
      tokenType: 'Bearer',
      pqSigned: true,
      pqAlgorithm: 'ML-DSA-65',
      kemAlgorithm: 'ML-KEM-768',
      authMethod,
      userId: user.id,
      username: user.username,
      email: user.email,
      fullName: user.fullName,
      accountType: user.accountType,
      pqKeyFingerprint: user.pqKeyFingerprint ?? null,
      encryptedVaultJson: user.encryptedVaultJson,
      roles: user.roles,
      kycTier: user.kycTier,
      expiresAt,
    };
  }

  public async getAuthenticatedProfile(token: string) {
    const claims = this.pq.verifySessionToken(token);
    if (!claims) return null;
    const active = await this.repo.findActiveSession(claims.sid);
    if (!active) return null;
    const user = await this.repo.findById(claims.sub);
    if (!user) return null;
    return {
      authenticated: true,
      userId: user.id,
      username: user.username,
      email: user.email,
      fullName: user.fullName,
      accountType: user.accountType,
      pqKeyFingerprint: user.pqKeyFingerprint ?? null,
      pqAlgorithm: 'ML-DSA-65' as const,
      kemAlgorithm: 'ML-KEM-768' as const,
      authMethod: claims.authMethod,
      roles: user.roles,
      kycTier: user.kycTier,
      sessionExpiresAt: active.expiresAt,
    };
  }

  public async logout(token: string): Promise<void> {
    const claims = this.pq.verifySessionToken(token);
    if (claims) {
      await this.repo.revokeSession(claims.sid);
    }
  }
}
