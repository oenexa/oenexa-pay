import http from 'node:http';
import { PaymentService } from './service/PaymentService.js';
import { MerchantSettlementLedgerBridge } from './service/MerchantSettlementLedgerBridge.js';
import { FiatCurrencyRegistry } from './registry/FiatCurrencyRegistry.js';
import { AdminAuthError, verifyAdminToken } from './config/FeeScheduleManager.js';
import {
  IdempotencyConflictError,
  PaymentValidationError,
  validateSettlePaymentInput,
} from './validation/paymentValidator.js';
import {
  StripeCardAdapter,
  StripeWebhookVerificationError,
} from './adapters/StripeCardAdapter.js';
import {
  ComplianceBlockedError,
  ComplianceGate,
  ComplianceUnavailableError,
  type KycProfileProvider,
} from './compliance/ComplianceGate.js';
import { HttpKycProfileProvider } from './compliance/HttpKycProfileProvider.js';
import { DoubleEntryLedger, LedgerAccounts } from './ledger/DoubleEntryLedger.js';
import {
  SepaInstantService,
  SepaWebhookVerificationError,
  verifySepaWebhookSignature,
} from './rails/SepaInstantService.js';
import {
  HttpOnxNodeRpcAdapter,
  TreasuryDeliveryWorker,
  type TreasurySigner,
} from './treasury/TreasuryDeliveryWorker.js';
import { HttpVaultTreasurySigner } from './treasury/HttpVaultTreasurySigner.js';
import { OnRampService, RailDisabledError } from './service/OnRampService.js';
import { PostgresOnRampRepository } from './db/PostgresOnRampRepository.js';

export * from './db/PostgresOnRampRepository.js';
export * from './compliance/HttpKycProfileProvider.js';
export * from './treasury/HttpVaultTreasurySigner.js';
export * from './service/OutboxRelayWorker.js';

export * from './domain/types.js';
export * from './domain/events.js';
export * from './service/PaymentService.js';
export * from './service/MerchantSettlementLedgerBridge.js';
export * from './service/Iso20022MessageService.js';
export * from './registry/FiatCurrencyRegistry.js';
export * from './validation/paymentValidator.js';
export * from './ledger/DoubleEntryLedger.js';
export * from './adapters/StripeCardAdapter.js';
export * from './compliance/ComplianceGate.js';
export * from './rails/SepaInstantService.js';
export * from './treasury/TreasuryDeliveryWorker.js';
export * from './service/OnRampService.js';

export const pay = new PaymentService();
export const settlementBridge = new MerchantSettlementLedgerBridge();
export const onRampLedger = new DoubleEntryLedger();
export const onRampPersistence = process.env.DATABASE_URL
  ? new PostgresOnRampRepository(process.env.DATABASE_URL)
  : undefined;

const defaultKycProvider: KycProfileProvider = {
  async getProfile(userId: string) {
    // Fail-closed unless ONRAMP_SANDBOX_AUTO_KYC=true is explicitly enabled for sandbox testing
    if (process.env.ONRAMP_SANDBOX_AUTO_KYC === 'true') {
      return {
        userId,
        kycStatus: 'VERIFIED',
        tier: 'TIER_1',
        sanctioned: false,
        dailySpentMinor: 0n,
        monthlySpentMinor: 0n,
      };
    }
    return null;
  },
  async isAddressSanctioned() {
    return false;
  },
};

const failClosedSigner: TreasurySigner = {
  getTreasuryAddress() {
    return process.env.ONX_TREASURY_ADDRESS || '0x0000000000000000000000000000000000000000';
  },
  async signTransfer() {
    throw new Error('VAULT_SIGNER_NOT_CONFIGURED: Treasury ML-DSA-65 signer is fail-closed.');
  },
};

const activeKycProvider: KycProfileProvider = process.env.KYC_SERVICE_URL
  ? new HttpKycProfileProvider({
      baseUrl: process.env.KYC_SERVICE_URL,
      apiToken: process.env.KYC_SERVICE_TOKEN,
    })
  : defaultKycProvider;

