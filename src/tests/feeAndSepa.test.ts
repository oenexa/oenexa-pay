import { describe, expect, it } from 'vitest';
import {
  AdminAuthError,
  FeeScheduleManager,
  verifyAdminToken,
} from '../config/FeeScheduleManager.js';
import { DoubleEntryLedger, LedgerAccounts } from '../ledger/DoubleEntryLedger.js';
import { ComplianceGate } from '../compliance/ComplianceGate.js';
import { StripeCardAdapter } from '../adapters/StripeCardAdapter.js';
import { SepaInstantService } from '../rails/SepaInstantService.js';
import {
  TreasuryDeliveryWorker,
  type OnxNodeRpcAdapter,
  type TreasurySigner,
} from '../treasury/TreasuryDeliveryWorker.js';
import { OnRampService } from '../service/OnRampService.js';

function createTestOnRamp(feeManager?: FeeScheduleManager) {
  const ledger = new DoubleEntryLedger();
  const complianceGate = new ComplianceGate({
    async getProfile(userId: string) {
      return {
        userId,
        kycStatus: 'VERIFIED',
        tier: 'TIER_2',
        sanctioned: false,
        dailySpentMinor: 0n,
        monthlySpentMinor: 0n,
      };
    },
    async isAddressSanctioned() {
      return false;
    },
  });
  const cardAdapter = new StripeCardAdapter({ secretKey: '', webhookSecret: '' });
  const sepaService = new SepaInstantService({
    creditorName: 'OENEXA CLEARING',
    creditorIban: 'DE89370400440532013000',
    creditorBic: 'COBADEFFXXX',
  });
  const mockSigner: TreasurySigner = {
    getTreasuryAddress: () => '0x' + '11'.repeat(20),
    signTransfer: async () => '0x' + 'aa'.repeat(64),
  };
  const mockRpc: OnxNodeRpcAdapter = {
    getTransactionCount: async () => 1,
    getBalanceNano: async () => 10_000_000_000_000n,
    sendRawTransaction: async () => '0x' + 'bb'.repeat(32),
    getTransactionReceipt: async () => ({ status: '0x1', blockNumber: 120 }),
  };
  const treasuryWorker = new TreasuryDeliveryWorker({ signer: mockSigner, rpc: mockRpc });

  return {
    ledger,
    onRamp: new OnRampService({
      ledger,
      complianceGate,
      cardAdapter,
      sepaService,
      treasuryWorker,
      feeSchedule: feeManager,
    }),
  };
}

