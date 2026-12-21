import crypto from 'node:crypto';
import { createCloudEvent, type CloudEvent } from '../domain/events.js';
import {
  DoubleEntryLedger,
  LedgerAccounts,
  type AtomicLedgerPosting,
} from '../ledger/DoubleEntryLedger.js';
import type { OnRampPersistencePort } from '../db/PostgresOnRampRepository.js';
import { ComplianceGate } from '../compliance/ComplianceGate.js';
import type { CardProcessorAdapter } from '../adapters/StripeCardAdapter.js';
import {
  SepaInstantService,
  type InboundSepaTransfer,
  type SepaDepositInstructions,
} from '../rails/SepaInstantService.js';
import {
  TreasuryDeliveryWorker,
  type TreasuryDeliveryResult,
} from '../treasury/TreasuryDeliveryWorker.js';
import {
  IdempotencyConflictError,
  PaymentValidationError,
  isValidHexAddress,
  validatePositiveAmount,
  type ValidationIssue,
} from '../validation/paymentValidator.js';
import { FiatCurrencyRegistry } from '../registry/FiatCurrencyRegistry.js';
import {
  FeeScheduleManager,
  type AdminFeeOverrideInput,
  type EffectiveFeeSchedule,
  type FeeAuditEntry,
} from '../config/FeeScheduleManager.js';

export type OnRampRail = 'CARD' | 'SEPA_INSTANT';
export type OnRampOrderStatus =
  | 'AWAITING_PAYMENT'
  | 'FIAT_SETTLED'
  | 'DELIVERING'
  | 'DELIVERED'
  | 'MANUAL_REVIEW'
  | 'DISPUTED'
  | 'FAILED';

export interface OnRampOrder {
  id: string;
  idempotencyKey: string;
  userId: string;
  kycCheckId: string;
  rail: OnRampRail;
  status: OnRampOrderStatus;
  fiatAmountMinor: bigint;
  fiatFeeMinor: bigint;
  fiatNetMinor: bigint;
  fiatCurrency: string;
  onxcAmountNano: bigint;
  destinationAddress: string;
  providerRef?: string;
  clientSecret?: string;
  checkoutUrl?: string;
  sepaInstructions?: SepaDepositInstructions;
  delivery?: TreasuryDeliveryResult;
  manualReviewReason?: string;
  returnPain001Xml?: string;
  quoteExpiresAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateOnRampOrderInput {
  userId: string;
  rail: OnRampRail;
  fiatAmount: string;
  fiatCurrency: string;
  destinationAddress: string;
  idempotencyKey: string;
}

export const OnRampEventTypes = {
  ORDER_CREATED: 'com.oenexa.pay.onramp.order.created.v1',
  FIAT_SETTLED: 'com.oenexa.pay.onramp.fiat.settled.v1',
  DELIVERY_REQUESTED: 'com.oenexa.pay.onramp.delivery.requested.v1',
  DELIVERED: 'com.oenexa.pay.onramp.delivered.v1',
  MANUAL_REVIEW: 'com.oenexa.pay.onramp.manual_review.v1',
  DISPUTED: 'com.oenexa.pay.onramp.disputed.v1',
  FAILED: 'com.oenexa.pay.onramp.failed.v1',
} as const;

export class RailDisabledError extends Error {
  public readonly statusCode = 503;
  public readonly code = 'RAIL_DISABLED';

