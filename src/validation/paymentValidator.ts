import { FiatCurrencyRegistry } from '../registry/FiatCurrencyRegistry.js';
import type { Merchant, PaymentRail } from '../domain/types.js';

export interface ValidationIssue {
  field: string;
  code: string;
  message: string;
}

export class PaymentValidationError extends Error {
  public readonly statusCode = 400;
  public readonly code = 'VALIDATION_ERROR';
  public readonly issues: ValidationIssue[];

  constructor(issues: ValidationIssue[], message?: string) {
    const summary =
      message ||
      (issues.length === 1
        ? issues[0].message
        : `Payment validation failed (${issues.length} issue${issues.length === 1 ? '' : 's'}): ${issues.map((i) => `${i.field}: ${i.message}`).join('; ')}`);
    super(summary);
    this.name = 'PaymentValidationError';
    this.issues = issues;
  }
}

export class IdempotencyConflictError extends Error {
  public readonly statusCode = 409;
  public readonly code = 'IDEMPOTENCY_CONFLICT';

  constructor(idempotencyKey: string, mismatchFields: string[]) {
    super(
      `Idempotency key '${idempotencyKey}' was already used with different payment parameters (${mismatchFields.join(', ')}).`
    );
    this.name = 'IdempotencyConflictError';
  }
}

export interface CreateIntentInput {
  merchantId: string;
  amount: string;
  currency: string;
  rail: PaymentRail;
  idempotencyKey: string;
  payoutAddress?: string;
  sepaIban?: string;
  metadata?: Record<string, string>;
}

export interface SettlePaymentInput {
  intentId: string;
}

export interface RefundPaymentInput {
  intentId: string;
  amount?: string;
  reason: string;
}

const ALLOWED_RAILS: readonly PaymentRail[] = ['ONXC_NATIVE', 'SEPA_INSTANT', 'CARD'];
const SUPPORTED_CRYPTO_CURRENCIES = new Set(['ONXC', 'BTC', 'ETH', 'USDT', 'USDC']);

const MERCHANT_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{2,63}$/;
const INTENT_ID_REGEX = /^[a-zA-Z0-9_-]{4,128}$/;
const IDEMPOTENCY_KEY_REGEX = /^[a-zA-Z0-9._:-]{8,128}$/;
const STRICT_DECIMAL_REGEX = /^\d+(?:\.\d{1,8})?$/;
const HEX_ADDRESS_REGEX = /^0x(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/;
const IBAN_FORMAT_REGEX = /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/;
const METADATA_KEY_REGEX = /^[a-zA-Z0-9._:-]{1,64}$/;
const CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F]/;

const MAX_PAYMENT_AMOUNT = 1_000_000_000;
const MAX_METADATA_KEYS = 20;
const MAX_METADATA_VALUE_LENGTH = 256;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validates ISO 13616 IBAN structure and ISO 7064 Mod-97-10 checksum.
 */
export function isValidIban(rawIban: string): boolean {
  const normalized = rawIban.replace(/\s+/g, '').toUpperCase();
  if (!IBAN_FORMAT_REGEX.test(normalized)) return false;

  const rearranged = normalized.slice(4) + normalized.slice(0, 4);
  let remainder = 0;
  for (let i = 0; i < rearranged.length; i++) {
    const code = rearranged.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      remainder = (remainder * 10 + (code - 48)) % 97;
    } else if (code >= 65 && code <= 90) {
      const expanded = code - 55; // A=10 .. Z=35
      remainder = (remainder * 100 + expanded) % 97;
    } else {
      return false;
    }
  }
  return remainder === 1;
}

export function isValidHexAddress(address: string): boolean {
  return HEX_ADDRESS_REGEX.test(address.trim());
}

