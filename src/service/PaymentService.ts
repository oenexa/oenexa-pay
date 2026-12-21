import crypto from 'node:crypto';
import {
  createCloudEvent,
  EventTypes,
  type CloudEvent,
  type PaymentSettledPayload,
  type PaymentRefundedPayload,
} from '../domain/events.js';
import type {
  OnChainPaymentInstructions,
  PaymentIntent,
  RefundRecord,
  SettlementRecord,
} from '../domain/types.js';
import {
  IdempotencyConflictError,
  validateCreateIntentInput,
  validateRefundPaymentInput,
  validateSettlePaymentInput,
  type CreateIntentInput,
  type RefundPaymentInput,
} from '../validation/paymentValidator.js';
import { DoubleEntryLedger, LedgerAccounts, type AtomicLedgerPosting } from '../ledger/DoubleEntryLedger.js';
import { calculateBpsFee, formatScaledDecimal, parseScaledDecimal } from '../ledger/exactDecimal.js';
import type { OnxNodeRpcAdapter, OnxPaymentVerificationResult } from '../treasury/TreasuryDeliveryWorker.js';
import {
  buildOnChainPaymentInstructions,
  OnChainVerificationError,
  verifyOnChainIntentPayment,
} from './onChainPaymentVerifier.js';

export { OnChainVerificationError };

const AMOUNT_DECIMALS = 4;
const ONXC_FEE_BPS = 10n; // 0.10%
const FIAT_CARD_FEE_BPS = 150n; // 1.50%

function assetAccountForRail(rail: PaymentIntent['rail']) {
  if (rail === 'ONXC_NATIVE') return LedgerAccounts.ONXC_HOT_TREASURY;
  if (rail === 'CARD') return LedgerAccounts.FIAT_STRIPE_RECEIVABLE;
  return LedgerAccounts.FIAT_SEPA_CLEARING;
}

export class PaymentService {
  private intents = new Map<string, PaymentIntent>();
  private idempotencyIndex = new Map<string, string>();
  private settlements = new Map<string, SettlementRecord>();
  private settlementsByIntent = new Map<string, SettlementRecord>();
  private refunds = new Map<string, RefundRecord>();
  private refundsByIntent = new Map<string, RefundRecord[]>();
  private outbox: CloudEvent<any>[] = [];
  private readonly ledger: DoubleEntryLedger;

  constructor(ledger?: DoubleEntryLedger) {
    this.ledger = ledger ?? new DoubleEntryLedger();
  }

  public createIntent(params: CreateIntentInput): { intent: PaymentIntent; event: CloudEvent<any> } {
    const validated = validateCreateIntentInput(params);

    const existingId = this.idempotencyIndex.get(validated.idempotencyKey);
    if (existingId) {
      const existing = this.intents.get(existingId);
      if (existing) {
        const mismatchFields: string[] = [];
        if (existing.merchantId !== validated.merchantId) mismatchFields.push('merchantId');
        if (existing.amount !== validated.amount) mismatchFields.push('amount');
        if (existing.currency !== validated.currency) mismatchFields.push('currency');
        if (existing.rail !== validated.rail) mismatchFields.push('rail');
        if ((existing.payoutAddress ?? '') !== (validated.payoutAddress ?? '')) mismatchFields.push('payoutAddress');
        if ((existing.sepaIban ?? '') !== (validated.sepaIban ?? '')) mismatchFields.push('sepaIban');

        if (mismatchFields.length > 0) {
          throw new IdempotencyConflictError(validated.idempotencyKey, mismatchFields);
        }

        return {
          intent: existing,
          event: this.outbox.find((e) => e.data.intentId === existing.id)!,
        };
      }
    }

    const intentId = `pi_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const intent: PaymentIntent = {
      id: intentId,
      merchantId: validated.merchantId,
      amount: validated.amount,
      currency: validated.currency,
      rail: validated.rail,
      status: 'PENDING',
      idempotencyKey: validated.idempotencyKey,
      ...(validated.payoutAddress ? { payoutAddress: validated.payoutAddress } : {}),
      ...(validated.sepaIban ? { sepaIban: validated.sepaIban } : {}),
      metadata: validated.metadata,
      createdAt: new Date().toISOString(),
    };

    this.intents.set(intent.id, intent);
    this.idempotencyIndex.set(validated.idempotencyKey, intent.id);

    const event = createCloudEvent({
      type: EventTypes.PAYMENT_INTENT_CREATED,
      source: 'https://api.oenexa.com/v1/pay',
      data: {
        intentId: intent.id,
        merchantId: intent.merchantId,
        amount: intent.amount,
        currency: intent.currency,
        rail: intent.rail,
      },
      subject: intent.id,
    });

    this.outbox.push(event);
    return { intent, event };
  }

  public getOnChainPaymentInstructions(intentId: string): OnChainPaymentInstructions {
    const { intentId: validatedId } = validateSettlePaymentInput({ intentId });
    const intent = this.intents.get(validatedId);
    if (!intent) {
      throw new Error(`Payment intent '${validatedId}' not found.`);
    }
    return buildOnChainPaymentInstructions(intent);
  }

  public async verifyAndSettleOnChain(
    params: { intentId: string; txHash: string; minConfirmations?: number; requireMemo?: boolean },
    rpc: OnxNodeRpcAdapter
  ): Promise<{ settlement: SettlementRecord; event: CloudEvent<any>; verification: OnxPaymentVerificationResult }> {
    const { intentId } = validateSettlePaymentInput({ intentId: params.intentId });
    const intent = this.intents.get(intentId);
    if (!intent) {
      throw new Error(`Payment intent '${intentId}' not found.`);
    }
    const verification = await verifyOnChainIntentPayment(intent, params, rpc);
    const settled = this.finalizeSettlement(intent, {
      txReference: verification.txHash,
      blockHeight: verification.blockHeight,
      confirmations: verification.confirmations,
      verifiedOnChain: true,
    });
    return { ...settled, verification };
  }

  public settlePayment(intentId: string): { settlement: SettlementRecord; event: CloudEvent<any> } {
    const { intentId: validatedIntentId } = validateSettlePaymentInput({ intentId });
    const intent = this.intents.get(validatedIntentId);
    if (!intent) {
      throw new Error(`Payment intent '${validatedIntentId}' not found.`);
    }
    if (intent.status === 'SETTLED') {
      throw new Error(`Payment intent '${validatedIntentId}' is already settled.`);
    }
    if (intent.status === 'REFUNDED') {
      throw new Error(`Payment intent '${validatedIntentId}' cannot be settled because it has been refunded.`);
    }

    const txRef =
      intent.rail === 'ONXC_NATIVE'
        ? `0x${crypto.randomBytes(32).toString('hex')}`
        : `SEPA-INST-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

    return this.finalizeSettlement(intent, { txReference: txRef, verifiedOnChain: false });
  }