  constructor(rail: OnRampRail) {
    super(`On-ramp rail '${rail}' is currently paused by operational kill-switch.`);
    this.name = 'RailDisabledError';
  }
}

const NANO_PER_ONXC = 1_000_000_000n;
const USER_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{2,63}$/;
const IDEMP_REGEX = /^[a-zA-Z0-9._:-]{8,128}$/;

export interface OnRampQuote {
  rail: OnRampRail;
  fiatCurrency: string;
  fiatAmountMinor: bigint;
  fiatFeeMinor: bigint;
  fiatNetMinor: bigint;
  feeBps: bigint;
  sepaFlatFeeMinor: bigint;
  promoApplied: boolean;
  overrideActive: boolean;
  overrideReason: string | null;
  onxcAmountNano: bigint;
  onxcDisplayAmount: string;
  priceMinorPerOnxc: bigint;
  expiresAt: string;
}

export interface OnRampServiceConfig {
  ledger: DoubleEntryLedger;
  complianceGate: ComplianceGate;
  cardAdapter: CardProcessorAdapter;
  sepaService: SepaInstantService;
  treasuryWorker: TreasuryDeliveryWorker;
  persistence?: OnRampPersistencePort;
  feeSchedule?: FeeScheduleManager;
  /** Fixed or oracle price: minor fiat units per 1 ONXC (e.g., 100n = €1.00 / ONXC). */
  onxcPriceMinorPerUnit?: bigint;
  /** Card fee in basis points (e.g., 250 = 2.50%). */
  cardFeeBps?: bigint;
  /** SEPA Instant fee in basis points (e.g., 15 = 0.15% ultra-low). */
  sepaFeeBps?: bigint;
  sepaFlatFeeMinor?: bigint;
  sepaMinFeeMinor?: bigint;
  promoZeroFeeThresholdMinor?: bigint | null;
  quoteTtlMs?: number;
  publicBaseUrl?: string;
}

export class OnRampService {
  private readonly ledger: DoubleEntryLedger;
  private readonly complianceGate: ComplianceGate;
  private readonly cardAdapter: CardProcessorAdapter;
  private readonly sepaService: SepaInstantService;
  private readonly treasuryWorker: TreasuryDeliveryWorker;
  private readonly persistence?: OnRampPersistencePort;
  private readonly feeSchedule: FeeScheduleManager;
  private readonly onxcPriceMinorPerUnit: bigint;
  private readonly quoteTtlMs: number;
  private readonly publicBaseUrl: string;

  private ordersById = new Map<string, OnRampOrder>();
  private ordersByIdempotency = new Map<string, string>();
  private ordersByProviderRef = new Map<string, string>();
  private ordersBySepaRef = new Map<string, string>();
  private processedWebhookEvents = new Set<string>();
  private outbox: CloudEvent<any>[] = [];

  constructor(config: OnRampServiceConfig) {
    this.ledger = config.ledger;
    this.complianceGate = config.complianceGate;
    this.cardAdapter = config.cardAdapter;
    this.sepaService = config.sepaService;
    this.treasuryWorker = config.treasuryWorker;
    this.persistence = config.persistence;
    this.onxcPriceMinorPerUnit = config.onxcPriceMinorPerUnit ?? 100n; // default 1.00 fiat per ONXC
    this.feeSchedule =
      config.feeSchedule ??
      new FeeScheduleManager({
        ...(config.cardFeeBps !== undefined ? { cardFeeBps: config.cardFeeBps } : {}),
        ...(config.sepaFeeBps !== undefined ? { sepaFeeBps: config.sepaFeeBps } : {}),
        ...(config.sepaFlatFeeMinor !== undefined ? { sepaFlatFeeMinor: config.sepaFlatFeeMinor } : {}),
        ...(config.sepaMinFeeMinor !== undefined ? { sepaMinFeeMinor: config.sepaMinFeeMinor } : {}),
        ...(config.promoZeroFeeThresholdMinor !== undefined
          ? { promoZeroFeeThresholdMinor: config.promoZeroFeeThresholdMinor }
          : {}),
      });
    this.quoteTtlMs = config.quoteTtlMs ?? 5 * 60 * 1000;
    this.publicBaseUrl = (config.publicBaseUrl ?? process.env.PUBLIC_BASE_URL ?? 'https://oenexa.com').replace(
      /\/+$/,
      ''
    );
  }

