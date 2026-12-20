import crypto from 'node:crypto';
import { PaymentValidationError, type ValidationIssue } from '../validation/paymentValidator.js';
import type { OnRampRail } from '../service/OnRampService.js';

export interface FeeScheduleValues {
  cardFeeBps: bigint;
  sepaFeeBps: bigint;
  sepaFlatFeeMinor: bigint;
  sepaMinFeeMinor: bigint;
  promoZeroFeeThresholdMinor: bigint | null;
}

export interface FeeOverrideMetadata {
  reason: string;
  updatedBy: string;
  updatedAt: string;
  expiresAt: string | null;
}

export interface EffectiveFeeSchedule extends FeeScheduleValues {
  overrideActive: boolean;
  override: FeeOverrideMetadata | null;
  base: FeeScheduleValues;
}

export interface FeeAuditEntry {
  action: 'OVERRIDE_SET' | 'OVERRIDE_CLEARED';
  reason: string;
  updatedBy: string;
  timestamp: string;
  expiresAt: string | null;
  schedule: FeeScheduleValues;
}

export interface AdminFeeOverrideInput {
  cardFeeBps?: number | string | bigint;
  sepaFeeBps?: number | string | bigint;
  sepaFlatFeeMinor?: number | string | bigint;
  sepaMinFeeMinor?: number | string | bigint;
  promoZeroFeeThresholdMinor?: number | string | bigint | null;
  reason?: string;
  updatedBy?: string;
  expiresAt?: string | null;
}

export interface FeeCalculationResult {
  feeMinor: bigint;
  effectiveBps: bigint;
  promoApplied: boolean;
  overrideActive: boolean;
  overrideReason: string | null;
  sepaFlatFeeMinor: bigint;
}

export class AdminAuthError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(message: string, statusCode: number, code: string) {
    super(message);
    this.name = 'AdminAuthError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

const MAX_FEE_BPS = 1_000n; // 10.00% hard safety cap
const MAX_MINOR_FEE = 100_000n; // €1,000.00 hard safety cap

function parseEnvBigInt(name: string, fallback: bigint, min: bigint, max: bigint): bigint {
  const raw = process.env[name];
  if (!raw || raw.trim() === '') return fallback;
  if (!/^\d+$/.test(raw.trim())) return fallback;
  const val = BigInt(raw.trim());
  if (val < min || val > max) return fallback;
  return val;
}

function parseOptionalEnvBigInt(name: string, min: bigint, max: bigint): bigint | null {
  const raw = process.env[name];
  if (!raw || raw.trim() === '') return null;
  if (!/^\d+$/.test(raw.trim())) return null;
  const val = BigInt(raw.trim());
  if (val < min || val > max) return null;
  return val;
}

function parseNonNegativeBigIntField(
  value: unknown,
  field: string,
  max: bigint,
  issues: ValidationIssue[]
): bigint | undefined {
  if (value === undefined) return undefined;
  let parsed: bigint | null = null;
  if (typeof value === 'bigint') {
    parsed = value;
  } else if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
    parsed = BigInt(value);
  } else if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    parsed = BigInt(value.trim());
  }
  if (parsed === null || parsed < 0n || parsed > max) {
    issues.push({
      field,
      code: 'INVALID_FEE_VALUE',
      message: `${field} must be an integer between 0 and ${max.toString()}.`,
    });
    return undefined;
  }
  return parsed;
}

/**
 * Fail-closed timing-safe verification for admin operational endpoints.
 */
export function verifyAdminToken(
  providedToken: string | undefined,
  configuredToken: string | undefined = process.env.ONRAMP_ADMIN_TOKEN
): void {
  if (!configuredToken || configuredToken.trim().length < 16) {
    throw new AdminAuthError(
      'ONRAMP_ADMIN_TOKEN is not configured (minimum 16 chars required); admin endpoints are fail-closed.',
      503,
      'ADMIN_NOT_CONFIGURED'
    );
  }
  if (!providedToken || providedToken.trim() === '') {
    throw new AdminAuthError('Missing X-Admin-Token header.', 401, 'UNAUTHORIZED');
  }
  const expected = Buffer.from(configuredToken.trim(), 'utf8');
  const actual = Buffer.from(providedToken.trim(), 'utf8');
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    throw new AdminAuthError('Invalid admin token.', 401, 'UNAUTHORIZED');
  }
}