export function validatePositiveAmount(
  rawAmount: unknown,
  field: string,
  issues: ValidationIssue[]
): number | null {
  if (typeof rawAmount !== 'string' || rawAmount.trim() === '') {
    issues.push({
      field,
      code: 'INVALID_AMOUNT',
      message: `${field} must be a non-empty positive decimal string.`,
    });
    return null;
  }

  const trimmed = rawAmount.trim();
  if (!STRICT_DECIMAL_REGEX.test(trimmed)) {
    issues.push({
      field,
      code: 'INVALID_AMOUNT_FORMAT',
      message: `${field} must be a strict positive decimal string with up to 8 decimal places (received '${trimmed}').`,
    });
    return null;
  }

  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    issues.push({
      field,
      code: 'NON_POSITIVE_AMOUNT',
      message: `${field} must be greater than zero.`,
    });
    return null;
  }

  if (parsed > MAX_PAYMENT_AMOUNT) {
    issues.push({
      field,
      code: 'AMOUNT_EXCEEDS_LIMIT',
      message: `${field} exceeds maximum single-payment limit of ${MAX_PAYMENT_AMOUNT}.`,
    });
    return null;
  }

  return parsed;
}

function validateMetadata(
  rawMetadata: unknown,
  issues: ValidationIssue[]
): Record<string, string> | undefined {
  if (rawMetadata === undefined) return undefined;
  if (!isPlainObject(rawMetadata)) {
    issues.push({
      field: 'metadata',
      code: 'INVALID_METADATA',
      message: 'metadata must be a key-value object of strings.',
    });
    return undefined;
  }

  const entries = Object.entries(rawMetadata);
  if (entries.length > MAX_METADATA_KEYS) {
    issues.push({
      field: 'metadata',
      code: 'METADATA_TOO_MANY_KEYS',
      message: `metadata cannot exceed ${MAX_METADATA_KEYS} keys.`,
    });
    return undefined;
  }

  const normalized: Record<string, string> = {};
  for (const [key, val] of entries) {
    if (!METADATA_KEY_REGEX.test(key)) {
      issues.push({
        field: `metadata.${key}`,
        code: 'INVALID_METADATA_KEY',
        message: 'metadata keys must be 1-64 alphanumeric/._:- characters.',
      });
      continue;
    }
    if (typeof val !== 'string' || val.length > MAX_METADATA_VALUE_LENGTH || CONTROL_CHAR_REGEX.test(val)) {
      issues.push({
        field: `metadata.${key}`,
        code: 'INVALID_METADATA_VALUE',
        message: `metadata values must be strings up to ${MAX_METADATA_VALUE_LENGTH} printable characters.`,
      });
      continue;
    }
    normalized[key] = val;
  }

  return normalized;
}

function validateCurrencyAndRail(
  rawCurrency: unknown,
  rawRail: unknown,
  issues: ValidationIssue[]
): { currency: string; rail: PaymentRail } | null {
  const railValid = typeof rawRail === 'string' && (ALLOWED_RAILS as readonly string[]).includes(rawRail);
  if (!railValid) {
    issues.push({
      field: 'rail',
      code: 'INVALID_RAIL',
      message: `rail must be one of: ${ALLOWED_RAILS.join(', ')}.`,
    });
  }

  if (typeof rawCurrency !== 'string' || rawCurrency.trim() === '') {
    issues.push({
      field: 'currency',
      code: 'REQUIRED',
      message: 'currency is required.',
    });
    return null;
  }

  const currency = rawCurrency.trim().toUpperCase();
  if (!/^[A-Z0-9]{3,10}$/.test(currency)) {
    issues.push({
      field: 'currency',
      code: 'INVALID_CURRENCY_FORMAT',
      message: `currency '${currency}' is not a valid currency code.`,
    });
    return null;
  }

  if (!railValid) return null;
  const rail = rawRail as PaymentRail;
  const fiatRegistry = FiatCurrencyRegistry.getInstance();

  if (rail === 'ONXC_NATIVE') {
    if (!SUPPORTED_CRYPTO_CURRENCIES.has(currency)) {
      issues.push({
        field: 'currency',
        code: 'UNSUPPORTED_RAIL_CURRENCY',
        message: `Currency '${currency}' is not supported on rail 'ONXC_NATIVE'. Supported: ${Array.from(SUPPORTED_CRYPTO_CURRENCIES).join(', ')}.`,
      });
      return null;
    }
  } else if (rail === 'SEPA_INSTANT') {
    if (!fiatRegistry.supportsRail(currency, 'SEPA')) {
      issues.push({
        field: 'currency',
        code: 'UNSUPPORTED_RAIL_CURRENCY',
        message: `Currency '${currency}' is not supported on rail 'SEPA_INSTANT'.`,
      });
      return null;
    }
  } else if (rail === 'CARD') {
    if (!fiatRegistry.supportsRail(currency, 'CARDS')) {
      issues.push({
        field: 'currency',
        code: 'UNSUPPORTED_RAIL_CURRENCY',
        message: `Currency '${currency}' is not supported on rail 'CARD'.`,
      });
      return null;
    }
  }

  return { currency, rail };
}

