import { describe, it, expect } from 'vitest';
import { DoubleEntryLedger, LedgerAccounts } from '../ledger/DoubleEntryLedger.js';
import {
  StripeCardAdapter,
  StripeWebhookVerificationError,
  buildStripeSignatureHeader,
  type CardProcessorAdapter,
  type StripePaymentIntentRequest,
  type StripePaymentIntentResponse,
} from '../adapters/StripeCardAdapter.js';
import {
  ComplianceBlockedError,
  ComplianceGate,
  ComplianceUnavailableError,
  type KycProfileProvider,
  type UserComplianceProfile,
} from '../compliance/ComplianceGate.js';
import {
  SepaInstantService,
  SepaWebhookVerificationError,
  buildSepaSignatureHeader,
  verifySepaWebhookSignature,
} from '../rails/SepaInstantService.js';
import {
  TreasuryDeliveryWorker,
  type OnxNodeRpcAdapter,
  type TreasurySigner,
} from '../treasury/TreasuryDeliveryWorker.js';
import { OnRampService, type OnRampOrder } from '../service/OnRampService.js';
import type { OnRampPersistencePort } from '../db/PostgresOnRampRepository.js';
import { IdempotencyConflictError } from '../validation/paymentValidator.js';

const WEBHOOK_SECRET = 'whsec_test_oenexa_onramp_secret_32bytes';
const BUYER_ADDR = `0x${'ab'.repeat(32)}`;
const SANCTIONED_ADDR = `0x${'ff'.repeat(32)}`;
const TREASURY_ADDR = `0x${'11'.repeat(32)}`;

function createTestHarness(opts?: {
  profiles?: Record<string, UserComplianceProfile>;
  treasuryBalanceNano?: bigint;
  kycThrows?: boolean;
}) {
  const ledger = new DoubleEntryLedger();
  const profiles: Record<string, UserComplianceProfile> = opts?.profiles ?? {
    usr_verified_1: {
      userId: 'usr_verified_1',
      kycStatus: 'VERIFIED',
      tier: 'TIER_1',
      sanctioned: false,
      dailySpentMinor: 0n,
      monthlySpentMinor: 0n,
    },
    usr_unverified: {
      userId: 'usr_unverified',
      kycStatus: 'PENDING',
      tier: 'NONE',
      sanctioned: false,
      dailySpentMinor: 0n,
      monthlySpentMinor: 0n,
    },
  };

  const kycProvider: KycProfileProvider = {
    async getProfile(userId) {
      if (opts?.kycThrows) throw new Error('KYC upstream timeout');
      return profiles[userId] ?? null;
    },
    async isAddressSanctioned(address) {
      if (opts?.kycThrows) throw new Error('Sanctions upstream timeout');
      return address.toLowerCase() === SANCTIONED_ADDR.toLowerCase();
    },
  };

  const complianceGate = new ComplianceGate(kycProvider);
  const realVerifier = new StripeCardAdapter({ secretKey: 'sk_test_stub', webhookSecret: WEBHOOK_SECRET });
  let piSeq = 0;
  const cardAdapter: CardProcessorAdapter = {
    async createPaymentIntent(req: StripePaymentIntentRequest): Promise<StripePaymentIntentResponse> {
      piSeq += 1;
      return {
        providerRef: `pi_test_${piSeq}_${req.orderId.slice(0, 6)}`,
        clientSecret: `pi_test_${piSeq}_secret_abc`,
        status: 'requires_payment_method',
      };
    },
    verifyWebhookEvent(rawBody, sig) {
      return realVerifier.verifyWebhookEvent(rawBody, sig);
    },
  };

  const sepaService = new SepaInstantService({
    creditorName: 'OENEXA CLEARING INSTITUTION',
    creditorIban: 'DE89370400440532013000',
    creditorBic: 'COBADEFFXXX',
  });

  let nonceCounter = 7;
  let txCounter = 0;
  const signer: TreasurySigner = {
    getTreasuryAddress: () => TREASURY_ADDR,
    async signTransfer({ to, amountNanoOnxc, nonce }) {
      return `0xsigned_${nonce}_${to.slice(2, 10)}_${amountNanoOnxc.toString(16)}`;
    },
  };

  const rpc: OnxNodeRpcAdapter = {
    async getTransactionCount() {
      return nonceCounter++;
    },
    async getBalanceNano() {
      return opts?.treasuryBalanceNano ?? 1_000_000_000_000_000n; // 1,000,000 ONXC
    },
    async sendRawTransaction() {
      txCounter += 1;
      return `0x${String(txCounter).padStart(64, 'a')}`;
    },
    async getTransactionReceipt() {
      return { status: '0x1', blockNumber: 718500 };
    },
  };

  const treasuryWorker = new TreasuryDeliveryWorker({ signer, rpc });
  const service = new OnRampService({
    ledger,
    complianceGate,
    cardAdapter,
    sepaService,
    treasuryWorker,
    onxcPriceMinorPerUnit: 100n, // €1.00 per 1 ONXC
    cardFeeBps: 250n, // 2.50%
    sepaFeeBps: 50n, // 0.50%
  });

  return { service, ledger, sepaService, treasuryWorker };
}