export class FeeScheduleManager {
  private readonly base: FeeScheduleValues;
  private overrideValues: FeeScheduleValues | null = null;
  private overrideMeta: FeeOverrideMetadata | null = null;
  private readonly auditLog: FeeAuditEntry[] = [];

  constructor(initial?: Partial<FeeScheduleValues>) {
    this.base = {
      cardFeeBps:
        initial?.cardFeeBps ?? parseEnvBigInt('ONRAMP_CARD_FEE_BPS', 250n, 0n, MAX_FEE_BPS),
      sepaFeeBps:
        initial?.sepaFeeBps ?? parseEnvBigInt('ONRAMP_SEPA_FEE_BPS', 15n, 0n, MAX_FEE_BPS),
      sepaFlatFeeMinor:
        initial?.sepaFlatFeeMinor ??
        parseEnvBigInt('ONRAMP_SEPA_FLAT_FEE_MINOR', 0n, 0n, MAX_MINOR_FEE),
      sepaMinFeeMinor:
        initial?.sepaMinFeeMinor ??
        parseEnvBigInt('ONRAMP_SEPA_MIN_FEE_MINOR', 0n, 0n, MAX_MINOR_FEE),
      promoZeroFeeThresholdMinor:
        initial?.promoZeroFeeThresholdMinor !== undefined
          ? initial.promoZeroFeeThresholdMinor
          : parseOptionalEnvBigInt('ONRAMP_PROMO_ZERO_FEE_THRESHOLD_MINOR', 1n, 100_000_000n),
    };
  }

  private pruneExpiredOverride(): void {
    if (this.overrideMeta?.expiresAt) {
      const expiresMs = Date.parse(this.overrideMeta.expiresAt);
      if (Number.isFinite(expiresMs) && Date.now() >= expiresMs) {
        this.overrideValues = null;
        this.overrideMeta = null;
      }
    }
  }

  public getEffectiveSchedule(): EffectiveFeeSchedule {
    this.pruneExpiredOverride();
    const active = this.overrideValues ?? this.base;
    return {
      ...active,
      overrideActive: this.overrideValues !== null,
      override: this.overrideMeta ? { ...this.overrideMeta } : null,
      base: { ...this.base },
    };
  }

  public setOverride(input: AdminFeeOverrideInput): EffectiveFeeSchedule {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw new PaymentValidationError([
        { field: 'body', code: 'INVALID_BODY', message: 'Fee override payload must be a JSON object.' },
      ]);
    }

    const issues: ValidationIssue[] = [];
    const current = this.getEffectiveSchedule();

    const cardFeeBps = parseNonNegativeBigIntField(input.cardFeeBps, 'cardFeeBps', MAX_FEE_BPS, issues);
    const sepaFeeBps = parseNonNegativeBigIntField(input.sepaFeeBps, 'sepaFeeBps', MAX_FEE_BPS, issues);
    const sepaFlatFeeMinor = parseNonNegativeBigIntField(
      input.sepaFlatFeeMinor,
      'sepaFlatFeeMinor',
      MAX_MINOR_FEE,
      issues
    );
    const sepaMinFeeMinor = parseNonNegativeBigIntField(
      input.sepaMinFeeMinor,
      'sepaMinFeeMinor',
      MAX_MINOR_FEE,
      issues
    );

    let promoZeroFeeThresholdMinor: bigint | null | undefined = undefined;
    if (input.promoZeroFeeThresholdMinor === null) {
      promoZeroFeeThresholdMinor = null;
    } else if (input.promoZeroFeeThresholdMinor !== undefined) {
      promoZeroFeeThresholdMinor = parseNonNegativeBigIntField(
        input.promoZeroFeeThresholdMinor,
        'promoZeroFeeThresholdMinor',
        100_000_000n,
        issues
      );
    }

    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (reason.length < 3 || reason.length > 200) {
      issues.push({
        field: 'reason',
        code: 'INVALID_REASON',
        message: 'reason is required (3-200 characters) for admin fee overrides.',
      });
    }

