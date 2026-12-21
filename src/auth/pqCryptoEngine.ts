import crypto from 'node:crypto';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';

export interface PqEncryptedEnvelope {
  kemAlgorithm: 'ML-KEM-768';
  kemCiphertextB64: string;
  ivB64: string;
  authTagB64: string;
  ciphertextB64: string;
  challengeId: string;
}

export interface PqSessionClaims {
  sid: string;
  sub: string;
  username: string;
  email: string;
  accountType: 'individual' | 'institutional';
  roles: string[];
  kycTier: string;
  pqKeyFingerprint: string | null;
  authMethod: 'PQ_KEM_PASSWORD' | 'PQ_HYBRID_KEY_PASSWORD' | 'PQ_ML_DSA_65_KEY' | 'PASSWORD_STANDARD';
  iat: number;
  exp: number;
}

export class QuantumAuthError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'QuantumAuthError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

function deriveSeed(masterHex: string, domain: string, length: number): Uint8Array {
  const out = Buffer.alloc(length);
  let offset = 0;
  let counter = 0;
  while (offset < length) {
    const h = crypto
      .createHash('sha256')
      .update(masterHex, 'utf8')
      .update('|')
      .update(domain, 'utf8')
      .update(Buffer.from([counter++]))
      .digest();
    const take = Math.min(h.length, length - offset);
    h.copy(out, offset, 0, take);
    offset += take;
  }
  return new Uint8Array(out);
}

export function sha256Hex(bytes: Uint8Array): string {
  return '0x' + crypto.createHash('sha256').update(bytes).digest('hex');
}

export function hashPasswordScrypt(password: string): string {
  const salt = crypto.randomBytes(32);
  const N = 32768;
  const r = 8;
  const p = 1;
  const derived = crypto.scryptSync(password, salt, 64, { N, r, p, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${N}$${r}$${p}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

export function verifyPasswordScrypt(password: string, storedHash: string): boolean {
  const parts = storedHash.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const salt = Buffer.from(parts[4], 'hex');
  const expected = Buffer.from(parts[5], 'hex');
  if (!Number.isFinite(N) || !Number.isFinite(r) || !Number.isFinite(p) || expected.length === 0) {
    return false;
  }
  const actual = crypto.scryptSync(password, salt, expected.length, { N, r, p, maxmem: 64 * 1024 * 1024 });
  return crypto.timingSafeEqual(actual, expected);
}

export class PqCryptoEngine {
  private readonly kemPublicKey: Uint8Array;
  private readonly kemSecretKey: Uint8Array;
  private readonly dsaPublicKey: Uint8Array;
  private readonly dsaSecretKey: Uint8Array;
  private readonly keyId: string;

  constructor(masterSeedHex?: string) {
    const seedMaterial =
      masterSeedHex?.trim() ||
      process.env.AUTH_PQ_MASTER_SEED?.trim() ||
      crypto.randomBytes(32).toString('hex');

    const kemSeed = deriveSeed(seedMaterial, 'oenexa:pq:ml-kem-768:v1', 64);
    const dsaSeed = deriveSeed(seedMaterial, 'oenexa:pq:ml-dsa-65:v1', 32);

    const kemPair = ml_kem768.keygen(kemSeed);
    const dsaPair = ml_dsa65.keygen(dsaSeed);

    this.kemPublicKey = kemPair.publicKey;
    this.kemSecretKey = kemPair.secretKey;
    this.dsaPublicKey = dsaPair.publicKey;
    this.dsaSecretKey = dsaPair.secretKey;
    this.keyId = crypto.createHash('sha256').update(this.kemPublicKey).digest('hex').slice(0, 16);
  }

  public getPublicKeyInfo() {
    return {
      keyId: this.keyId,
      kemAlgorithm: 'ML-KEM-768' as const,
      sigAlgorithm: 'ML-DSA-65' as const,
      kdf: 'scrypt(N=32768,r=8,p=1)+AES-256-GCM',
      serverKemPublicKeyB64: Buffer.from(this.kemPublicKey).toString('base64'),
      serverSigPublicKeyB64: Buffer.from(this.dsaPublicKey).toString('base64'),
    };
  }

  public decapsulateEnvelope<T = Record<string, unknown>>(
    envelope: PqEncryptedEnvelope,
    challengeNonceHex: string
  ): T {
    if (!envelope || envelope.kemAlgorithm !== 'ML-KEM-768') {
      throw new QuantumAuthError(400, 'PQ_INVALID_ENVELOPE', 'Expected ML-KEM-768 encrypted payload envelope.');
    }
    try {
      const kemCt = new Uint8Array(Buffer.from(envelope.kemCiphertextB64, 'base64'));
      const sharedSecret = ml_kem768.decapsulate(kemCt, this.kemSecretKey);
      const aesKey = crypto
        .createHash('sha256')
        .update(sharedSecret)
        .update('oenexa:ml-kem-768:aes-256-gcm:v1')
        .digest();

      const iv = Buffer.from(envelope.ivB64, 'base64');
      const authTag = Buffer.from(envelope.authTagB64, 'base64');
      const ciphertext = Buffer.from(envelope.ciphertextB64, 'base64');

      const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, iv);
      decipher.setAAD(Buffer.from(challengeNonceHex, 'utf8'));
      decipher.setAuthTag(authTag);

      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      return JSON.parse(plaintext) as T;
    } catch {
      throw new QuantumAuthError(
        400,
        'PQ_DECAPSULATION_FAILED',
        'Failed to decapsulate ML-KEM-768 quantum envelope. Refresh handshake and retry.'
      );
    }
  }

  public verifyClientMlDsa65(publicKeyB64: string, messageUtf8: string, signatureB64: string): string {
    try {
      const pubBytes = new Uint8Array(Buffer.from(publicKeyB64, 'base64'));
      const sigBytes = new Uint8Array(Buffer.from(signatureB64, 'base64'));
      if (pubBytes.length !== 1952 || sigBytes.length !== 3309) {
        throw new Error('Invalid ML-DSA-65 key or signature length');
      }
      const msgBytes = new Uint8Array(Buffer.from(messageUtf8, 'utf8'));
      const valid = ml_dsa65.verify(sigBytes, msgBytes, pubBytes);
      if (!valid) {
        throw new Error('ML-DSA-65 signature verification returned false');
      }
      return sha256Hex(pubBytes);
    } catch {
      throw new QuantumAuthError(
        401,
        'PQ_SIGNATURE_INVALID',
        'Post-quantum ML-DSA-65 identity signature verification failed.'
      );
    }
  }

  public signSessionToken(claims: PqSessionClaims): string {
    const payloadB64 = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
    const signingInput = new Uint8Array(Buffer.from(`pq1.${payloadB64}`, 'utf8'));
    const sig = ml_dsa65.sign(signingInput, this.dsaSecretKey);
    const sigB64 = Buffer.from(sig).toString('base64url');
    return `pq1.${payloadB64}.${sigB64}`;
  }

  public verifySessionToken(token: string): PqSessionClaims | null {
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== 'pq1') return null;
    try {
      const signingInput = new Uint8Array(Buffer.from(`pq1.${parts[1]}`, 'utf8'));
      const sig = new Uint8Array(Buffer.from(parts[2], 'base64url'));
      if (sig.length !== 3309) return null;
      if (!ml_dsa65.verify(sig, signingInput, this.dsaPublicKey)) return null;
      const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as PqSessionClaims;
      if (!claims || typeof claims.exp !== 'number' || claims.exp <= Math.floor(Date.now() / 1000)) {
        return null;
      }
      return claims;
    } catch {
      return null;
    }
  }
}