  public computeQuote(params: {
    rail: OnRampRail;
    fiatAmount: string;
    fiatCurrency: string;
  }): OnRampQuote {
    const issues: ValidationIssue[] = [];
    const rail = params.rail === 'CARD' || params.rail === 'SEPA_INSTANT' ? params.rail : null;
    if (!rail) {
      issues.push({ field: 'rail', code: 'INVALID_RAIL', message: 'rail must be CARD or SEPA_INSTANT.' });
    }
    const parsedAmount = validatePositiveAmount(params.fiatAmount, 'fiatAmount', issues);
    const fiatCurrency = typeof params.fiatCurrency === 'string' ? params.fiatCurrency.trim().toUpperCase() : '';
    const fiatRegistry = FiatCurrencyRegistry.getInstance();
    if (rail === 'SEPA_INSTANT' && fiatCurrency !== 'EUR') {
      issues.push({ field: 'fiatCurrency', code: 'UNSUPPORTED_RAIL_CURRENCY', message: 'SEPA_INSTANT requires EUR.' });
    } else if (rail === 'CARD' && !fiatRegistry.supportsRail(fiatCurrency, 'CARDS')) {
      issues.push({
        field: 'fiatCurrency',
        code: 'UNSUPPORTED_RAIL_CURRENCY',
        message: `Currency '${fiatCurrency}' is not supported for CARD on-ramp.`,
      });
    }
    if (issues.length > 0 || parsedAmount === null || !rail) {
      throw new PaymentValidationError(issues);
    }

    const fiatAmountMinor = fiatRegistry.toMinorUnits(parsedAmount, fiatCurrency);
    const feeCalc = this.feeSchedule.calculateFee(rail, fiatAmountMinor);
    const fiatFeeMinor = feeCalc.feeMinor;
    const fiatNetMinor = fiatAmountMinor - fiatFeeMinor;
    if (fiatNetMinor <= 0n) {
      throw new PaymentValidationError([
        { field: 'fiatAmount', code: 'AMOUNT_BELOW_FEE', message: 'fiatAmount must exceed processing fee.' },
      ]);
    }
    const onxcAmountNano = (fiatNetMinor * NANO_PER_ONXC) / this.onxcPriceMinorPerUnit;
    const whole = onxcAmountNano / NANO_PER_ONXC;
    const frac = (onxcAmountNano % NANO_PER_ONXC).toString().padStart(9, '0').slice(0, 4);

    return {
      rail,
      fiatCurrency,
      fiatAmountMinor,
      fiatFeeMinor,
      fiatNetMinor,
      feeBps: feeCalc.effectiveBps,
      sepaFlatFeeMinor: feeCalc.sepaFlatFeeMinor,
      promoApplied: feeCalc.promoApplied,
      overrideActive: feeCalc.overrideActive,
      overrideReason: feeCalc.overrideReason,
      onxcAmountNano,
      onxcDisplayAmount: `${whole.toString()}.${frac}`,
      priceMinorPerOnxc: this.onxcPriceMinorPerUnit,
      expiresAt: new Date(Date.now() + this.quoteTtlMs).toISOString(),
    };
  }

  public getFeeSchedule(): EffectiveFeeSchedule {
    return this.feeSchedule.getEffectiveSchedule();
  }

  public setAdminFeeOverride(input: AdminFeeOverrideInput): EffectiveFeeSchedule {
    return this.feeSchedule.setOverride(input);
  }

  public clearAdminFeeOverride(updatedBy?: string, reason?: string): EffectiveFeeSchedule {
    return this.feeSchedule.clearOverride(updatedBy, reason);
  }

  public getFeeAuditLog(): FeeAuditEntry[] {
    return this.feeSchedule.getAuditLog();
  }

  public async getSepaOrderDetails(orderId: string): Promise<{
    orderId: string;
    status: OnRampOrderStatus;
    fiatCurrency: string;
    fiatAmountMinor: bigint;
    fiatFeeMinor: bigint;
    fiatNetMinor: bigint;
    onxcAmountNano: bigint;
    destinationAddress: string;
    quoteExpiresAt: string;
    sepaInstructions: SepaDepositInstructions;
    delivery?: TreasuryDeliveryResult;
  } | null> {
    const order = await this.findOrderDurable(orderId);
    if (!order || order.rail !== 'SEPA_INSTANT' || !order.sepaInstructions) {
      return null;
    }
    return {
      orderId: order.id,
      status: order.status,
      fiatCurrency: order.fiatCurrency,
      fiatAmountMinor: order.fiatAmountMinor,
      fiatFeeMinor: order.fiatFeeMinor,
      fiatNetMinor: order.fiatNetMinor,
      onxcAmountNano: order.onxcAmountNano,
      destinationAddress: order.destinationAddress,
      quoteExpiresAt: order.quoteExpiresAt,
      sepaInstructions: order.sepaInstructions,
      ...(order.delivery ? { delivery: order.delivery } : {}),
    };
  }

  private validateCreateInput(input: unknown): {
    userId: string;
    rail: OnRampRail;
    fiatAmountMinor: bigint;
    fiatCurrency: string;
    destinationAddress: string;
    idempotencyKey: string;
  } {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw new PaymentValidationError([
        { field: 'body', code: 'INVALID_BODY', message: 'On-ramp order payload must be a JSON object.' },
      ]);
    }

    const raw = input as Record<string, unknown>;
    const issues: ValidationIssue[] = [];

    const userId = typeof raw.userId === 'string' ? raw.userId.trim() : '';
    if (!USER_ID_REGEX.test(userId)) {
      issues.push({
        field: 'userId',
        code: 'INVALID_USER_ID',
        message: 'userId must be 3-64 alphanumeric/._- characters.',
      });
    }