export function validateCreateIntentInput(input: unknown): CreateIntentInput {
  if (!isPlainObject(input)) {
    throw new PaymentValidationError([
      { field: 'body', code: 'INVALID_BODY', message: 'Request payload must be a JSON object.' },
    ]);
  }

  const issues: ValidationIssue[] = [];

  // merchantId
  const rawMerchantId = input.merchantId;
  const merchantId = typeof rawMerchantId === 'string' ? rawMerchantId.trim() : '';
  if (!MERCHANT_ID_REGEX.test(merchantId)) {
    issues.push({
      field: 'merchantId',
      code: 'INVALID_MERCHANT_ID',
      message: 'merchantId must be 3-64 alphanumeric characters (may include _ or -).',
    });
  }

  // amount
  const parsedAmount = validatePositiveAmount(input.amount, 'amount', issues);

  // currency + rail compatibility
  const curRail = validateCurrencyAndRail(input.currency, input.rail, issues);

  // idempotencyKey
  const rawIdempotencyKey = input.idempotencyKey;
  const idempotencyKey = typeof rawIdempotencyKey === 'string' ? rawIdempotencyKey.trim() : '';
  if (!IDEMPOTENCY_KEY_REGEX.test(idempotencyKey)) {
    issues.push({
      field: 'idempotencyKey',
      code: 'INVALID_IDEMPOTENCY_KEY',
      message: 'idempotencyKey must be 8-128 characters matching [a-zA-Z0-9._:-].',
    });
  }

  // optional payoutAddress (strict 20-byte or 32-byte 0x hex)
  let payoutAddress: string | undefined;
  if (input.payoutAddress !== undefined) {
    if (typeof input.payoutAddress !== 'string' || !isValidHexAddress(input.payoutAddress)) {
      issues.push({
        field: 'payoutAddress',
        code: 'INVALID_PAYOUT_ADDRESS',
        message: 'payoutAddress must be a valid 0x-prefixed 20-byte (40 hex) or 32-byte (64 hex) address.',
      });
    } else {
      payoutAddress = input.payoutAddress.trim();
    }
  }

  // optional sepaIban (strict ISO 13616 + Mod-97 checksum)
  let sepaIban: string | undefined;
  if (input.sepaIban !== undefined) {
    if (typeof input.sepaIban !== 'string' || !isValidIban(input.sepaIban)) {
      issues.push({
        field: 'sepaIban',
        code: 'INVALID_IBAN',
        message: 'sepaIban must be a valid IBAN passing ISO 7064 Mod-97 checksum verification.',
      });
    } else {
      sepaIban = input.sepaIban.replace(/\s+/g, '').toUpperCase();
    }
  }

  // optional metadata
  const metadata = validateMetadata(input.metadata, issues);

  if (issues.length > 0 || parsedAmount === null || !curRail) {
    throw new PaymentValidationError(issues);
  }

  return {
    merchantId,
    amount: parsedAmount.toFixed(4),
    currency: curRail.currency,
    rail: curRail.rail,
    idempotencyKey,
    ...(payoutAddress ? { payoutAddress } : {}),
    ...(sepaIban ? { sepaIban } : {}),
    ...(metadata ? { metadata } : {}),
  };
}

export function validateSettlePaymentInput(input: unknown): SettlePaymentInput {
  if (!isPlainObject(input)) {
    throw new PaymentValidationError([
      { field: 'body', code: 'INVALID_BODY', message: 'Request payload must be a JSON object.' },
    ]);
  }

  const intentId = typeof input.intentId === 'string' ? input.intentId.trim() : '';
  if (!INTENT_ID_REGEX.test(intentId)) {
    throw new PaymentValidationError([
      {
        field: 'intentId',
        code: 'INVALID_INTENT_ID',
        message: 'intentId must be 4-128 characters matching [a-zA-Z0-9_-].',
      },
    ]);
  }

  return { intentId };
}