describe('OENEXA ONXC Fiat On-Ramp (Card + SEPA + Ledger + KYC + Treasury)', () => {
  it('completes Card (Stripe) on-ramp end-to-end with HMAC webhook, exact BigInt ledger, and ONXC delivery', async () => {
    const { service, ledger } = createTestHarness();

    const order = await service.createOrder({
      userId: 'usr_verified_1',
      rail: 'CARD',
      fiatAmount: '100.00',
      fiatCurrency: 'EUR',
      destinationAddress: BUYER_ADDR,
      idempotencyKey: 'onramp_card_e2e_001',
    });

    expect(order.status).toBe('AWAITING_PAYMENT');
    expect(order.fiatAmountMinor).toBe(10_000n);
    expect(order.fiatFeeMinor).toBe(250n); // 2.50% of €100.00
    expect(order.fiatNetMinor).toBe(9_750n); // €97.50 net -> 97.5 ONXC
    expect(order.onxcAmountNano).toBe(97_500_000_000n);
    expect(order.providerRef).toBeTruthy();

    // Sign a real Stripe payment_intent.succeeded webhook
    const webhookPayload = JSON.stringify({
      id: 'evt_stripe_001',
      type: 'payment_intent.succeeded',
      data: {
        object: {
          id: order.providerRef,
          amount: 10000,
          amount_received: 10000,
          currency: 'eur',
          status: 'succeeded',
        },
      },
    });
    const sigHeader = buildStripeSignatureHeader(webhookPayload, WEBHOOK_SECRET);
    const res = await service.handleStripeWebhook(webhookPayload, sigHeader);

    expect(res.deduplicated).toBe(false);
    expect(res.order?.status).toBe('DELIVERED');
    expect(res.order?.delivery?.amountNanoOnxc).toBe(97_500_000_000n);
    expect(res.order?.delivery?.explorerUrl).toMatch(/^https:\/\/oenexa\.com\/tx\/0x/);

    // Verify exact double-entry ledger balances
    expect(ledger.getAccountBalance(LedgerAccounts.FIAT_STRIPE_RECEIVABLE, 'EUR')).toBe(10_000n);
    expect(ledger.getAccountBalance(LedgerAccounts.BUYER_FIAT_LIABILITY, 'EUR')).toBe(-9_750n);
    expect(ledger.getAccountBalance(LedgerAccounts.ONRAMP_FEE_REVENUE, 'EUR')).toBe(-250n);
    expect(ledger.getAccountBalance(LedgerAccounts.ONXC_HOT_TREASURY, 'ONXC')).toBe(-97_500_000_000n);
    expect(ledger.getAccountBalance(LedgerAccounts.BUYER_ONXC_LIABILITY, 'ONXC')).toBe(97_500_000_000n);

    // Duplicate webhook event is safely deduplicated
    const dup = await service.handleStripeWebhook(webhookPayload, sigHeader);
    expect(dup.deduplicated).toBe(true);
    expect(ledger.getJournalCount()).toBe(2);
  });

  it('rejects invalid, missing, or expired Stripe webhook signatures fail-closed', async () => {
    const { service } = createTestHarness();
    const body = JSON.stringify({ id: 'evt_bad', type: 'payment_intent.succeeded', data: { object: { id: 'pi_x' } } });

    await expect(service.handleStripeWebhook(body, undefined)).rejects.toThrow(StripeWebhookVerificationError);
    await expect(service.handleStripeWebhook(body, 't=123,v1=' + '0'.repeat(64))).rejects.toThrow(
      StripeWebhookVerificationError
    );

    const expiredTs = Math.floor(Date.now() / 1000) - 900;
    const expiredSig = buildStripeSignatureHeader(body, WEBHOOK_SECRET, expiredTs);
    await expect(service.handleStripeWebhook(body, expiredSig)).rejects.toThrow(StripeWebhookVerificationError);
  });

  it('completes SEPA Instant on-ramp and quarantines underpayments into MANUAL_REVIEW with pain.001 return XML', async () => {
    const { service, ledger, sepaService } = createTestHarness();

    const order = await service.createOrder({
      userId: 'usr_verified_1',
      rail: 'SEPA_INSTANT',
      fiatAmount: '200.00',
      fiatCurrency: 'EUR',
      destinationAddress: BUYER_ADDR,
      idempotencyKey: 'onramp_sepa_e2e_001',
    });

    expect(order.sepaInstructions).toBeDefined();
    expect(sepaService.verifyReferenceChecksum(order.sepaInstructions!.reference)).toBe(true);

    // Exact match settles and delivers 199.0 ONXC (0.50% SEPA fee = €1.00)
    const settled = await service.handleSepaInbound({
      providerEventId: 'sepa_evt_001',
      reference: order.sepaInstructions!.reference,
      amountMinor: 20_000n,
      currency: 'EUR',
      debtorName: 'Max Mustermann',
      debtorIban: 'DE89370400440532013000',
      debtorBic: 'COBADEFFXXX',
    });

    expect(settled.order?.status).toBe('DELIVERED');
    expect(settled.order?.delivery?.amountNanoOnxc).toBe(199_000_000_000n);
    expect(ledger.getAccountBalance(LedgerAccounts.FIAT_SEPA_CLEARING, 'EUR')).toBe(20_000n);

    // Second order: underpayment fails closed to MANUAL_REVIEW and generates pain.001 return XML
    const order2 = await service.createOrder({
      userId: 'usr_verified_1',
      rail: 'SEPA_INSTANT',
      fiatAmount: '150.00',
      fiatCurrency: 'EUR',
      destinationAddress: BUYER_ADDR,
      idempotencyKey: 'onramp_sepa_mismatch_002',
    });

    const mismatch = await service.handleSepaInbound({
      providerEventId: 'sepa_evt_002',
      reference: order2.sepaInstructions!.reference,
      amountMinor: 14_000n, // €140.00 instead of €150.00
      currency: 'EUR',
      debtorName: 'Max Mustermann',
      debtorIban: 'DE89370400440532013000',
      debtorBic: 'COBADEFFXXX',
    });

    expect(mismatch.order?.status).toBe('MANUAL_REVIEW');
    expect(mismatch.order?.delivery).toBeUndefined();
    expect(mismatch.order?.returnPain001Xml).toContain('urn:iso:std:iso:20022:tech:xsd:pain.001.001.09');
  });

  it('enforces fail-closed KYC, sanctions, velocity limits, treasury kill-switch, and ledger invariants', async () => {
    const { service, ledger, treasuryWorker } = createTestHarness();

    // Unverified KYC blocked (403)
    await expect(
      service.createOrder({
        userId: 'usr_unverified',
        rail: 'CARD',
        fiatAmount: '50.00',
        fiatCurrency: 'EUR',
        destinationAddress: BUYER_ADDR,
        idempotencyKey: 'onramp_kyc_block_1',
      })
    ).rejects.toThrow(ComplianceBlockedError);

    // Sanctioned destination address blocked (403)
    await expect(
      service.createOrder({
        userId: 'usr_verified_1',
        rail: 'CARD',
        fiatAmount: '50.00',
        fiatCurrency: 'EUR',
        destinationAddress: SANCTIONED_ADDR,
        idempotencyKey: 'onramp_sanction_block_1',
      })
    ).rejects.toThrow(ComplianceBlockedError);

    // Exceeds TIER_1 daily limit (€1,000) blocked (403)
    await expect(
      service.createOrder({
        userId: 'usr_verified_1',
        rail: 'SEPA_INSTANT',
        fiatAmount: '1500.00',
        fiatCurrency: 'EUR',
        destinationAddress: BUYER_ADDR,
        idempotencyKey: 'onramp_limit_block_1',
      })
    ).rejects.toThrow(ComplianceBlockedError);

    // Upstream compliance outage fails closed (503)
    const { service: outageService } = createTestHarness({ kycThrows: true });
    await expect(
      outageService.createOrder({
        userId: 'usr_verified_1',
        rail: 'CARD',
        fiatAmount: '50.00',
        fiatCurrency: 'EUR',
        destinationAddress: BUYER_ADDR,
        idempotencyKey: 'onramp_outage_block_1',
      })
    ).rejects.toThrow(ComplianceUnavailableError);

    // Treasury kill-switch halts automatic payouts
    treasuryWorker.setAutoDeliveryEnabled(false);
    await expect(
      treasuryWorker.deliverOnxc({
        orderId: 'ord_kill_switch',
        destinationAddress: BUYER_ADDR,
        amountNanoOnxc: 1_000_000_000n,
      })
    ).rejects.toThrow(/TREASURY_AUTODELIVERY_DISABLED/);

    // Double-entry ledger rejects unbalanced journals
    expect(() =>
      ledger.postJournal({
        orderId: 'ord_unbalanced',
        journalType: 'TEST',
        idempotencyKey: 'jrnl_unbalanced_1',
        postings: [
          { accountCode: LedgerAccounts.FIAT_SEPA_CLEARING, asset: 'EUR', direction: 'DEBIT', amountAtomic: 500n },
          { accountCode: LedgerAccounts.BUYER_FIAT_LIABILITY, asset: 'EUR', direction: 'CREDIT', amountAtomic: 400n },
        ],
      })
    ).toThrow(/DOUBLE_ENTRY_VIOLATION/);
  });

  it('enforces crash-safe idempotency, webhook dedup, delivery & outbox persistence across service restarts', async () => {
    // Shared durable store surviving service restart
    const dbOrders = new Map<string, OnRampOrder>();
    const dbWebhooks = new Set<string>();
    const dbJournals: string[] = [];
    const dbDeliveries: string[] = [];
    const dbOutbox: string[] = [];

    const durableStore: OnRampPersistencePort = {
      isConnected: async () => true,
      saveOrder: async (o) => {
        dbOrders.set(o.id, { ...o });
      },
      findOrderById: async (id) => dbOrders.get(id) ?? null,
      findOrderByIdempotencyKey: async (k) =>
        Array.from(dbOrders.values()).find((o) => o.idempotencyKey === k) ?? null,
      findOrderByProviderRef: async (ref) =>
        Array.from(dbOrders.values()).find((o) => o.providerRef === ref) ?? null,
      findOrderBySepaRef: async (ref) =>
        Array.from(dbOrders.values()).find((o) => o.sepaInstructions?.reference === ref) ?? null,
      updateOrderStatus: async (o) => {
        dbOrders.set(o.id, { ...o });
      },
      recordWebhookIfNew: async (w) => {
        const key = `${w.provider}:${w.providerEventId}`;
        if (dbWebhooks.has(key)) return false;
        dbWebhooks.add(key);
        return true;
      },
      saveLedgerJournal: async (j) => {
        dbJournals.push(j.idempotencyKey);
      },
      saveTreasuryDelivery: async (d) => {
        dbDeliveries.push(d.orderId);
      },
      saveOutboxEvent: async (e) => {
        dbOutbox.push(e.type);
      },
      getLedgerBalanceByAccount: async () => 0n,
      getUserSpentMinor: async () => ({ dailyMinor: 0n, monthlyMinor: 0n }),
      close: async () => undefined,
    };

    const makeInstance = () => {
      const base = createTestHarness();
      const service = new OnRampService({
        ledger: base.ledger,
        complianceGate: (base.service as any).complianceGate,
        cardAdapter: (base.service as any).cardAdapter,
        sepaService: base.sepaService,
        treasuryWorker: base.treasuryWorker,
        persistence: durableStore,
      });
      return service;
    };

    // Instance 1 creates order before restart
    const instance1 = makeInstance();
    const created = await instance1.createOrder({
      userId: 'usr_verified_1',
      rail: 'CARD',
      fiatAmount: '50.00',
      fiatCurrency: 'EUR',
      destinationAddress: BUYER_ADDR,
      idempotencyKey: 'crash_safe_key_001',
    });

    // Instance 2 simulates a cold restart (empty in-memory maps)
    const instance2 = makeInstance();
    const replayed = await instance2.createOrder({
      userId: 'usr_verified_1',
      rail: 'CARD',
      fiatAmount: '50.00',
      fiatCurrency: 'EUR',
      destinationAddress: BUYER_ADDR,
      idempotencyKey: 'crash_safe_key_001',
    });
    expect(replayed.id).toBe(created.id);

    // Same key with different amount across restart must fail-closed with 409
    await expect(
      instance2.createOrder({
        userId: 'usr_verified_1',
        rail: 'CARD',
        fiatAmount: '99.00',
        fiatCurrency: 'EUR',
        destinationAddress: BUYER_ADDR,
        idempotencyKey: 'crash_safe_key_001',
      })
    ).rejects.toThrow(IdempotencyConflictError);

    // Instance 3 (another cold restart) receives Stripe webhook for Instance 1's order
    const instance3 = makeInstance();
    const body = JSON.stringify({
      id: 'evt_restart_001',
      type: 'payment_intent.succeeded',
      data: { object: { id: created.providerRef, amount_received: 5000, currency: 'eur' } },
    });
    const sig = buildStripeSignatureHeader(body, WEBHOOK_SECRET);
    const settled = await instance3.handleStripeWebhook(body, sig);
    expect(settled.deduplicated).toBe(false);
    expect(settled.order?.status).toBe('DELIVERED');

    // Instance 4 (another cold restart) receives duplicate webhook -> deduplicated via DB
    const instance4 = makeInstance();
    const dup = await instance4.handleStripeWebhook(body, sig);
    expect(dup.deduplicated).toBe(true);

    expect(dbJournals).toHaveLength(2);
    expect(dbDeliveries).toEqual([created.id]);
    expect(dbOutbox.length).toBeGreaterThanOrEqual(4);
  });

  it('verifies SEPA HMAC signatures, failed Stripe PI transitions, camt.053 reconciliation, and concurrent nonce serialization', async () => {
    const sepaSecret = 'sepa_whsec_test_32bytes_secret';
    const rawSepa = JSON.stringify({ providerEventId: 'sepa_1', reference: 'ONX-12345678-ABCD' });
    const goodSig = buildSepaSignatureHeader(rawSepa, sepaSecret);
    expect(() => verifySepaWebhookSignature(rawSepa, goodSig, sepaSecret)).not.toThrow();
    expect(() => verifySepaWebhookSignature(rawSepa, '0'.repeat(64), sepaSecret)).toThrow(
      SepaWebhookVerificationError
    );
    expect(() => verifySepaWebhookSignature(rawSepa, goodSig, '')).toThrow(SepaWebhookVerificationError);

    const { service, treasuryWorker } = createTestHarness();
    const order = await service.createOrder({
      userId: 'usr_verified_1',
      rail: 'CARD',
      fiatAmount: '25.00',
      fiatCurrency: 'EUR',
      destinationAddress: BUYER_ADDR,
      idempotencyKey: 'failed_pi_test_001',
    });

    const failBody = JSON.stringify({
      id: 'evt_fail_001',
      type: 'payment_intent.payment_failed',
      data: { object: { id: order.providerRef } },
    });
    const failRes = await service.handleStripeWebhook(
      failBody,
      buildStripeSignatureHeader(failBody, WEBHOOK_SECRET)
    );
    expect(failRes.order?.status).toBe('FAILED');

    // Concurrent treasury deliveries serialize nonces cleanly without collision
    const [d1, d2] = await Promise.all([
      treasuryWorker.deliverOnxc({
        orderId: 'ord_conc_1',
        destinationAddress: BUYER_ADDR,
        amountNanoOnxc: 1_000_000_000n,
      }),
      treasuryWorker.deliverOnxc({
        orderId: 'ord_conc_2',
        destinationAddress: BUYER_ADDR,
        amountNanoOnxc: 2_000_000_000n,
      }),
    ]);
    expect(d1.txHash).not.toBe(d2.txHash);

    // camt.053 reconciliation matches 0 EUR closing balance on fresh ledger
    const camtXml = `<Document><BkToCstmrStmt><Stmt><Id>STMT-1</Id><Acct><Id><IBAN>DE89370400440532013000</IBAN></Id></Acct><Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">0.00</Amt><CdtDbtInd>CRDT</CdtDbtInd></Bal><Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">0.00</Amt><CdtDbtInd>CRDT</CdtDbtInd></Bal></Stmt></BkToCstmrStmt></Document>`;
    const recon = await service.reconcileCamt053Statement(camtXml);
    expect(recon.ledgerMatched).toBe(true);
    expect(recon.discrepancyMinor).toBe(0n);
  });
});