const activeSigner: TreasurySigner =
  process.env.VAULT_SIGNER_URL && process.env.VAULT_SIGNER_TOKEN && process.env.ONX_TREASURY_ADDRESS
    ? new HttpVaultTreasurySigner({
        signerUrl: process.env.VAULT_SIGNER_URL,
        treasuryAddress: process.env.ONX_TREASURY_ADDRESS,
        authToken: process.env.VAULT_SIGNER_TOKEN,
      })
    : failClosedSigner;

export const onxNodeRpc = new HttpOnxNodeRpcAdapter();

export const onRamp = new OnRampService({
  ledger: onRampLedger,
  complianceGate: new ComplianceGate(activeKycProvider),
  cardAdapter: new StripeCardAdapter(),
  sepaService: new SepaInstantService(),
  treasuryWorker: new TreasuryDeliveryWorker({
    signer: activeSigner,
    rpc: onxNodeRpc,
  }),
  persistence: onRampPersistence,
});

const PORT = Number(process.env.PORT) || 8086;

// Sliding-window write rate limiter (60 write requests / 60s per client IP)
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_WRITES = Number(process.env.PAY_RATE_LIMIT_MAX || 60);
const writeBuckets = new Map<string, number[]>();

const metricsCounters = {
  requestsTotal: 0,
  validationErrorsTotal: 0,
  webhooksTotal: 0,
  rateLimitedTotal: 0,
};

function checkWriteRateLimit(req: http.IncomingMessage): boolean {
  if (process.env.NODE_ENV === 'test') return true;
  const ip =
    (typeof req.headers['x-forwarded-for'] === 'string'
      ? req.headers['x-forwarded-for'].split(',')[0].trim()
      : req.socket.remoteAddress) || 'unknown';
  const now = Date.now();
  const timestamps = (writeBuckets.get(ip) ?? []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (timestamps.length >= RATE_LIMIT_MAX_WRITES) {
    writeBuckets.set(ip, timestamps);
    return false;
  }
  timestamps.push(now);
  writeBuckets.set(ip, timestamps);
  return true;
}

function serializeBigIntJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
}

function readRawBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
      if (body.length > 1e6) {
        req.destroy();
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

async function parseJsonBody(req: http.IncomingMessage): Promise<any> {
  const body = await readRawBody(req);
  if (!body.trim()) return {};
  try {
    return JSON.parse(body);
  } catch {
    throw new Error('Malformed JSON payload');
  }
}

export const server = http.createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json');

  const url = req.url || '';
  const method = req.method || 'GET';
  metricsCounters.requestsTotal += 1;

  try {
    if (url === '/metrics' && method === 'GET') {
      res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
      res.writeHead(200);
      return res.end(
        [
          '# HELP oenexa_pay_up Service liveness indicator',
          '# TYPE oenexa_pay_up gauge',
          'oenexa_pay_up 1',
          '# HELP oenexa_pay_requests_total Total HTTP requests handled',
          '# TYPE oenexa_pay_requests_total counter',
          `oenexa_pay_requests_total ${metricsCounters.requestsTotal}`,
          '# HELP oenexa_pay_validation_errors_total Total validation errors rejected',
          '# TYPE oenexa_pay_validation_errors_total counter',
          `oenexa_pay_validation_errors_total ${metricsCounters.validationErrorsTotal}`,
          '# HELP oenexa_pay_webhooks_total Total provider webhooks processed',
          '# TYPE oenexa_pay_webhooks_total counter',
          `oenexa_pay_webhooks_total ${metricsCounters.webhooksTotal}`,
          '# HELP oenexa_pay_rate_limited_total Total write requests rate-limited',
          '# TYPE oenexa_pay_rate_limited_total counter',
          `oenexa_pay_rate_limited_total ${metricsCounters.rateLimitedTotal}`,
          '# HELP oenexa_pay_ledger_journals_total Total in-process double-entry journals posted',
          '# TYPE oenexa_pay_ledger_journals_total gauge',
          `oenexa_pay_ledger_journals_total ${onRampLedger.getJournalCount()}`,
          '',
        ].join('\n')
      );
    }

    if (
      method === 'POST' &&
      (url === '/api/v1/onramp/orders' || url === '/api/pay/intent') &&
      !checkWriteRateLimit(req)
    ) {
      metricsCounters.rateLimitedTotal += 1;
      res.setHeader('Retry-After', '60');
      res.writeHead(429);
      return res.end(
        JSON.stringify({
          success: false,
          code: 'RATE_LIMIT_EXCEEDED',
          error: 'Too many payment requests; please retry shortly.',
        })
      );
    }
    if (url === '/health' && method === 'GET') {
      const dbHealthy = onRampPersistence ? await onRampPersistence.isConnected() : null;
      res.writeHead(200);
      return res.end(
        JSON.stringify({
          status: 'UP',
          service: 'oenexa-pay',
          database: dbHealthy === null ? 'memory' : dbHealthy ? 'connected' : 'degraded',
          stripeConfigured: Boolean(process.env.STRIPE_SECRET_KEY),
          treasuryAutoDelivery: process.env.TREASURY_AUTODELIVERY_ENABLED === 'true',
          timestamp: new Date().toISOString(),
        })
      );
    }

    if (url === '/api/v1/onramp/fees' && method === 'GET') {
      const schedule = onRamp.getFeeSchedule();
      res.writeHead(200);
      return res.end(serializeBigIntJson({ success: true, data: schedule }));
    }

    if (url === '/api/v1/onramp/admin/fees' && method === 'GET') {
      const token = typeof req.headers['x-admin-token'] === 'string' ? req.headers['x-admin-token'] : undefined;
      verifyAdminToken(token);
      res.writeHead(200);
      return res.end(
        serializeBigIntJson({
          success: true,
          data: {
            schedule: onRamp.getFeeSchedule(),
            auditLog: onRamp.getFeeAuditLog(),
          },
        })
      );
    }

    if (url === '/api/v1/onramp/admin/fees' && method === 'PUT') {
      const token = typeof req.headers['x-admin-token'] === 'string' ? req.headers['x-admin-token'] : undefined;
      verifyAdminToken(token);
      const body = await parseJsonBody(req);
      const updated = onRamp.setAdminFeeOverride(body);
      res.writeHead(200);
      return res.end(serializeBigIntJson({ success: true, data: updated }));
    }

    if (url === '/api/v1/onramp/admin/fees' && method === 'DELETE') {
      const token = typeof req.headers['x-admin-token'] === 'string' ? req.headers['x-admin-token'] : undefined;
      verifyAdminToken(token);
      const reset = onRamp.clearAdminFeeOverride('admin', 'Admin manual reset');
      res.writeHead(200);
      return res.end(serializeBigIntJson({ success: true, data: reset }));
    }

    if (url === '/api/v1/onramp/admin/sepa/settle' && method === 'POST') {
      const token = typeof req.headers['x-admin-token'] === 'string' ? req.headers['x-admin-token'] : undefined;
      verifyAdminToken(token);
      const body = await parseJsonBody(req);
      if (typeof body !== 'object' || body === null || !body.reference || !body.debtorIban) {
        res.writeHead(400);
        return res.end(
          JSON.stringify({
            success: false,
            code: 'VALIDATION_ERROR',
            error: 'reference, debtorIban, debtorName, debtorBic, and amountMinor are required.',
          })
        );
      }
      const result = await onRamp.handleSepaInbound({
        providerEventId:
          typeof body.providerEventId === 'string' && body.providerEventId.trim()
            ? body.providerEventId.trim()
            : `admin-sepa-${Date.now()}`,
        reference: String(body.reference),
        amountMinor: BigInt(String(body.amountMinor ?? '0')),
        currency: String(body.currency ?? 'EUR'),
        debtorName: String(body.debtorName ?? 'SEPA SENDER'),
        debtorIban: String(body.debtorIban),
        debtorBic: String(body.debtorBic ?? 'NOTPROVIDED'),
      });
      res.writeHead(200);
      return res.end(serializeBigIntJson({ success: true, ...result }));
    }

    if (url.startsWith('/api/v1/onramp/quote') && method === 'GET') {
      const parsedUrl = new URL(url, 'http://localhost');
      const rail = (parsedUrl.searchParams.get('rail') || 'CARD') as 'CARD' | 'SEPA_INSTANT';
      const fiatAmount = parsedUrl.searchParams.get('fiatAmount') || '';
      const fiatCurrency = parsedUrl.searchParams.get('fiatCurrency') || 'EUR';
      const quote = onRamp.computeQuote({ rail, fiatAmount, fiatCurrency });
      res.writeHead(200);
      return res.end(serializeBigIntJson({ success: true, data: quote }));
    }

    if (url === '/api/v1/onramp/orders' && method === 'POST') {
      const body = await parseJsonBody(req);
      const headerIdemp =
        typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : undefined;
      const payload =
        typeof body === 'object' && body !== null && !Array.isArray(body)
          ? { ...body, idempotencyKey: body.idempotencyKey ?? headerIdemp }
          : body;
      const order = await onRamp.createOrder(payload);
      res.writeHead(201);
      return res.end(serializeBigIntJson({ success: true, data: order }));
    }

    if (url === '/api/v1/onramp/reconciliation' && method === 'GET') {
      const treasuryAddress = activeSigner.getTreasuryAddress();
      const [sepaEurMinor, stripeEurMinor, feeEurMinor, ledgerOnxcNano, onChainBalanceNano] =
        await Promise.all([
          onRampPersistence
            ? onRampPersistence.getLedgerBalanceByAccount(LedgerAccounts.FIAT_SEPA_CLEARING, 'EUR')
            : Promise.resolve(onRampLedger.getAccountBalance(LedgerAccounts.FIAT_SEPA_CLEARING, 'EUR')),
          onRampPersistence
            ? onRampPersistence.getLedgerBalanceByAccount(LedgerAccounts.FIAT_STRIPE_RECEIVABLE, 'EUR')
            : Promise.resolve(onRampLedger.getAccountBalance(LedgerAccounts.FIAT_STRIPE_RECEIVABLE, 'EUR')),
          onRampPersistence
            ? onRampPersistence.getLedgerBalanceByAccount(LedgerAccounts.ONRAMP_FEE_REVENUE, 'EUR')
            : Promise.resolve(onRampLedger.getAccountBalance(LedgerAccounts.ONRAMP_FEE_REVENUE, 'EUR')),
          onRampPersistence
            ? onRampPersistence.getLedgerBalanceByAccount(LedgerAccounts.ONXC_HOT_TREASURY, 'ONXC')
            : Promise.resolve(onRampLedger.getAccountBalance(LedgerAccounts.ONXC_HOT_TREASURY, 'ONXC')),
          onxNodeRpc.getBalanceNano(treasuryAddress).catch(() => null),
        ]);

      res.writeHead(200);
      return res.end(
        serializeBigIntJson({
          success: true,
          data: {
            database: onRampPersistence ? 'postgres' : 'memory',
            kycProvider: process.env.KYC_SERVICE_URL ? 'http-kyc-service' : 'fail-closed-default',
            vaultSignerConfigured: Boolean(
              process.env.VAULT_SIGNER_URL && process.env.VAULT_SIGNER_TOKEN && process.env.ONX_TREASURY_ADDRESS
            ),
            stripeConfigured: Boolean(process.env.STRIPE_SECRET_KEY),
            treasuryAutoDeliveryEnabled: process.env.TREASURY_AUTODELIVERY_ENABLED === 'true',
            ledgerBalances: {
              sepaClearingEurMinor: sepaEurMinor,
              stripeReceivableEurMinor: stripeEurMinor,
              feeRevenueEurMinor: feeEurMinor,
              hotTreasuryOnxcNetNano: ledgerOnxcNano,
            },
            onChainTreasury: {
              address: treasuryAddress,
              balanceNanoOnxc: onChainBalanceNano,
            },
            checkedAt: new Date().toISOString(),
          },
        })
      );
    }

    if (url.startsWith('/api/v1/onramp/orders/') && url.split('?')[0].endsWith('/sepa') && method === 'GET') {
      const orderId = decodeURIComponent(
        url.split('?')[0].replace('/api/v1/onramp/orders/', '').replace(/\/sepa$/, '').trim()
      );
      const details = await onRamp.getSepaOrderDetails(orderId);
      if (!details) {
        res.writeHead(404);
        return res.end(
          JSON.stringify({ success: false, code: 'NOT_FOUND', error: `SEPA order '${orderId}' not found` })
        );
      }
      res.writeHead(200);
      return res.end(serializeBigIntJson({ success: true, data: details }));
    }

    if (url.startsWith('/api/v1/onramp/orders/') && method === 'GET') {
      const orderId = decodeURIComponent(url.replace('/api/v1/onramp/orders/', '').split('?')[0].trim());
      const order = await onRamp.findOrderDurable(orderId);
      if (!order) {
        res.writeHead(404);
        return res.end(JSON.stringify({ success: false, code: 'NOT_FOUND', error: `Order '${orderId}' not found` }));
      }
      res.writeHead(200);
      return res.end(serializeBigIntJson({ success: true, data: order }));
    }

    if (url === '/api/v1/onramp/reconciliation/camt053' && method === 'POST') {
      const rawXml = await readRawBody(req);
      if (!rawXml.trim().startsWith('<')) {
        res.writeHead(400);
        return res.end(
          JSON.stringify({ success: false, code: 'VALIDATION_ERROR', error: 'Expected ISO 20022 camt.053 XML payload.' })
        );
      }
      const report = await onRamp.reconcileCamt053Statement(rawXml);
      res.writeHead(200);
      return res.end(serializeBigIntJson({ success: true, data: report }));
    }

    if (url === '/api/v1/webhooks/stripe' && method === 'POST') {
      metricsCounters.webhooksTotal += 1;
      const rawBody = await readRawBody(req);
      const sig = typeof req.headers['stripe-signature'] === 'string' ? req.headers['stripe-signature'] : undefined;
      const result = await onRamp.handleStripeWebhook(rawBody, sig);
      res.writeHead(200);
      return res.end(serializeBigIntJson({ success: true, ...result }));
    }

    if (url === '/api/v1/webhooks/sepa' && method === 'POST') {
      metricsCounters.webhooksTotal += 1;
      const rawBody = await readRawBody(req);
      const sig = typeof req.headers['x-sepa-signature'] === 'string' ? req.headers['x-sepa-signature'] : undefined;
      verifySepaWebhookSignature(rawBody, sig, process.env.SEPA_WEBHOOK_SECRET ?? '');
      const body = rawBody.trim() ? JSON.parse(rawBody) : {};
      if (typeof body !== 'object' || body === null || !body.providerEventId || !body.reference) {
        res.writeHead(400);
        return res.end(JSON.stringify({ success: false, code: 'VALIDATION_ERROR', error: 'Invalid SEPA webhook payload' }));
      }
      const result = await onRamp.handleSepaInbound({
        ...body,
        amountMinor: BigInt(String(body.amountMinor ?? '0')),
      });
      res.writeHead(200);
      return res.end(serializeBigIntJson({ success: true, ...result }));
    }

    if (url === '/api/pay/outbox' && method === 'GET') {
      res.writeHead(200);
      return res.end(JSON.stringify({ success: true, data: pay.getOutbox() }));
    }

    if ((url === '/api/pay/config/currencies' || url === '/api/v1/pay/config/currencies') && method === 'GET') {
      const currencies = FiatCurrencyRegistry.getInstance();
      res.writeHead(200);
      return res.end(JSON.stringify({ success: true, data: currencies.getAll(), total: currencies.getTotalCount() }));
    }

    if (url.startsWith('/api/pay/intent/') && method === 'GET') {
      const rawIntentId = decodeURIComponent(url.replace('/api/pay/intent/', '').trim());
      const { intentId } = validateSettlePaymentInput({ intentId: rawIntentId });
      const intent = pay.getIntent(intentId);
      if (!intent) {
        res.writeHead(404);
        return res.end(JSON.stringify({ success: false, code: 'NOT_FOUND', error: `Payment intent '${intentId}' not found` }));
      }
      res.writeHead(200);
      return res.end(JSON.stringify({ success: true, data: intent }));
    }

    if (url === '/api/pay/intent' && method === 'POST') {
      const body = await parseJsonBody(req);
      const headerIdempotencyKey =
        typeof req.headers['idempotency-key'] === 'string'
          ? req.headers['idempotency-key']
          : undefined;
      const payload =
        typeof body === 'object' && body !== null && !Array.isArray(body)
          ? {
              ...body,
              idempotencyKey: body.idempotencyKey ?? headerIdempotencyKey,
            }
          : body;

      const result = pay.createIntent(payload);
      res.writeHead(201);
      return res.end(JSON.stringify({ success: true, data: result.intent, eventId: result.event.id }));
    }

    if (url === '/api/pay/settle' && method === 'POST') {
      const body = await parseJsonBody(req);
      const { intentId } = validateSettlePaymentInput(body);
      const result = pay.settlePayment(intentId);
      res.writeHead(200);
      return res.end(JSON.stringify({ success: true, data: result.settlement, eventId: result.event.id }));
    }

    if (url === '/api/pay/refund' && method === 'POST') {
      const body = await parseJsonBody(req);
      const payload =
        typeof body === 'object' && body !== null && !Array.isArray(body)
          ? {
              ...body,
              reason: body.reason ?? 'Merchant refund',
            }
          : body;

      const result = pay.refundPayment(payload);
      res.writeHead(200);
      return res.end(JSON.stringify({ success: true, data: result.refund, eventId: result.event.id }));
    }

    res.writeHead(404);
    return res.end(JSON.stringify({ success: false, code: 'NOT_FOUND', error: 'Endpoint Not Found' }));
  } catch (err: any) {
    if (err instanceof PaymentValidationError) {
      metricsCounters.validationErrorsTotal += 1;
      res.writeHead(err.statusCode);
      return res.end(
        JSON.stringify({
          success: false,
          code: err.code,
          error: err.message,
          issues: err.issues,
        })
      );
    }
    if (err instanceof IdempotencyConflictError) {
      res.writeHead(err.statusCode);
      return res.end(
        JSON.stringify({
          success: false,
          code: err.code,
          error: err.message,
        })
      );
    }
    if (
      err instanceof StripeWebhookVerificationError ||
      err instanceof SepaWebhookVerificationError ||
      err instanceof ComplianceBlockedError ||
      err instanceof ComplianceUnavailableError ||
      err instanceof RailDisabledError ||
      err instanceof AdminAuthError
    ) {
      res.writeHead(err.statusCode);
      return res.end(
        JSON.stringify({
          success: false,
          code: err.code,
          error: err.message,
        })
      );
    }
    const status = typeof err?.message === 'string' && /not found/i.test(err.message) ? 404 : 400;
    res.writeHead(status);
    return res.end(JSON.stringify({ success: false, error: err.message || 'Payment processing error' }));
  }
});

if (process.env.NODE_ENV !== 'test') {
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[oenexa-pay] Payment Gateway & Rails Microservice listening on port ${PORT}`);
  });
}
