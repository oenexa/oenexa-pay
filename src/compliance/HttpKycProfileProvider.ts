import type { KycProfileProvider, KycStatus, KycTier, UserComplianceProfile } from './ComplianceGate.js';

export interface HttpKycProviderConfig {
  baseUrl: string;
  apiToken?: string;
  timeoutMs?: number;
}

/**
 * Fail-closed HTTP client for `oenexa-kyc-service` & sanctions screening.
 * Any network failure, timeout, or non-2xx/404 response throws so ComplianceGate
 * fails closed with HTTP 503 COMPLIANCE_UNAVAILABLE.
 */
export class HttpKycProfileProvider implements KycProfileProvider {
  private readonly baseUrl: string;
  private readonly apiToken: string;
  private readonly timeoutMs: number;

  constructor(config: HttpKycProviderConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.apiToken = (config.apiToken ?? '').trim();
    this.timeoutMs = config.timeoutMs ?? 3000;
  }

  private async fetchWithTimeout(path: string): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await fetch(`${this.baseUrl}${path}`, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          ...(this.apiToken ? { Authorization: `Bearer ${this.apiToken}` } : {}),
        },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  public async getProfile(userId: string): Promise<UserComplianceProfile | null> {
    const res = await this.fetchWithTimeout(`/api/v1/kyc/profiles/${encodeURIComponent(userId)}`);
    if (res.status === 404) {
      return null;
    }
    if (!res.ok) {
      throw new Error(`KYC service returned HTTP ${res.status}`);
    }
    const json = (await res.json()) as any;
    const data = json?.data ?? json;
    if (!data || typeof data.userId !== 'string') {
      throw new Error('Malformed KYC profile payload');
    }

    return {
      userId: data.userId,
      kycStatus: String(data.kycStatus ?? 'UNVERIFIED').toUpperCase() as KycStatus,
      tier: String(data.tier ?? 'NONE').toUpperCase() as KycTier,
      sanctioned: Boolean(data.sanctioned),
      dailySpentMinor: BigInt(String(data.dailySpentMinor ?? '0')),
      monthlySpentMinor: BigInt(String(data.monthlySpentMinor ?? '0')),
    };
  }

  public async isAddressSanctioned(address: string): Promise<boolean> {
    const res = await this.fetchWithTimeout(
      `/api/v1/compliance/sanctions/address/${encodeURIComponent(address)}`
    );
    if (!res.ok) {
      throw new Error(`Sanctions screening returned HTTP ${res.status}`);
    }
    const json = (await res.json()) as any;
    const data = json?.data ?? json;
    return Boolean(data?.sanctioned ?? data?.blocked ?? false);
  }
}