    const rail = raw.rail === 'CARD' || raw.rail === 'SEPA_INSTANT' ? raw.rail : null;
    if (!rail) {
      issues.push({
        field: 'rail',
        code: 'INVALID_RAIL',
        message: 'rail must be CARD or SEPA_INSTANT.',
      });
    }

    const parsedAmount = validatePositiveAmount(raw.fiatAmount, 'fiatAmount', issues);

    const fiatCurrency = typeof raw.fiatCurrency === 'string' ? raw.fiatCurrency.trim().toUpperCase() : '';
    const fiatRegistry = FiatCurrencyRegistry.getInstance();
    if (rail === 'SEPA_INSTANT') {
      if (fiatCurrency !== 'EUR') {
        issues.push({
          field: 'fiatCurrency',
          code: 'UNSUPPORTED_RAIL_CURRENCY',
          message: 'SEPA_INSTANT on-ramp requires EUR.',
        });
      }
    } else if (rail === 'CARD') {
      if (!fiatRegistry.supportsRail(fiatCurrency, 'CARDS')) {
        issues.push({
          field: 'fiatCurrency',
          code: 'UNSUPPORTED_RAIL_CURRENCY',
          message: `Currency '${fiatCurrency}' is not supported for CARD on-ramp.`,
        });
      }
    }

    const destinationAddress =
      typeof raw.destinationAddress === 'string' ? raw.destinationAddress.trim() : '';
    if (!isValidHexAddress(destinationAddress)) {
      issues.push({
        field: 'destinationAddress',
        code: 'INVALID_DESTINATION_ADDRESS',
        message: 'destinationAddress must be a valid 0x-prefixed 20-byte or 32-byte ONXC address.',
      });
    }

    const idempotencyKey =
      typeof raw.idempotencyKey === 'string' ? raw.idempotencyKey.trim() : '';
    if (!IDEMP_REGEX.test(idempotencyKey)) {
      issues.push({
        field: 'idempotencyKey',
        code: 'INVALID_IDEMPOTENCY_KEY',
        message: 'idempotencyKey must be 8-128 characters matching [a-zA-Z0-9._:-].',
      });
    }

    if (issues.length > 0 || parsedAmount === null || !rail) {
      throw new PaymentValidationError(issues);
    }

    const fiatAmountMinor = fiatRegistry.toMinorUnits(parsedAmount, fiatCurrency);
    if (fiatAmountMinor <= 0n) {
      throw new PaymentValidationError([
        { field: 'fiatAmount', code: 'NON_POSITIVE_AMOUNT', message: 'fiatAmount must be >= 1 minor unit.' },
      ]);
    }

    return {
      userId,
      rail,
      fiatAmountMinor,
      fiatCurrency,
      destinationAddress,
      idempotencyKey,
    };
  }

