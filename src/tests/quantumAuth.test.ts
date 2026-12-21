import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { QuantumAuthService } from '../auth/QuantumAuthService.js';
import { QuantumAuthError } from '../auth/pqCryptoEngine.js';

function encryptWithServerKem(
  serverKemPublicKeyB64: string,
  challengeId: string,
  challengeNonceHex: string,
  payload: Record<string, unknown>
) {
  const pubKey = new Uint8Array(Buffer.from(serverKemPublicKeyB64, 'base64'));
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(pubKey);
  const aesKey = crypto
    .createHash('sha256')
    .update(sharedSecret)
    .update('oenexa:ml-kem-768:aes-256-gcm:v1')
    .digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
  cipher.setAAD(Buffer.from(challengeNonceHex, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    kemAlgorithm: 'ML-KEM-768' as const,
    kemCiphertextB64: Buffer.from(cipherText).toString('base64'),
    ivB64: iv.toString('base64'),
    authTagB64: authTag.toString('base64'),
    ciphertextB64: encrypted.toString('base64'),
    challengeId,
  };
}

describe('QuantumAuthService — Real NIST FIPS 203 ML-KEM-768 & FIPS 204 ML-DSA-65', () => {
  it('completes ML-KEM-768 enveloped signup, ML-DSA-65 key proof, hybrid login, passwordless key login, and session revocation', async () => {
    const auth = new QuantumAuthService();
    const clientDsa = ml_dsa65.keygen();
    const clientPubB64 = Buffer.from(clientDsa.publicKey).toString('base64');

    // 1. Handshake & Quantum-Secure Signup
    const hs1 = auth.createHandshake();
    expect(hs1.kemAlgorithm).toBe('ML-KEM-768');
    expect(hs1.sigAlgorithm).toBe('ML-DSA-65');

    const regMsg = `oenexa:pq-register:${hs1.challengeNonceHex}:alice@oenexa.com:alice_pq`;
    const regSig = ml_dsa65.sign(new Uint8Array(Buffer.from(regMsg, 'utf8')), clientDsa.secretKey);
    const regEnv = encryptWithServerKem(hs1.serverKemPublicKeyB64, hs1.challengeId, hs1.challengeNonceHex, {
      username: 'alice_pq',
      email: 'alice@oenexa.com',
      password: 'Quantum#2026_Secure!',
      fullName: 'Alice Quantum',
      accountType: 'individual',
      pqPublicKeyB64: clientPubB64,
      pqProofSignatureB64: Buffer.from(regSig).toString('base64'),
      encryptedVaultJson: '{"v":1,"cipher":"AES-256-GCM"}',
    });

    const regRes = await auth.register({ pqEnvelope: regEnv });
    expect(regRes.pqSigned).toBe(true);
    expect(regRes.authMethod).toBe('PQ_HYBRID_KEY_PASSWORD');
    expect(regRes.pqKeyFingerprint).toMatch(/^0x[0-9a-f]{64}$/);
    expect(regRes.accessToken.startsWith('pq1.')).toBe(true);

    // 2. Anti-replay: reusing the same challenge fails closed
    await expect(auth.register({ pqEnvelope: regEnv })).rejects.toThrow(QuantumAuthError);

    // 3. ML-DSA-65 session introspection works
    const profile = await auth.getAuthenticatedProfile(regRes.accessToken);
    expect(profile?.authenticated).toBe(true);
    expect(profile?.email).toBe('alice@oenexa.com');
    expect(profile?.pqKeyFingerprint).toBe(regRes.pqKeyFingerprint);

    // 4. Logout revokes ML-DSA-65 session immediately
    await auth.logout(regRes.accessToken);
    expect(await auth.getAuthenticatedProfile(regRes.accessToken)).toBeNull();

    // 5. Quantum-enveloped password login
    const hs2 = auth.createHandshake();
    const loginEnv = encryptWithServerKem(hs2.serverKemPublicKeyB64, hs2.challengeId, hs2.challengeNonceHex, {
      usernameOrEmail: 'alice@oenexa.com',
      password: 'Quantum#2026_Secure!',
    });
    const loginRes = await auth.login({ pqEnvelope: loginEnv });
    expect(loginRes.authMethod).toBe('PQ_KEM_PASSWORD');
    expect(loginRes.encryptedVaultJson).toBe('{"v":1,"cipher":"AES-256-GCM"}');

    // 6. Passwordless ML-DSA-65 challenge-response login
    const keyCh = await auth.createKeyLoginChallenge('alice@oenexa.com');
    const loginSig = ml_dsa65.sign(new Uint8Array(Buffer.from(keyCh.messageToSign, 'utf8')), clientDsa.secretKey);
    const keyLoginRes = await auth.verifyKeyLogin({
      challengeId: keyCh.challengeId,
      signatureB64: Buffer.from(loginSig).toString('base64'),
    });
    expect(keyLoginRes.authMethod).toBe('PQ_ML_DSA_65_KEY');
    expect(keyLoginRes.email).toBe('alice@oenexa.com');

    // 7. Tampered ML-DSA-65 signature fails closed
    const badCh = await auth.createKeyLoginChallenge('alice@oenexa.com');
    const tamperedSig = new Uint8Array(loginSig);
    tamperedSig[0] ^= 0xff;
    await expect(
      auth.verifyKeyLogin({
        challengeId: badCh.challengeId,
        signatureB64: Buffer.from(tamperedSig).toString('base64'),
      })
    ).rejects.toThrow(QuantumAuthError);
  });
});