    let expiresAt: string | null = null;
    if (input.expiresAt !== undefined && input.expiresAt !== null && input.expiresAt !== '') {
      const ms = Date.parse(String(input.expiresAt));
      if (!Number.isFinite(ms) || ms <= Date.now()) {
        issues.push({
          field: 'expiresAt',
          code: 'INVALID_EXPIRES_AT',
          message: 'expiresAt must be a valid ISO-8601 timestamp in the future.',
        });
      } else {
        expiresAt = new Date(ms).toISOString();
      }
    }

    if (issues.length > 0) {
      throw new PaymentValidationError(issues);
    }

    const nextValues: FeeScheduleValues = {
      cardFeeBps: cardFeeBps ?? current.cardFeeBps,
      sepaFeeBps: sepaFeeBps ?? current.sepaFeeBps,
      sepaFlatFeeMinor: sepaFlatFeeMinor ?? current.sepaFlatFeeMinor,
      sepaMinFeeMinor: sepaMinFeeMinor ?? current.sepaMinFeeMinor,
      promoZeroFeeThresholdMinor:
        promoZeroFeeThresholdMinor !== undefined
          ? promoZeroFeeThresholdMinor
          : current.promoZeroFeeThresholdMinor,
    };

    const updatedBy =
      typeof input.updatedBy === 'string' && input.updatedBy.trim().length > 0
        ? input.updatedBy.trim().slice(0, 64)
        : 'admin';
    const updatedAt = new Date().toISOString();

    this.overrideValues = nextValues;
    this.overrideMeta = { reason, updatedBy, updatedAt, expiresAt };
    this.auditLog.unshift({
      action: 'OVERRIDE_SET',
      reason,
      updatedBy,
      timestamp: updatedAt,
      expiresAt,
      schedule: { ...nextValues },
    });
    if (this.auditLog.length > 50) this.auditLog.pop();

    return this.getEffectiveSchedule();
  }

  public clearOverride(updatedBy = 'admin', reason = 'Reset to env defaults'): EffectiveFeeSchedule {
    this.overrideValues = null;
    this.overrideMeta = null;
    this.auditLog.unshift({
      action: 'OVERRIDE_CLEARED',
      reason,
      updatedBy: updatedBy.slice(0, 64),
      timestamp: new Date().toISOString(),
      expiresAt: null,
      schedule: { ...this.base },
    });
    if (this.auditLog.length > 50) this.auditLog.pop();
    return this.getEffectiveSchedule();
  }

  public getAuditLog(): FeeAuditEntry[] {
    return this.auditLog.map((entry) => ({ ...entry, schedule: { ...entry.schedule } }));
  }

  public calculateFee(rail: OnRampRail, fiatAmountMinor: bigint): FeeCalculationResult {
    const schedule = this.getEffectiveSchedule();

    if (rail === 'SEPA_INSTANT') {
      if (
        schedule.promoZeroFeeThresholdMinor !== null &&
        fiatAmountMinor >= schedule.promoZeroFeeThresholdMinor
      ) {
        return {
          feeMinor: 0n,
          effectiveBps: 0n,
          promoApplied: true,
          overrideActive: schedule.overrideActive,
          overrideReason: schedule.override?.reason ?? null,
          sepaFlatFeeMinor: 0n,
        };
      }

      const pctFee = (fiatAmountMinor * schedule.sepaFeeBps) / 10_000n;
      let totalFee = pctFee + schedule.sepaFlatFeeMinor;
      if (totalFee < schedule.sepaMinFeeMinor) {
        totalFee = schedule.sepaMinFeeMinor;
      }
      const effectiveBps = fiatAmountMinor > 0n ? (totalFee * 10_000n) / fiatAmountMinor : 0n;

      return {
        feeMinor: totalFee,
        effectiveBps,
        promoApplied: false,
        overrideActive: schedule.overrideActive,
        overrideReason: schedule.override?.reason ?? null,
        sepaFlatFeeMinor: schedule.sepaFlatFeeMinor,
      };
    }

    const cardFee = (fiatAmountMinor * schedule.cardFeeBps) / 10_000n;
    return {
      feeMinor: cardFee,
      effectiveBps: schedule.cardFeeBps,
      promoApplied: false,
      overrideActive: schedule.overrideActive,
      overrideReason: schedule.override?.reason ?? null,
      sepaFlatFeeMinor: 0n,
    };
  }
}