describe('Ultra-Low Fee Schedule, Admin Overrides & SEPA Instant Flow', () => {
  it('defaults SEPA Instant to ultra-low 15 bps (0.15%) and Card to 250 bps (2.50%)', () => {
    const { onRamp } = createTestOnRamp();
    const sepaQuote = onRamp.computeQuote({
      rail: 'SEPA_INSTANT',
      fiatAmount: '100.00',
      fiatCurrency: 'EUR',
    });
    expect(sepaQuote.feeBps).toBe(15n);
    expect(sepaQuote.fiatFeeMinor).toBe(15n); // €0.15 on €100.00
    expect(sepaQuote.fiatNetMinor).toBe(9_985n);
    expect(sepaQuote.onxcDisplayAmount).toBe('99.8500');

    const cardQuote = onRamp.computeQuote({
      rail: 'CARD',
      fiatAmount: '100.00',
      fiatCurrency: 'EUR',
    });
    expect(cardQuote.feeBps).toBe(250n);
    expect(cardQuote.fiatFeeMinor).toBe(250n); // €2.50 on €100.00
  });

  it('supports admin manual fee override for occasions, promo threshold, audit log, and reset', () => {
    const { onRamp } = createTestOnRamp();

    // Admin sets 0% promo for SEPA orders >= €250 and 10 bps (0.10%) below that
    const updated = onRamp.setAdminFeeOverride({
      sepaFeeBps: 10,
      promoZeroFeeThresholdMinor: 25_000,
      reason: 'Launch weekend 0% SEPA promo',
      updatedBy: 'ops-lead',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    expect(updated.overrideActive).toBe(true);
    expect(updated.sepaFeeBps).toBe(10n);

    const smallQuote = onRamp.computeQuote({
      rail: 'SEPA_INSTANT',
      fiatAmount: '100.00',
      fiatCurrency: 'EUR',
    });
    expect(smallQuote.fiatFeeMinor).toBe(10n); // €0.10 (0.10%)
    expect(smallQuote.promoApplied).toBe(false);
    expect(smallQuote.overrideActive).toBe(true);

    const promoQuote = onRamp.computeQuote({
      rail: 'SEPA_INSTANT',
      fiatAmount: '300.00',
      fiatCurrency: 'EUR',
    });
    expect(promoQuote.fiatFeeMinor).toBe(0n); // 0% promo applied!
    expect(promoQuote.promoApplied).toBe(true);
    expect(promoQuote.onxcDisplayAmount).toBe('300.0000');

    // Audit log records the override
    expect(onRamp.getFeeAuditLog()[0]).toMatchObject({
      action: 'OVERRIDE_SET',
      reason: 'Launch weekend 0% SEPA promo',
      updatedBy: 'ops-lead',
    });

    // Reset reverts to base 15 bps
    const reset = onRamp.clearAdminFeeOverride('ops-lead', 'Promo ended');
    expect(reset.overrideActive).toBe(false);
    expect(reset.sepaFeeBps).toBe(15n);
  });

  it('enforces fail-closed timing-safe admin token verification', () => {
    expect(() => verifyAdminToken('anything', '')).toThrow(AdminAuthError);
    expect(() => verifyAdminToken('short', 'short')).toThrow(AdminAuthError);
    expect(() => verifyAdminToken(undefined, 'super-secret-admin-token-123456')).toThrow(AdminAuthError);
    expect(() => verifyAdminToken('wrong-token-value-1234567890123', 'super-secret-admin-token-123456')).toThrow(
      AdminAuthError
    );
    expect(() =>
      verifyAdminToken('super-secret-admin-token-123456', 'super-secret-admin-token-123456')
    ).not.toThrow();
  });

  it('executes end-to-end SEPA Instant transaction with EPC069-12 QR, ultra-low fee, double-entry ledger, and delivery', async () => {
    const { onRamp, ledger } = createTestOnRamp();
    const order = await onRamp.createOrder({
      userId: 'alice_eu',
      rail: 'SEPA_INSTANT',
      fiatAmount: '200.00',
      fiatCurrency: 'EUR',
      destinationAddress: '0x' + '22'.repeat(20),
      idempotencyKey: 'sepa-ultra-low-0001',
    });

    expect(order.status).toBe('AWAITING_PAYMENT');
    expect(order.fiatFeeMinor).toBe(30n); // 0.15% of €200.00 = €0.30
    expect(order.sepaInstructions?.expectedAmountFormatted).toBe('200.00');
    expect(order.sepaInstructions?.epcQrPayload).toContain('BCD\n002\n1\nSCT\nCOBADEFFXXX');
    expect(order.sepaInstructions?.epcQrPayload).toContain('EUR200.00');
    expect(order.sepaInstructions?.epcQrPayload).toContain(order.sepaInstructions?.reference);

    const details = await onRamp.getSepaOrderDetails(order.id);
    expect(details?.orderId).toBe(order.id);
    expect(details?.sepaInstructions.epcQrPayload).toBe(order.sepaInstructions?.epcQrPayload);

    // Settle inbound SEPA transfer
    const settled = await onRamp.handleSepaInbound({
      providerEventId: 'sepa-evt-ultra-001',
      reference: order.sepaInstructions!.reference,
      amountMinor: 20_000n,
      currency: 'EUR',
      debtorName: 'Alice EU',
      debtorIban: 'DE89370400440532013000',
      debtorBic: 'COBADEFFXXX',
    });

    expect(settled.order?.status).toBe('DELIVERED');
    expect(settled.order?.delivery?.txHash).toBe('0x' + 'bb'.repeat(32));
    expect(ledger.getAccountBalance(LedgerAccounts.FIAT_SEPA_CLEARING, 'EUR')).toBe(20_000n);
    expect(ledger.getAccountBalance(LedgerAccounts.ONRAMP_FEE_REVENUE, 'EUR')).toBe(-30n);
  });
});