  private finalizeSettlement(
    intent: PaymentIntent,
    meta: { txReference: string; blockHeight?: number; confirmations?: number; verifiedOnChain: boolean }
  ): { settlement: SettlementRecord; event: CloudEvent<any> } {
    intent.status = 'SETTLED';
    intent.settledAt = new Date().toISOString();

    const grossScaled = parseScaledDecimal(intent.amount, AMOUNT_DECIMALS);
    const feeBps = intent.rail === 'ONXC_NATIVE' ? ONXC_FEE_BPS : FIAT_CARD_FEE_BPS;
    const feeScaled = calculateBpsFee(grossScaled, feeBps);
    const netScaled = grossScaled - feeScaled;

    const postings: AtomicLedgerPosting[] = [
      { accountCode: assetAccountForRail(intent.rail), asset: intent.currency, direction: 'DEBIT', amountAtomic: grossScaled },
      {
        accountCode: LedgerAccounts.BUYER_FIAT_LIABILITY,
        ownerId: intent.merchantId,
        asset: intent.currency,
        direction: 'CREDIT',
        amountAtomic: netScaled,
      },
    ];
    if (feeScaled > 0n) {
      postings.push({
        accountCode: LedgerAccounts.ONRAMP_FEE_REVENUE,
        asset: intent.currency,
        direction: 'CREDIT',
        amountAtomic: feeScaled,
      });
    }

    const journal = this.ledger.postJournal({
      orderId: intent.id,
      journalType: 'MERCHANT_PAYMENT_SETTLEMENT',
      idempotencyKey: `jrnl:pay:settle:${intent.id}`,
      postings,
    });

    const settlement: SettlementRecord = {
      id: `stl_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      intentId: intent.id,
      merchantId: intent.merchantId,
      rail: intent.rail,
      grossAmount: formatScaledDecimal(grossScaled, AMOUNT_DECIMALS),
      feeAmount: formatScaledDecimal(feeScaled, AMOUNT_DECIMALS),
      netAmount: formatScaledDecimal(netScaled, AMOUNT_DECIMALS),
      currency: intent.currency,
      txReference: meta.txReference,
      ...(meta.blockHeight !== undefined ? { blockHeight: meta.blockHeight } : {}),
      ...(meta.confirmations !== undefined ? { confirmations: meta.confirmations } : {}),
      verifiedOnChain: meta.verifiedOnChain,
      ledgerJournalId: journal.id,
      settledAt: intent.settledAt,
    };

    this.settlements.set(settlement.id, settlement);
    this.settlementsByIntent.set(intent.id, settlement);

    const payload: PaymentSettledPayload = {
      paymentId: intent.id,
      merchantId: intent.merchantId,
      amount: intent.amount,
      currency: intent.currency,
      settledAt: intent.settledAt,
      rail: intent.rail,
    };

    const event = createCloudEvent({
      type: EventTypes.PAYMENT_SETTLED,
      source: 'https://api.oenexa.com/v1/pay',
      data: payload,
      subject: intent.id,
    });

    this.outbox.push(event);
    return { settlement, event };
  }

  public refundPayment(params: RefundPaymentInput): { refund: RefundRecord; event: CloudEvent<any> } {
    const validated = validateRefundPaymentInput(params);
    const intent = this.intents.get(validated.intentId);
    if (!intent) {
      throw new Error(`Payment intent '${validated.intentId}' not found.`);
    }
    if (intent.status === 'REFUNDED') {
      throw new Error(`Requested refund exceeds remaining balance of 0.0000 ${intent.currency} (already fully refunded).`);
    }
    if (intent.status !== 'SETTLED' && intent.status !== 'PARTIALLY_REFUNDED') {
      throw new Error(`Payment intent '${validated.intentId}' must be settled before refunding. Current status: ${intent.status}`);
    }

    const currentRefunded = parseScaledDecimal(intent.refundedAmount || '0.0000', AMOUNT_DECIMALS);
    const totalGross = parseScaledDecimal(intent.amount, AMOUNT_DECIMALS);
    const remaining = totalGross - currentRefunded;
    const refundScaled = validated.amount ? parseScaledDecimal(validated.amount, AMOUNT_DECIMALS) : remaining;

    if (refundScaled <= 0n) {
      throw new Error('Refund amount must be a positive number.');
    }
    if (refundScaled > remaining) {
      throw new Error(
        `Requested refund of ${formatScaledDecimal(refundScaled, AMOUNT_DECIMALS)} exceeds remaining balance of ${formatScaledDecimal(remaining, AMOUNT_DECIMALS)} ${intent.currency}`
      );
    }

    const newRefundedTotal = currentRefunded + refundScaled;
    intent.refundedAmount = formatScaledDecimal(newRefundedTotal, AMOUNT_DECIMALS);
    intent.refundedAt = new Date().toISOString();
    intent.status = newRefundedTotal === totalGross ? 'REFUNDED' : 'PARTIALLY_REFUNDED';

    const txRef =
      intent.rail === 'ONXC_NATIVE'
        ? `0x${crypto.randomBytes(32).toString('hex')}`
        : `REFUND-SEPA-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

    const refund: RefundRecord = {
      id: `ref_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      intentId: intent.id,
      merchantId: intent.merchantId,
      amount: formatScaledDecimal(refundScaled, AMOUNT_DECIMALS),
      currency: intent.currency,
      reason: validated.reason,
      rail: intent.rail,
      txReference: txRef,
      refundedAt: intent.refundedAt,
    };

    this.ledger.postJournal({
      orderId: intent.id,
      journalType: 'MERCHANT_PAYMENT_REFUND',
      idempotencyKey: `jrnl:pay:refund:${refund.id}`,
      postings: [
        {
          accountCode: LedgerAccounts.BUYER_FIAT_LIABILITY,
          ownerId: intent.merchantId,
          asset: intent.currency,
          direction: 'DEBIT',
          amountAtomic: refundScaled,
        },
        { accountCode: assetAccountForRail(intent.rail), asset: intent.currency, direction: 'CREDIT', amountAtomic: refundScaled },
      ],
    });

    this.refunds.set(refund.id, refund);
    const existingList = this.refundsByIntent.get(intent.id) || [];
    existingList.push(refund);
    this.refundsByIntent.set(intent.id, existingList);

    const payload: PaymentRefundedPayload = {
      refundId: refund.id,
      paymentId: intent.id,
      merchantId: intent.merchantId,
      amount: refund.amount,
      currency: refund.currency,
      reason: refund.reason,
      rail: refund.rail,
      refundedAt: refund.refundedAt,
    };

    const event = createCloudEvent({
      type: EventTypes.PAYMENT_REFUNDED,
      source: 'https://api.oenexa.com/v1/pay',
      data: payload,
      subject: intent.id,
    });

    this.outbox.push(event);
    return { refund, event };
  }

  public getIntent(intentId: string): PaymentIntent | undefined {
    return this.intents.get(intentId);
  }

  public listIntents(merchantId?: string): PaymentIntent[] {
    const all = Array.from(this.intents.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return merchantId ? all.filter((i) => i.merchantId === merchantId) : all;
  }

  public listSettlements(merchantId?: string): SettlementRecord[] {
    const all = Array.from(this.settlements.values()).sort((a, b) => b.settledAt.localeCompare(a.settledAt));
    return merchantId ? all.filter((s) => s.merchantId === merchantId) : all;
  }

  public getSettlementByIntent(intentId: string): SettlementRecord | undefined {
    return this.settlementsByIntent.get(intentId);
  }

  public getRefundsByIntent(intentId: string): RefundRecord[] {
    return [...(this.refundsByIntent.get(intentId) || [])];
  }

  public getLedger(): DoubleEntryLedger {
    return this.ledger;
  }

  public getOutbox(): CloudEvent<any>[] {
    return [...this.outbox];
  }
}