  public async createOrder(input: CreateOnRampOrderInput): Promise<OnRampOrder> {
    const validated = this.validateCreateInput(input);

    // Operational rail kill-switches (fail-closed when explicitly disabled)
    if (validated.rail === 'CARD' && process.env.ONRAMP_CARD_ENABLED === 'false') {
      throw new RailDisabledError('CARD');
    }
    if (validated.rail === 'SEPA_INSTANT' && process.env.ONRAMP_SEPA_ENABLED === 'false') {
      throw new RailDisabledError('SEPA_INSTANT');
    }

    // Idempotency check with strict payload fingerprint verification (memory + durable DB read-through)
    const existingId = this.ordersByIdempotency.get(validated.idempotencyKey);
    let existing = existingId ? this.ordersById.get(existingId) : undefined;
    if (!existing && this.persistence) {
      const fromDb = await this.persistence.findOrderByIdempotencyKey(validated.idempotencyKey);
      if (fromDb) {
        existing = fromDb;
        this.ordersById.set(fromDb.id, fromDb);
        this.ordersByIdempotency.set(fromDb.idempotencyKey, fromDb.id);
        if (fromDb.providerRef) this.ordersByProviderRef.set(fromDb.providerRef, fromDb.id);
        if (fromDb.sepaInstructions) this.ordersBySepaRef.set(fromDb.sepaInstructions.reference, fromDb.id);
      }
    }
    if (existing) {
      const mismatches: string[] = [];
      if (existing.userId !== validated.userId) mismatches.push('userId');
      if (existing.rail !== validated.rail) mismatches.push('rail');
      if (existing.fiatAmountMinor !== validated.fiatAmountMinor) mismatches.push('fiatAmount');
      if (existing.fiatCurrency !== validated.fiatCurrency) mismatches.push('fiatCurrency');
      if (existing.destinationAddress !== validated.destinationAddress) mismatches.push('destinationAddress');
      if (mismatches.length > 0) {
        throw new IdempotencyConflictError(validated.idempotencyKey, mismatches);
      }
      return existing;
    }

    // Fail-closed KYC / AML / Sanctions & Velocity gate (combining KYC + DB spend)
    const recordedSpent = this.persistence
      ? await this.persistence.getUserSpentMinor(validated.userId)
      : undefined;
    const compliance = await this.complianceGate.evaluateOrder({
      userId: validated.userId,
      fiatAmountMinor: validated.fiatAmountMinor,
      destinationAddress: validated.destinationAddress,
      recordedSpent,
    });

    const feeCalc = this.feeSchedule.calculateFee(validated.rail, validated.fiatAmountMinor);
    const fiatFeeMinor = feeCalc.feeMinor;
    const fiatNetMinor = validated.fiatAmountMinor - fiatFeeMinor;
    if (fiatNetMinor <= 0n) {
      throw new PaymentValidationError([
        { field: 'fiatAmount', code: 'AMOUNT_BELOW_FEE', message: 'fiatAmount must exceed processing fee.' },
      ]);
    }

    const onxcAmountNano = (fiatNetMinor * NANO_PER_ONXC) / this.onxcPriceMinorPerUnit;
    if (onxcAmountNano <= 0n) {
      throw new PaymentValidationError([
        { field: 'fiatAmount', code: 'DUST_ORDER', message: 'Order converts to 0 nano-ONXC.' },
      ]);
    }

    const orderId = crypto.randomUUID();
    const now = new Date();
    const order: OnRampOrder = {
      id: orderId,
      idempotencyKey: validated.idempotencyKey,
      userId: validated.userId,
      kycCheckId: compliance.checkId,
      rail: validated.rail,
      status: 'AWAITING_PAYMENT',
      fiatAmountMinor: validated.fiatAmountMinor,
      fiatFeeMinor,
      fiatNetMinor,
      fiatCurrency: validated.fiatCurrency,
      onxcAmountNano,
      destinationAddress: validated.destinationAddress,
      quoteExpiresAt: new Date(now.getTime() + this.quoteTtlMs).toISOString(),
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };

    if (validated.rail === 'CARD') {
      const whole = onxcAmountNano / NANO_PER_ONXC;
      const frac = (onxcAmountNano % NANO_PER_ONXC).toString().padStart(9, '0').slice(0, 4);
      const onxcDisplay = `${whole.toString()}.${frac}`;
      const pi =
        typeof this.cardAdapter.createCheckoutSession === 'function'
          ? await this.cardAdapter.createCheckoutSession({
              amountMinor: validated.fiatAmountMinor,
              currency: validated.fiatCurrency,
              orderId,
              userId: validated.userId,
              onxcDisplayAmount: onxcDisplay,
              successUrl: `${this.publicBaseUrl}/buy?order=${orderId}&status=success`,
              cancelUrl: `${this.publicBaseUrl}/buy?order=${orderId}&status=cancelled`,
              idempotencyKey: validated.idempotencyKey,
            })
          : await this.cardAdapter.createPaymentIntent({
              amountMinor: validated.fiatAmountMinor,
              currency: validated.fiatCurrency,
              orderId,
              userId: validated.userId,
              idempotencyKey: validated.idempotencyKey,
            });
      order.providerRef = pi.providerRef;
      order.clientSecret = pi.clientSecret;
      order.checkoutUrl = pi.checkoutUrl;
      this.ordersByProviderRef.set(pi.providerRef, orderId);
    } else {
      const instructions = this.sepaService.buildDepositInstructions(orderId, validated.fiatAmountMinor);
      order.sepaInstructions = instructions;
      this.ordersBySepaRef.set(instructions.reference, orderId);
    }

    if (this.persistence) {
      await this.persistence.saveOrder(order);
    }
    this.ordersById.set(orderId, order);
    this.ordersByIdempotency.set(validated.idempotencyKey, orderId);
    await this.emitEvent(OnRampEventTypes.ORDER_CREATED, orderId, {
      orderId,
      userId: order.userId,
      rail: order.rail,
      fiatAmountMinor: order.fiatAmountMinor.toString(),
      fiatCurrency: order.fiatCurrency,
      onxcAmountNano: order.onxcAmountNano.toString(),
    });

    return order;
  }

