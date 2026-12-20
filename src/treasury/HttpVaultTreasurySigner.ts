import type { TreasurySigner } from './TreasuryDeliveryWorker.js';

export interface HttpVaultSignerConfig {
  signerUrl: string;
  treasuryAddress: string;
  authToken: string;
  timeoutMs?: number;
}

/**
 * Vault / HSM / oenexa-wallet-service remote ML-DSA-65 signing client.
 * Private keys never leave the Vault/HSM boundary or enter oenexa-pay memory.
 */
export class HttpVaultTreasurySigner implements TreasurySigner {
  private readonly signerUrl: string;
  private readonly treasuryAddress: string;
  private readonly authToken: string;
  private readonly timeoutMs: number;

  constructor(config: HttpVaultSignerConfig) {
    this.signerUrl = config.signerUrl.replace(/\/+$/, '');
    this.treasuryAddress = config.treasuryAddress.trim();
    this.authToken = config.authToken.trim();
    this.timeoutMs = config.timeoutMs ?? 5000;
  }

  public getTreasuryAddress(): string {
    return this.treasuryAddress;
  }

  public async signTransfer(params: {
    to: string;
    amountNanoOnxc: bigint;
    nonce: number;
  }): Promise<string> {
    if (!this.signerUrl || !this.authToken) {
      throw new Error('VAULT_SIGNER_NOT_CONFIGURED: Missing VAULT_SIGNER_URL or VAULT_SIGNER_TOKEN.');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${this.signerUrl}/api/v1/sign/onxc-transfer`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.authToken}`,
        },
        body: JSON.stringify({
          from: this.treasuryAddress,
          to: params.to,
          amountNanoOnxc: params.amountNanoOnxc.toString(),
          nonce: params.nonce,
          algorithm: 'ML-DSA-65',
        }),
        signal: controller.signal,
      });

      const json = (await res.json()) as any;
      if (!res.ok || typeof json?.rawTxHex !== 'string' || !json.rawTxHex.startsWith('0x')) {
        throw new Error(json?.error || `Vault signer failed (HTTP ${res.status})`);
      }
      return json.rawTxHex;
    } finally {
      clearTimeout(timer);
    }
  }
}
