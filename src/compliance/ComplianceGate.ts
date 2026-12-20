import crypto from 'node:crypto';

export type KycTier = 'NONE' | 'TIER_1' | 'TIER_2';
export type KycStatus = 'UNVERIFIED' | 'PENDING' | 'VERIFIED' | 'REJECTED' | 'FROZEN';

export interface UserComplianceProfile {
  userId: string;
  kycStatus: KycStatus;
  tier: KycTier;
  sanctioned: boolean;
  dailySpentMinor: bigint;
  monthlySpentMinor: bigint;
}

export interface ComplianceDecision {
  checkId: string;
  approved: true;
  tier: KycTier;
  checkedAt: string;
}

export class ComplianceBlockedError extends Error {
  public readonly statusCode = 403;
  public readonly code = 'COMPLIANCE_BLOCKED';
  public readonly reasonCode: string;

  constructor(reasonCode: string, message: string) {
    super(message);
    this.name = 'ComplianceBlockedError';
    this.reasonCode = reasonCode;
  }
}

export class ComplianceUnavailableError extends Error {
  public readonly statusCode = 503;
  public readonly code = 'COMPLIANCE_UNAVAILABLE';

  constructor(message = 'Compliance verification service is unavailable; order blocked fail-closed.') {
    super(message);
    this.name = 'ComplianceUnavailableError';
  }
}

export interface KycProfileProvider {
  getProfile(userId: string): Promise<UserComplianceProfile | null>;
  isAddressSanctioned(address: string): Promise<boolean>;
}

const DEFAULT_TIER_LIMITS: Record<Exclude<KycTier, 'NONE'>, { dailyMinor: bigint; monthlyMinor: bigint }> = {
  TIER_1: { dailyMinor: 100_000n, monthlyMinor: 500_000n }, // 1,000.00 / 5,000.00
  TIER_2: { dailyMinor: 2_500_000n, monthlyMinor: 10_000_000n }, // 25,000.00 / 100,000.00
};

/**
 * Fail-closed KYC / AML / Sanctions & Velocity Compliance Gate.
 */
export class ComplianceGate {
  private readonly provider: KycProfileProvider;

  constructor(provider: KycProfileProvider) {
    this.provider = provider;
  }

  public async evaluateOrder(params: {
    userId: string;
    fiatAmountMinor: bigint;
    destinationAddress: string;
    recordedSpent?: { dailyMinor: bigint; monthlyMinor: bigint };
  }): Promise<ComplianceDecision> {
    let profile: UserComplianceProfile | null;
    let addrSanctioned: boolean;

    try {
      [profile, addrSanctioned] = await Promise.all([
        this.provider.getProfile(params.userId),
        this.provider.isAddressSanctioned(params.destinationAddress),
      ]);
    } catch {
      throw new ComplianceUnavailableError();
    }

    if (!profile) {
      throw new ComplianceBlockedError(
        'KYC_PROFILE_NOT_FOUND',
        `User '${params.userId}' has no verified KYC profile.`
      );
    }

    if (profile.sanctioned) {
      throw new ComplianceBlockedError(
        'USER_SANCTIONED',
        'Order blocked by AML/sanctions screening.'
      );
    }

    if (addrSanctioned) {
      throw new ComplianceBlockedError(
        'DESTINATION_ADDRESS_SANCTIONED',
        'Destination ONXC address is blocked by sanctions/risk screening.'
      );
    }

    if (profile.kycStatus !== 'VERIFIED' || profile.tier === 'NONE') {
      throw new ComplianceBlockedError(
        'KYC_NOT_VERIFIED',
        `KYC verification required before purchasing ONXC (status=${profile.kycStatus}, tier=${profile.tier}).`
      );
    }

    const effectiveDailySpent =
      params.recordedSpent && params.recordedSpent.dailyMinor > profile.dailySpentMinor
        ? params.recordedSpent.dailyMinor
        : profile.dailySpentMinor;
    const effectiveMonthlySpent =
      params.recordedSpent && params.recordedSpent.monthlyMinor > profile.monthlySpentMinor
        ? params.recordedSpent.monthlyMinor
        : profile.monthlySpentMinor;

    const limits = DEFAULT_TIER_LIMITS[profile.tier];
    if (effectiveDailySpent + params.fiatAmountMinor > limits.dailyMinor) {
      throw new ComplianceBlockedError(
        'DAILY_LIMIT_EXCEEDED',
        `Order exceeds ${profile.tier} daily on-ramp limit.`
      );
    }

    if (effectiveMonthlySpent + params.fiatAmountMinor > limits.monthlyMinor) {
      throw new ComplianceBlockedError(
        'MONTHLY_LIMIT_EXCEEDED',
        `Order exceeds ${profile.tier} monthly on-ramp limit.`
      );
    }

    return {
      checkId: `kyc_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      approved: true,
      tier: profile.tier,
      checkedAt: new Date().toISOString(),
    };
  }
}