  /**
   * Handles verified Stripe webhooks (`payment_intent.succeeded`, `checkout.session.completed`, `charge.dispute.created`).
   */
  public async handleStripeWebhook(
    rawBody: string,
    signatureHeader: string | undefined
  ): Promise<{ deduplicated: boolean; order?: OnRampOrder }> {
    const event = this.cardAdapter.verifyWebhookEvent(rawBody, signatureHeader);
    const dedupKey = `STRIPE:${event.id}`;
    if (this.processedWebhookEvents.has(dedupKey)) {
      return { deduplicated: true };
    }

    const providerRef = event.data.object.id;
    let orderId = this.ordersByProviderRef.get(providerRef);
    let order = orderId ? this.ordersById.get(orderId) : undefined;
    if (!order && this.persistence) {
      const fromDb = await this.persistence.findOrderByProviderRef(providerRef);
      if (fromDb) {
        order = fromDb;
        orderId = fromDb.id;
        this.ordersById.set(fromDb.id, fromDb);
        this.ordersByProviderRef.set(providerRef, fromDb.id);
      }
    }

    if (this.persistence) {
      const payloadSha256 = crypto.createHash('sha256').update(rawBody, 'utf8').digest('hex');
      const isNew = await this.persistence.recordWebhookIfNew({
        id: crypto.randomUUID(),
        provider: 'STRIPE',
        providerEventId: event.id,
        eventType: event.type,
        orderId,
        payloadSha256,
      });
      if (!isNew) {
        this.processedWebhookEvents.add(dedupKey);
        return { deduplicated: true };
      }
    }

    if (!order) {
      this.processedWebhookEvents.add(dedupKey);
      return { deduplicated: false };
    }

    if (event.type === 'charge.dispute.created') {
      order.status = 'DISPUTED';
      order.updatedAt = new Date().toISOString();
      if (this.persistence) await this.persistence.updateOrderStatus(order);
      this.processedWebhookEvents.add(dedupKey);
      await this.emitEvent(OnRampEventTypes.DISPUTED, order.id, {
        orderId: order.id,
        providerEventId: event.id,
      });
      return { deduplicated: false, order };
    }

    if (event.type === 'payment_intent.payment_failed') {
      order.status = 'FAILED';
      order.updatedAt = new Date().toISOString();
      if (this.persistence) await this.persistence.updateOrderStatus(order);
      this.processedWebhookEvents.add(dedupKey);
      await this.emitEvent(OnRampEventTypes.FAILED, order.id, {
        orderId: order.id,
        providerEventId: event.id,
      });
      return { deduplicated: false, order };
    }

    if (event.type !== 'payment_intent.succeeded' && event.type !== 'checkout.session.completed') {
      this.processedWebhookEvents.add(dedupKey);
      return { deduplicated: false, order };
    }

    const receivedMinor = BigInt(
      event.data.object.amount_received ?? event.data.object.amount_total ?? event.data.object.amount ?? 0
    );
    if (receivedMinor !== order.fiatAmountMinor) {
      order.status = 'MANUAL_REVIEW';
      order.manualReviewReason = `Stripe amount mismatch: received ${receivedMinor}, expected ${order.fiatAmountMinor}.`;
      order.updatedAt = new Date().toISOString();
      if (this.persistence) await this.persistence.updateOrderStatus(order);
      this.processedWebhookEvents.add(dedupKey);
      await this.emitEvent(OnRampEventTypes.MANUAL_REVIEW, order.id, {
        orderId: order.id,
        reason: order.manualReviewReason,
      });
      return { deduplicated: false, order };
    }

    await this.settleFiatAndDeliverOnxc(order, LedgerAccounts.FIAT_STRIPE_RECEIVABLE);
    this.processedWebhookEvents.add(dedupKey);
    return { deduplicated: false, order };
  }