export function validateRefundPaymentInput(input: unknown): RefundPaymentInput {
  if (!isPlainObject(input)) {
    throw new PaymentValidationError([
      { field: 'body', code: 'INVALID_BODY', message: 'Request payload must be a JSON object.' },
    ]);
  }

  const issues: ValidationIssue[] = [];
  const intentId = typeof input.intentId === 'string' ? input.intentId.trim() : '';
  if (!INTENT_ID_REGEX.test(intentId)) {
    issues.push({
      field: 'intentId',
      code: 'INVALID_INTENT_ID',
      message: 'intentId must be 4-128 characters matching [a-zA-Z0-9_-].',
    });
  }

  let normalizedAmount: string | undefined;
  if (input.amount !== undefined) {
    const parsed = validatePositiveAmount(input.amount, 'amount', issues);
    if (parsed !== null) {
      normalizedAmount = parsed.toFixed(4);
    }
  }

  const rawReason = input.reason;
  const reason = typeof rawReason === 'string' ? rawReason.trim() : '';
  if (reason.length < 3 || reason.length > 256 || CONTROL_CHAR_REGEX.test(reason)) {
    issues.push({
      field: 'reason',
      code: 'INVALID_REASON',
      message: 'reason must be a printable string between 3 and 256 characters.',
    });
  }

  if (issues.length > 0) {
    throw new PaymentValidationError(issues);
  }

  return {
    intentId,
    ...(normalizedAmount !== undefined ? { amount: normalizedAmount } : {}),
    reason,
  };
}

export function validateMerchantInput(input: unknown): Merchant {
  if (!isPlainObject(input)) {
    throw new PaymentValidationError([
      { field: 'body', code: 'INVALID_BODY', message: 'Merchant payload must be a JSON object.' },
    ]);
  }

  const issues: ValidationIssue[] = [];
  const id = typeof input.id === 'string' ? input.id.trim() : '';
  if (!MERCHANT_ID_REGEX.test(id)) {
    issues.push({
      field: 'id',
      code: 'INVALID_MERCHANT_ID',
      message: 'Merchant id must be 3-64 alphanumeric characters (may include _ or -).',
    });
  }

  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name.length < 2 || name.length > 120 || CONTROL_CHAR_REGEX.test(name)) {
    issues.push({
      field: 'name',
      code: 'INVALID_MERCHANT_NAME',
      message: 'Merchant name must be 2-120 printable characters.',
    });
  }

  const payoutAddress = typeof input.payoutAddress === 'string' ? input.payoutAddress.trim() : '';
  if (!isValidHexAddress(payoutAddress)) {
    issues.push({
      field: 'payoutAddress',
      code: 'INVALID_PAYOUT_ADDRESS',
      message: 'payoutAddress must be a valid 0x-prefixed 20-byte or 32-byte address.',
    });
  }

  let sepaIban: string | undefined;
  if (input.sepaIban !== undefined) {
    if (typeof input.sepaIban !== 'string' || !isValidIban(input.sepaIban)) {
      issues.push({
        field: 'sepaIban',
        code: 'INVALID_IBAN',
        message: 'sepaIban must be a valid IBAN passing ISO 7064 Mod-97 checksum verification.',
      });
    } else {
      sepaIban = input.sepaIban.replace(/\s+/g, '').toUpperCase();
    }
  }

  const rawRails = input.activeRails;
  const activeRails: PaymentRail[] = [];
  if (!Array.isArray(rawRails) || rawRails.length === 0) {
    issues.push({
      field: 'activeRails',
      code: 'INVALID_ACTIVE_RAILS',
      message: 'activeRails must be a non-empty array of supported payment rails.',
    });
  } else {
    for (const r of rawRails) {
      if (typeof r !== 'string' || !(ALLOWED_RAILS as readonly string[]).includes(r)) {
        issues.push({
          field: 'activeRails',
          code: 'INVALID_RAIL',
          message: `Unsupported rail '${String(r)}'. Allowed: ${ALLOWED_RAILS.join(', ')}.`,
        });
      } else if (!activeRails.includes(r as PaymentRail)) {
        activeRails.push(r as PaymentRail);
      }
    }
  }

  if (issues.length > 0) {
    throw new PaymentValidationError(issues);
  }

  return {
    id,
    name,
    payoutAddress,
    ...(sepaIban ? { sepaIban } : {}),
    activeRails,
  };
}