  /**
   * Handles verified inbound SEPA Instant transfer notifications.
   */
  public async handleSepaInbound(
    inbound: InboundSepaTransfer
  ): Promise<{ deduplicated: boolean; order?: OnRampOrder }> {
    const dedupKey = `SEPA_EMI:${inbound.providerEventId}`;
    if (this.processedWebhookEvents.has(dedupKey)) {
      return { deduplicated: true };
    }

    const normRef = inbound.reference.trim().toUpperCase();
    let orderId = this.ordersBySepaRef.get(normRef);
    let order = orderId ? this.ordersById.get(orderId) : undefined;
    if (!order && this.persistence) {
      const fromDb = await this.persistence.findOrderBySepaRef(normRef);
      if (fromDb) {
        order = fromDb;
        orderId = fromDb.id;
        this.ordersById.set(fromDb.id, fromDb);
        this.ordersBySepaRef.set(normRef, fromDb.id);
      }
    }

    if (this.persistence) {
      const payloadSha256 = crypto
        .createHash('sha256')
        .update(JSON.stringify({ ...inbound, amountMinor: inbound.amountMinor.toString() }), 'utf8')
        .digest('hex');
      const isNew = await this.persistence.recordWebhookIfNew({
        id: crypto.randomUUID(),
        provider: 'SEPA_EMI',
        providerEventId: inbound.providerEventId,
        eventType: 'sepa.instant.credit',
        orderId,
        payloadSha256,
      });
      if (!isNew) {
        this.processedWebhookEvents.add(dedupKey);
        return { deduplicated: true };
      }
    }

    if (!order) {
      this.processedWebhookEvents.add(dedupKey);
      return { deduplicated: false };
    }

    const verification = this.sepaService.verifyInboundTransfer(
      inbound,
      order.sepaInstructions!.reference,
      order.fiatAmountMinor
    );

    if (!verification.matched) {
      order.status = 'MANUAL_REVIEW';
      order.manualReviewReason = verification.reason;
      order.returnPain001Xml = verification.returnPain001Xml;
      order.updatedAt = new Date().toISOString();
      if (this.persistence) await this.persistence.updateOrderStatus(order);
      this.processedWebhookEvents.add(dedupKey);
      await this.emitEvent(OnRampEventTypes.MANUAL_REVIEW, order.id, {
        orderId: order.id,
        reason: verification.reason,
      });
      return { deduplicated: false, order };
    }

    await this.settleFiatAndDeliverOnxc(order, LedgerAccounts.FIAT_SEPA_CLEARING);
    this.processedWebhookEvents.add(dedupKey);
    return { deduplicated: false, order };
  }

  private async settleFiatAndDeliverOnxc(
    order: OnRampOrder,
    fiatClearingAccount: typeof LedgerAccounts.FIAT_SEPA_CLEARING | typeof LedgerAccounts.FIAT_STRIPE_RECEIVABLE
  ): Promise<void> {
    if (order.status === 'DELIVERED') return;

    // 1. Post Fiat Settlement Double-Entry Journal (exact minor units)
    const fiatPostings: AtomicLedgerPosting[] = [
      {
        accountCode: fiatClearingAccount,
        asset: order.fiatCurrency,
        direction: 'DEBIT' as const,
        amountAtomic: order.fiatAmountMinor,
      },
      {
        accountCode: LedgerAccounts.BUYER_FIAT_LIABILITY,
        ownerId: order.userId,
        asset: order.fiatCurrency,
        direction: 'CREDIT' as const,
        amountAtomic: order.fiatNetMinor,
      },
    ];
    if (order.fiatFeeMinor > 0n) {
      fiatPostings.push({
        accountCode: LedgerAccounts.ONRAMP_FEE_REVENUE,
        asset: order.fiatCurrency,
        direction: 'CREDIT' as const,
        amountAtomic: order.fiatFeeMinor,
      });
    }

    const fiatJournal = this.ledger.postJournal({
      orderId: order.id,
      journalType: 'ONRAMP_FIAT_SETTLEMENT',
      idempotencyKey: `jrnl:fiat:${order.id}`,
      postings: fiatPostings,
    });
    if (this.persistence) {
      await this.persistence.saveLedgerJournal(fiatJournal);
    }

    order.status = 'FIAT_SETTLED';
    order.updatedAt = new Date().toISOString();
    if (this.persistence) {
      await this.persistence.updateOrderStatus(order);
    }
    await this.emitEvent(OnRampEventTypes.FIAT_SETTLED, order.id, {
      orderId: order.id,
      rail: order.rail,
      fiatAmountMinor: order.fiatAmountMinor.toString(),
      fiatCurrency: order.fiatCurrency,
    });

    // 2. Post ONXC Delivery Liability Journal & Execute Treasury Transfer
    order.status = 'DELIVERING';
    await this.emitEvent(OnRampEventTypes.DELIVERY_REQUESTED, order.id, {
      orderId: order.id,
      destinationAddress: order.destinationAddress,
      amountNanoOnxc: order.onxcAmountNano.toString(),
    });

    const delivery = await this.treasuryWorker.deliverOnxc({
      orderId: order.id,
      destinationAddress: order.destinationAddress,
      amountNanoOnxc: order.onxcAmountNano,
    });
    if (this.persistence) {
      await this.persistence.saveTreasuryDelivery(delivery);
    }

    const onxcJournal = this.ledger.postJournal({
      orderId: order.id,
      journalType: 'ONRAMP_ONXC_DELIVERY',
      idempotencyKey: `jrnl:onxc:${order.id}`,
      postings: [
        {
          accountCode: LedgerAccounts.BUYER_ONXC_LIABILITY,
          ownerId: order.userId,
          asset: 'ONXC',
          direction: 'DEBIT',
          amountAtomic: order.onxcAmountNano,
        },
        {
          accountCode: LedgerAccounts.ONXC_HOT_TREASURY,
          asset: 'ONXC',
          direction: 'CREDIT',
          amountAtomic: order.onxcAmountNano,
        },
      ],
    });
    if (this.persistence) {
      await this.persistence.saveLedgerJournal(onxcJournal);
    }

    order.delivery = delivery;
    order.status = 'DELIVERED';
    order.updatedAt = new Date().toISOString();
    if (this.persistence) {
      await this.persistence.updateOrderStatus(order);
    }
    await this.emitEvent(OnRampEventTypes.DELIVERED, order.id, {
      orderId: order.id,
      txHash: delivery.txHash,
      explorerUrl: delivery.explorerUrl,
      amountNanoOnxc: delivery.amountNanoOnxc.toString(),
    });
  }

  public getOrder(orderId: string): OnRampOrder | undefined {
    return this.ordersById.get(orderId);
  }

  public async findOrderDurable(orderId: string): Promise<OnRampOrder | undefined> {
    const cached = this.ordersById.get(orderId);
    if (cached) return cached;
    if (!this.persistence) return undefined;
    const fromDb = await this.persistence.findOrderById(orderId);
    if (fromDb) {
      this.ordersById.set(fromDb.id, fromDb);
      return fromDb;
    }
    return undefined;
  }

  public async listOrders(filters?: {
    userId?: string;
    status?: OnRampOrderStatus;
    limit?: number;
  }): Promise<OnRampOrder[]> {
    const limit = Math.min(Math.max(1, filters?.limit ?? 50), 100);
    const merged = new Map<string, OnRampOrder>();
    if (this.persistence?.listOrders) {
      const dbOrders = await this.persistence.listOrders({ userId: filters?.userId, limit });
      for (const ord of dbOrders) {
        merged.set(ord.id, ord);
      }
    }
    for (const ord of this.ordersById.values()) {
      merged.set(ord.id, ord);
    }
    let items = Array.from(merged.values());
    if (filters?.userId) {
      items = items.filter((o) => o.userId === filters.userId);
    }
    if (filters?.status) {
      items = items.filter((o) => o.status === filters.status);
    }
    items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return items.slice(0, limit);
  }

  public async reconcileCamt053Statement(camt053Xml: string): Promise<{
    statement: ReturnType<SepaInstantService['reconcileBankStatement']>;
    ledgerSepaClearingMinor: bigint;
    statementClosingMinor: bigint;
    discrepancyMinor: bigint;
    ledgerMatched: boolean;
  }> {
    const statement = this.sepaService.reconcileBankStatement(camt053Xml);
    const ledgerSepaClearingMinor = this.persistence
      ? await this.persistence.getLedgerBalanceByAccount(LedgerAccounts.FIAT_SEPA_CLEARING, statement.currency)
      : this.ledger.getAccountBalance(LedgerAccounts.FIAT_SEPA_CLEARING, statement.currency);
    const statementClosingMinor = BigInt(Math.round(statement.closingBalance * 100));
    const discrepancyMinor = statementClosingMinor - ledgerSepaClearingMinor;
    return {
      statement,
      ledgerSepaClearingMinor,
      statementClosingMinor,
      discrepancyMinor,
      ledgerMatched: statement.isReconciled && discrepancyMinor === 0n,
    };
  }

  public getOutbox(): CloudEvent<any>[] {
    return [...this.outbox];
  }

  private async emitEvent(type: string, subject: string, data: Record<string, unknown>): Promise<void> {
    const ev = createCloudEvent({
      type,
      source: 'https://api.oenexa.com/v1/onramp',
      subject,
      data,
    });
    ev.id = crypto.randomUUID();
    this.outbox.push(ev);
    if (this.persistence) {
      await this.persistence.saveOutboxEvent(ev);
    }
  }
}
